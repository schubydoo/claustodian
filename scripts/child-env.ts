// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane — env vars that Claude Code SETS for a child process.
 *
 * The other env rules prove a name by a READ: `process.env.NAME`, the typed
 * registry, an accessor getter, a reader helper. A name that Claude Code only
 * writes into a child's environment has no read, so none of them can see it. The
 * self-hosted runner is the clear case: it hands `CLAUDE_RUNNER_SESSION_ID`,
 * `CLAUDE_RUNNER_EXIT_REASON` and others to the wrapper script and to its hooks,
 * and the docs page that lists them was the only evidence the dataset had.
 *
 * THE KEY IS THE EVIDENCE. The bundle builds the child's environment as an object
 * literal and passes it as a spawn option:
 *
 *   let n={...ie(),...e.gitEnvironment?.envOverrides,CLAUDE_RUNNER_SESSION_ID:…};
 *   …on(e.hookPath,[],{cwd:e.cwd,env:an(e.gitConfigPins?.length?gEs(n):n,…)})
 *
 * A key of an object that reaches an `env` option is a variable in that child's
 * environment, so it is an env var by construction. Whose variable it is, is a
 * separate question: the runner also sets `GIT_TERMINAL_PROMPT` and `TZ`.
 * Publication answers that with its usual gate (isPublishableBinaryEnv), so a name
 * from this rule is recorded either way and published only when it is Claude
 * Code's own.
 *
 * HOW AN OBJECT REACHES THE OPTION. An env site is a property named `env`, or one
 * whose camelCase name ends in `Env` (`enforcedEnv`, `extendEnv`): the session
 * runner passes its object as `La({inheritedEnv:process.env,enforcedEnv:Zn})` and
 * hands the result to `{env:Pe}`. A plain `=` assignment to a member of either name
 * (`z.env=Y`) is a site too: the plugin MCP server code writes its object that way
 * from 2.1.78 to 2.1.318. From the site's value the walk follows only the
 * parts that can carry the environment itself: an object literal's KEYS, its
 * spreads, both arms of `?:`, both sides of `&&`/`||`/`??`, call arguments, the
 * object literals that a called local function returns, and a
 * variable, through up to ENV_FLOW_HOPS declarations in scope. It never reads a
 * property VALUE or the object of a member access, because those carry data, not
 * the environment: `CLAUDE_CODE_VERSION:{README_URL:…}` is one variable whose value
 * is an object, and `O.classes.FormData` is not an environment at all.
 *
 * Names are resolved by lexical scope, not by spelling. From 2.1.242 every chunk
 * minifies its own names, and inside a chunk `n` is a different variable in each
 * function and often in each block. So a variable resolves to the nearest binding
 * that is visible where it is used: a block's `let` or `const`, a function's `var`,
 * parameter or function name, or a `catch` parameter. A binding with no object to
 * follow (a parameter, a destructured name, a declaration with no initialiser)
 * still hides an outer one of the same name, and yields nothing. A later
 * assignment (`n={…}` after `let n;`) is not followed either. That can only miss a
 * name, never invent one, which is the safe direction for an additive rule.
 *
 * This rule is additive. Leaving an object it read does not prove a removal; the
 * text-confirmed removal check (computeTextRemoval) decides that.
 */

import { isNode, type Node } from './control-lane.js';
import { lookup, walkScopes, type Binding, type Scope } from './js-scope.js';

/** How many declarations the walk follows from an env site to an object literal. */
export const ENV_FLOW_HOPS = 3;

const ENV_NAME = /^[A-Z][A-Z0-9_]{2,}$/;
/** Prefix for a callee whose call is awaited; no identifier starts with a space. */
const AWAITED = ' ';
const ENV_SITE = /^(?:env|[a-z][A-Za-z0-9]*Env)$/;
/** A property's key as written, or undefined for a computed key or a spread. */
function keyName(p: Node): string | undefined {
  if (p.type !== 'Property' || p.computed) return undefined;
  const key = p.key as Node;
  if (key.type === 'Identifier') return key.name as string;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return undefined;
}

/**
 * The parts of an expression that can carry an environment: the object literals
 * it builds (with their spreads) and the variables that can hold one.
 */
function envParts(
  x: unknown,
  ids: Set<string>,
  objects: Node[],
  callees: Set<string> = new Set(),
  awaited = false
): void {
  /* v8 ignore next -- every caller passes an expression node; the guard only narrows the type */
  if (!isNode(x)) return;
  switch (x.type) {
    case 'Identifier':
      ids.add(x.name as string);
      return;
    case 'ObjectExpression':
      objects.push(x);
      for (const p of x.properties as Node[]) {
        if (p.type === 'SpreadElement') envParts(p.argument, ids, objects, callees);
      }
      return;
    // These give the value of an operand, so an await on them reaches that operand.
    case 'ConditionalExpression':
      envParts(x.consequent, ids, objects, callees, awaited);
      envParts(x.alternate, ids, objects, callees, awaited);
      return;
    case 'LogicalExpression':
      envParts(x.left, ids, objects, callees, awaited);
      envParts(x.right, ids, objects, callees, awaited);
      return;
    case 'CallExpression':
      // An awaited call is marked, since only its await gives an async function's object.
      if ((x.callee as Node).type === 'Identifier') {
        callees.add((awaited ? AWAITED : '') + ((x.callee as Node).name as string));
      }
      for (const a of x.arguments as Node[]) {
        envParts(a.type === 'SpreadElement' ? a.argument : a, ids, objects, callees);
      }
      return;
    case 'SequenceExpression':
      envParts((x.expressions as Node[]).at(-1), ids, objects, callees, awaited);
      return;
    case 'ParenthesizedExpression':
      envParts(x.expression, ids, objects, callees, awaited);
      return;
    case 'AwaitExpression':
      envParts(x.argument, ids, objects, callees, true);
      return;
  }
}

/** A member's property name as written (`o.env`, `o["env"]`), or undefined. */
function memberName(m: Node): string | undefined {
  if (m.type !== 'MemberExpression') return undefined;
  const prop = m.property as Node;
  if (!m.computed && prop.type === 'Identifier') return prop.name as string;
  if (m.computed && prop.type === 'Literal' && typeof prop.value === 'string') return prop.value;
  return undefined;
}

/**
 * Every env site in `program`, each with the scope its value is read in. A site is
 * an `env` property of an object literal, or a plain assignment to an `env` member.
 * The plugin MCP server code builds its object and then writes `z.env=Y` from
 * 2.1.78 to 2.1.318, so a property-only rule never saw CLAUDE_PLUGIN_DATA there.
 */
function collectSites(program: Node): {
  sites: { value: unknown; scope: Scope }[];
  declared: { name: string; fn: Node; scope: Scope }[];
} {
  const sites: { value: unknown; scope: Scope }[] = [];
  const declared: { name: string; fn: Node; scope: Scope }[] = [];
  walkScopes(program, (n, scope) => {
    // A declaration in a block belongs to that block in module code, but the scope walk
    // hoists it to the function. So only a function-level declaration counts here.
    if (n.type === 'FunctionDeclaration' && n.id && scope.hoists) {
      declared.push({ name: (n.id as Node).name as string, fn: n, scope });
    }
    const name =
      n.type === 'Property'
        ? keyName(n)
        : n.type === 'AssignmentExpression' && n.operator === '='
          ? memberName(n.left as Node)
          : undefined;
    if (name === undefined || !ENV_SITE.test(name)) return;
    sites.push({ value: n.type === 'Property' ? n.value : n.right, scope });
  });
  return { sites, declared };
}

const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

/** The expressions a function returns: its arrow body, or each `return` outside nested functions. */
function returnedExpressions(fn: Node): unknown[] {
  const body = fn.body as Node;
  if (body.type !== 'BlockStatement') return [body];
  const out: unknown[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) {
      for (const c of n) walk(c);
      return;
    }
    // A class method is a function node too, so this also stops at a class body.
    if (!isNode(n) || FUNCTION_TYPES.has(n.type)) return;
    if (n.type === 'ReturnStatement') out.push(n.argument);
    for (const key in n) {
      const v = n[key];
      if (typeof v === 'object' && v !== null) walk(v);
    }
  };
  walk(body.body);
  return out;
}

/**
 * Every ALL-CAPS key of an object literal that reaches an env site in `program`.
 * A program is one chunk, or the whole bundle before the code-split era.
 */
export function collectChildEnvNames(program: Node): Set<string> {
  const out = new Set<string>();
  const addKeys = (o: Node): void => {
    for (const p of o.properties as Node[]) {
      const name = keyName(p);
      if (name !== undefined && ENV_NAME.test(name)) out.add(name);
    }
  };
  // An object that spreads a config's `env` member is an environment by construction,
  // even when it leaves through a thunk or a positional argument no site can follow.
  // A `process.env` spread does not count here: without a site it can be a short-lived
  // copy, and it dated CLAUDE_CODE_SPAWNED_BY_SERVER to an early appearance that later
  // releases do not carry.
  walkScopes(program, (n) => {
    if (n.type !== 'ObjectExpression') return;
    const spreadsEnv = (n.properties as Node[]).some((p) => {
      if (p.type !== 'SpreadElement') return false;
      const arg = p.argument as Node;
      if (memberName(arg) !== 'env') return false;
      const object = arg.object as Node;
      return !(
        (object.type === 'Identifier' && object.name === 'process') ||
        memberName(object) === 'process'
      );
    });
    if (spreadsEnv) addKeys(n);
  });
  const { sites, declared } = collectSites(program);
  const declaredFn = new Map<Binding, Node>();
  for (const d of declared) {
    const b = lookup(d.name, d.scope);
    if (b) declaredFn.set(b, d.fn);
  }
  /** The local function a callee names, by declaration or by its variable's value. */
  const calleeFn = (name: string, scope: Scope): Node | undefined => {
    const b = lookup(name, scope);
    if (!b) return undefined;
    const init = b.init;
    if (isNode(init) && FUNCTION_TYPES.has(init.type)) return init;
    return declaredFn.get(b);
  };
  for (const site of sites) {
    // Each step holds an expression and the scope its names resolve in. A name in a
    // declaration's initialiser resolves where that declaration is, not at the site.
    let frontier = [{ expr: site.value, scope: site.scope }];
    const seen = new Set<Binding>();
    for (let hop = 0; hop <= ENV_FLOW_HOPS && frontier.length > 0; hop++) {
      const next: typeof frontier = [];
      for (const { expr, scope } of frontier) {
        const ids = new Set<string>();
        const objects: Node[] = [];
        const callees = new Set<string>();
        envParts(expr, ids, objects, callees);
        // A returned expression's variables belong to the function's own scope, which
        // this walk does not keep. So a return yields its object literals only, and a
        // call inside it is not followed.
        for (const entry of callees) {
          const awaited = entry.startsWith(AWAITED);
          const fn = calleeFn(awaited ? entry.slice(AWAITED.length) : entry, scope);
          // A generator returns an iterator, and an async function a Promise unless awaited.
          if (!fn || fn.generator || (fn.async && !awaited)) continue;
          for (const r of returnedExpressions(fn)) envParts(r, new Set(), objects);
        }
        for (const o of objects) addKeys(o);
        for (const id of ids) {
          const binding = lookup(id, scope);
          if (!binding || binding.init === null || seen.has(binding)) continue;
          seen.add(binding);
          next.push({ expr: binding.init, scope: binding.scope });
        }
      }
      frontier = next;
    }
  }
  return out;
}
