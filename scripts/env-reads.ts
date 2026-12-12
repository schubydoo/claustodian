// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane: env vars that Claude Code READS, in the shapes the text rules miss.
 *
 * The text rules in extract-bundle.ts read `process.env.NAME` and
 * `process.env["NAME"]` where they are written out. They cannot follow a name
 * through a variable, and minified code passes most names through one:
 *
 *   st=(j)=>process.env[j], ft=(j)=>l[j]??st(j),
 *   te=(j)=>{let ne=ft(j)?.trim();…}, …te("CLOUDSDK_ROOT_DIR")…
 *
 * This walks the syntax tree of each chunk and resolves every variable by lexical
 * scope (js-scope.ts), never by spelling: from 2.1.242 each chunk minifies its own
 * names, and `e` or `D` is a different variable in nearly every function. It
 * proves a name by one of these reads:
 *
 *   - a member of an env object: `.NAME`, `?.NAME`, `["NAME"]`, or `[c]` where
 *     `c` holds the string literal "NAME";
 *   - `"NAME" in` an env object;
 *   - a key of an object pattern that destructures an env object;
 *   - a string literal passed to an env reader, at the position the reader reads.
 *
 * An env object is `process.env` or `globalThis.process.env` where `process` is
 * the global one, or a variable whose only value is an env object: a declaration
 * `t=process.env` or a parameter default `n=process.env`.
 *
 * An env reader is a function whose parameter reaches a computed read of an env
 * object (`process.env[j]`), or reaches another env reader at the position that
 * reader reads (`ft=(j)=>l[j]??st(j)`). A function binds by its declaration, by
 * a variable's initial value, or by the one assignment of a variable that has no
 * other value (`var st;…st=(j)=>process.env[j]`).
 *
 * A write is never a read: an assignment target, an update or a `delete` proves
 * nothing. A variable that is assigned again is not followed, whatever its first
 * value. That can only miss a name, never invent one.
 *
 * From 2.1.242 a key can be a string constant that another chunk exports:
 * `s="CLAUDE_CODE_TEAMMATE_COMMAND";export{s as Q4b}` in one chunk, and
 * `import{Q4b as K}…process.env[K]` in another. Each chunk records the keys it
 * imports and the string constants it exports, and resolveEnvReads joins them. A
 * module path resolves only when exactly one chunk exports every name imported
 * from it, as in the skill lane.
 *
 * This rule is additive. Publication keeps its own gate (isPublishableBinaryEnv),
 * and leaving a read does not prove a removal; computeTextRemoval decides that.
 */

import { importOrExportName, isNode, type Node } from './control-lane.js';
import { lookup, walkScopes, type Binding, type Scope } from './js-scope.js';

const ENV_NAME = /^[A-Z][A-Z0-9_]{2,}$/;
/** How many variables the rule follows from a use to an env object. */
const ALIAS_HOPS = 3;

const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

/** The expression inside an optional chain or parentheses. */
function bare(x: unknown): unknown {
  while (isNode(x) && (x.type === 'ChainExpression' || x.type === 'ParenthesizedExpression')) {
    x = x.expression;
  }
  return x;
}

const stringOf = (x: unknown): string | undefined => {
  const v = bare(x);
  return isNode(v) && v.type === 'Literal' && typeof v.value === 'string' ? v.value : undefined;
};

/** True for `process.env` or `globalThis.process.env`, with `process` the global one. */
function isProcessEnv(x: unknown, scope: Scope): boolean {
  const m = bare(x);
  if (!isNode(m) || m.type !== 'MemberExpression' || m.computed) return false;
  if ((m.property as Node).name !== 'env') return false;
  const o = bare(m.object);
  if (!isNode(o)) return false;
  if (o.type === 'Identifier') return o.name === 'process' && !lookup('process', scope);
  if (o.type !== 'MemberExpression' || o.computed) return false;
  const g = bare(o.object);
  return (
    (o.property as Node).name === 'process' &&
    isNode(g) &&
    g.type === 'Identifier' &&
    g.name === 'globalThis' &&
    !lookup('globalThis', scope)
  );
}

/** What one chunk contributes; see collectEnvReadNames. */
export interface EnvReadEvidence {
  /** The names this chunk proves on its own. */
  names: Set<string>;
  /** Keys that are imports: the module path and the name imported from it. */
  importedKeys: { source: string; name: string }[];
  /** Module path → the export names this chunk imports from it. */
  importNames: Map<string, Set<string>>;
  /** Export name → the string constant it publishes. */
  stringExports: Map<string, string>;
  /** Every export name, string or not, so a module path matches one chunk. */
  exportNames: Set<string>;
}

/** What `program` proves read, and the keys it leaves for resolveEnvReads. */
export function collectEnvReadNames(program: Node): EnvReadEvidence {
  const members: { m: Node; scope: Scope }[] = [];
  const ins: { n: Node; scope: Scope }[] = [];
  const patterns: { id: Node; init: unknown; scope: Scope }[] = [];
  const calls: { n: Node; scope: Scope }[] = [];
  const defaults: { left: Node; right: unknown; scope: Scope }[] = [];
  const assigned: { name: string; value: unknown; scope: Scope }[] = [];
  const declared: { name: string; fn: Node; scope: Scope }[] = [];
  const params: { fn: Node; index: number; name: string; scope: Scope }[] = [];
  const writes = new Set<Node>();
  const initialized: { name: string; scope: Scope }[] = [];
  /** Marks what an assignment target changes: each variable, and each member it writes. */
  const markTarget = (t: unknown, scope: Scope, value: unknown): void => {
    const x = bare(t);
    if (!isNode(x)) return;
    switch (x.type) {
      case 'Identifier':
        assigned.push({ name: x.name as string, value, scope });
        return;
      case 'ObjectPattern':
        for (const p of x.properties as Node[]) {
          markTarget(p.type === 'RestElement' ? p.argument : p.value, scope, null);
        }
        return;
      case 'ArrayPattern':
        for (const e of x.elements as unknown[]) markTarget(e, scope, null);
        return;
      case 'AssignmentPattern':
        markTarget(x.left, scope, null);
        return;
      case 'RestElement':
        markTarget(x.argument, scope, null);
        return;
      default:
        writes.add(x);
    }
  };
  const paramOf = new Map<Node, { fn: Node; index: number }>();
  const exportLocals = new Map<string, string>();
  const reexports = new Set<string>();
  const importNames = new Map<string, Set<string>>();

  const root = walkScopes(program, (n, scope) => {
    const owner = paramOf.get(n);
    if (owner) {
      const id = n.type === 'AssignmentPattern' ? (n.left as Node) : n;
      if (id.type === 'Identifier') params.push({ ...owner, name: id.name as string, scope });
    }
    switch (n.type) {
      case 'ImportDeclaration': {
        const source = importOrExportName(n.source);
        const set = importNames.get(source) ?? new Set<string>();
        for (const spec of n.specifiers as Node[]) {
          if (spec.type === 'ImportSpecifier') set.add(importOrExportName(spec.imported));
        }
        importNames.set(source, set);
        break;
      }
      case 'ExportNamedDeclaration':
        for (const spec of n.specifiers as Node[]) {
          const exported = importOrExportName(spec.exported);
          // A re-export (`export{a as b}from"…"`) publishes another chunk's `a`, not a
          // local, so it only counts as an owner, which can leave a key unresolved.
          if (n.source) reexports.add(exported);
          else exportLocals.set(exported, importOrExportName(spec.local));
        }
        break;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        (n.params as Node[]).forEach((p, index) => paramOf.set(p, { fn: n, index }));
        if (n.type === 'FunctionDeclaration' && n.id) {
          declared.push({ name: (n.id as Node).name as string, fn: n, scope });
        }
        break;
      case 'MemberExpression':
        members.push({ m: n, scope });
        break;
      case 'BinaryExpression':
        if (n.operator === 'in') ins.push({ n, scope });
        break;
      case 'VariableDeclarator':
        if ((n.id as Node).type === 'Identifier' && n.init) {
          initialized.push({ name: (n.id as Node).name as string, scope });
        }
        if ((n.id as Node).type === 'ObjectPattern')
          patterns.push({ id: n.id as Node, init: n.init, scope });
        break;
      case 'CallExpression':
        calls.push({ n, scope });
        break;
      case 'AssignmentPattern':
        if ((n.left as Node).type === 'Identifier')
          defaults.push({ left: n.left as Node, right: n.right, scope });
        break;
      case 'AssignmentExpression':
        markTarget(n.left, scope, n.operator === '=' ? n.right : null);
        break;
      case 'UpdateExpression':
        markTarget(n.argument, scope, null);
        break;
      case 'ForInStatement':
      case 'ForOfStatement':
        // A loop's own declaration (`for(let k of o)`) lands in `writes`, where it is never read.
        markTarget(n.left, scope, null);
        break;
      case 'UnaryExpression':
        if (n.operator === 'delete') writes.add(bare(n.argument) as Node);
        break;
    }
  });

  // Each variable's assignments after its declaration. A variable with none keeps
  // its initial value. A declared variable with exactly one, and no initial value,
  // takes that one.
  const assignments = new Map<Binding, { value: unknown; scope: Scope }[]>();
  for (const a of assigned) {
    const b = lookup(a.name, a.scope);
    if (!b) continue;
    const list = assignments.get(b) ?? [];
    list.push(a);
    assignments.set(b, list);
  }
  // A parameter holds its argument before any assignment, so it never has one value.
  const paramBindings = new Set<Binding>();
  for (const p of params) {
    const b = lookup(p.name, p.scope);
    if (b) paramBindings.add(b);
  }
  /** The one value `b` ever holds, with the scope it is written in, or undefined. */
  const onlyValue = (b: Binding): { value: unknown; scope: Scope } | undefined => {
    const later = assignments.get(b) ?? [];
    if (b.init !== null) return later.length === 0 ? { value: b.init, scope: b.scope } : undefined;
    return later.length === 1 && !paramBindings.has(b) ? later[0] : undefined;
  };

  // A parameter whose default is an env object, and that is never assigned again.
  const envParams = new Set<Binding>();
  for (const d of defaults) {
    const b = lookup(d.left.name as string, d.scope);
    if (b && !assignments.has(b) && isProcessEnv(d.right, d.scope)) envParams.add(b);
  }

  const isEnv = (x: unknown, scope: Scope, hops = 0): boolean => {
    if (isProcessEnv(x, scope)) return true;
    const v = bare(x);
    if (!isNode(v) || v.type !== 'Identifier' || hops >= ALIAS_HOPS) return false;
    const b = lookup(v.name as string, scope);
    if (!b) return false;
    if (envParams.has(b)) return true;
    const only = onlyValue(b);
    return only !== undefined && isEnv(only.value, only.scope, hops + 1);
  };

  /** The string a key expression names: a literal, or a variable whose only value is one. */
  const keyString = (x: unknown, scope: Scope): string | undefined => {
    const s = stringOf(x);
    if (s !== undefined) return s;
    const v = bare(x);
    if (!isNode(v) || v.type !== 'Identifier') return undefined;
    const b = lookup(v.name as string, scope);
    const only = b && onlyValue(b);
    return only ? stringOf(only.value) : undefined;
  };

  const out = new Set<string>();
  const importedKeys: { source: string; name: string }[] = [];
  /** Records a key that is an import no chunk-local rule can read. */
  const keyOrImport = (x: unknown, scope: Scope): void => {
    const s = keyString(x, scope);
    if (s !== undefined) {
      add(s);
      return;
    }
    const v = bare(x);
    if (!isNode(v) || v.type !== 'Identifier') return;
    const b = lookup(v.name as string, scope);
    if (b?.imported && !assignments.has(b)) importedKeys.push(b.imported);
  };
  const add = (name: string | undefined): void => {
    if (name !== undefined && ENV_NAME.test(name)) out.add(name);
  };

  // Env readers. A parameter's binding maps to its function and position.
  const paramAt = new Map<Binding, { fn: Node; index: number }>();
  for (const p of params) {
    const b = lookup(p.name, p.scope);
    if (b && !assignments.has(b)) paramAt.set(b, { fn: p.fn, index: p.index });
  }
  const readers = new Map<Node, Set<number>>();
  const markReader = (b: Binding | undefined): boolean => {
    const at = b && paramAt.get(b);
    if (!at) return false;
    const set = readers.get(at.fn) ?? new Set<number>();
    if (set.has(at.index)) return false;
    set.add(at.index);
    readers.set(at.fn, set);
    return true;
  };

  for (const { m, scope } of members) {
    if (writes.has(m) || !isEnv(m.object, scope)) continue;
    const prop = bare(m.property) as Node;
    if (!m.computed) {
      add(prop.name as string);
      continue;
    }
    keyOrImport(prop, scope);
    if (prop.type === 'Identifier') markReader(lookup(prop.name as string, scope));
  }
  for (const { n, scope } of ins) {
    if (isEnv(n.right, scope)) keyOrImport(n.left, scope);
  }
  for (const { id, init, scope } of patterns) {
    if (!isEnv(init, scope)) continue;
    for (const p of id.properties as Node[]) {
      if (p.type !== 'Property' || p.computed) continue;
      const key = p.key as Node;
      add(key.type === 'Identifier' ? (key.name as string) : stringOf(key));
    }
  }

  // The function a callee names, by declaration or by the one value its variable holds.
  // A declaration names the function only when nothing else can give the variable a
  // value: no assignment and no `var` of the same name with an initial value. Of two
  // declarations in one scope the later wins, as the walk visits them in order.
  const withInit = new Set<Binding>();
  for (const i of initialized) {
    const b = lookup(i.name, i.scope);
    if (b) withInit.add(b);
  }
  const declaredFn = new Map<Binding, Node>();
  for (const d of declared) {
    const b = lookup(d.name, d.scope);
    if (!b || assignments.has(b) || withInit.has(b)) continue;
    declaredFn.set(b, d.fn);
  }
  const calleeFn = (callee: unknown, scope: Scope): Node | undefined => {
    const v = bare(callee);
    if (!isNode(v) || v.type !== 'Identifier') return undefined;
    const b = lookup(v.name as string, scope);
    if (!b) return undefined;
    const fn = declaredFn.get(b);
    if (fn) return fn;
    const only = onlyValue(b);
    const value = only && bare(only.value);
    return isNode(value) && FUNCTION_TYPES.has(value.type) ? value : undefined;
  };
  /** The argument at `index`, or undefined when a spread comes before it. */
  const argAt = (call: Node, index: number): Node | undefined => {
    const args = call.arguments as Node[];
    if (args.slice(0, index + 1).some((a) => a.type === 'SpreadElement')) return undefined;
    return args[index];
  };

  const resolved = calls
    .map(({ n, scope }) => ({ n, scope, fn: calleeFn(n.callee, scope) }))
    .filter((c): c is { n: Node; scope: Scope; fn: Node } => c.fn !== undefined);
  for (let changed = true; changed;) {
    changed = false;
    for (const { n, scope, fn } of resolved) {
      for (const index of readers.get(fn) ?? []) {
        const arg = bare(argAt(n, index));
        if (
          isNode(arg) &&
          arg.type === 'Identifier' &&
          markReader(lookup(arg.name as string, scope))
        ) {
          changed = true;
        }
      }
    }
  }
  for (const { n, scope, fn } of resolved) {
    for (const index of readers.get(fn) ?? []) keyOrImport(argAt(n, index), scope);
  }
  const stringExports = new Map<string, string>();
  for (const [exported, local] of exportLocals) {
    const b = lookup(local, root);
    const only = b && onlyValue(b);
    const s = only && stringOf(only.value);
    if (s !== undefined) stringExports.set(exported, s);
  }
  return {
    names: out,
    importedKeys,
    importNames,
    stringExports,
    exportNames: new Set([...exportLocals.keys(), ...reexports]),
  };
}

/** Every name the chunks prove read, with imported keys resolved across chunks. */
export function resolveEnvReads(chunks: readonly EnvReadEvidence[]): Set<string> {
  const out = new Set<string>();
  for (const c of chunks) for (const n of c.names) out.add(n);
  const namesBySource = new Map<string, Set<string>>();
  for (const c of chunks) {
    for (const [source, names] of c.importNames) {
      const all = namesBySource.get(source) ?? new Set<string>();
      for (const n of names) all.add(n);
      namesBySource.set(source, all);
    }
  }
  for (const c of chunks) {
    for (const { source, name } of c.importedKeys) {
      const names = namesBySource.get(source) as Set<string>;
      const owners = chunks.filter((o) => [...names].every((n) => o.exportNames.has(n)));
      const s = owners.length === 1 ? owners[0]?.stringExports.get(name) : undefined;
      if (s !== undefined && ENV_NAME.test(s)) out.add(s);
    }
  }
  return out;
}
