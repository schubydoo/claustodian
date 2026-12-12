// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane — skills whose `name:` is a variable, not a literal.
 *
 * The skill registry rule in extract-bundle.ts (extractSkillCommands) reads
 * `name:"loop"` beside a `menuDescription:` or `whenToUse:` marker. From about
 * 2.1.232 several skills register with a variable instead:
 *
 *   2.1.232  var Skt="loop";…{name:Skt,menuDescription:"Repeat a prompt…",aliases:["proactive"]}
 *   2.1.314  chunk A: …Moi="setup-claude"…export{…,Moi,…}
 *            chunk B: import{Moi}from"/$bunfs/root/chunk-ppgjwzdp.js";…{name:Moi,aliases:["setup-cowork"],menuDescription:…}
 *
 * A literal rule cannot see either, so the skill and every alias on it were lost:
 * `/schedule` and `/loop` from 2.1.232, `/setup-claude` and `/explain-usage` later.
 *
 * THE OBJECT IS THE EVIDENCE, AS BEFORE. An entry is an object literal with a `name`
 * property whose value is an identifier, and a `menuDescription` or `whenToUse`
 * property, or `userInvocable` or `rowFromHost` set to `!0` or `true`: the same
 * markers the literal rule needs. Only the name moves.
 *
 * A description can be a variable too, and it resolves under the same rules as a name:
 *   2.1.337  var ps="Design guidance and fundamentals for Artifacts.";…
 *            Xu({name:j7,description:ps,whenToUse:ms,…})
 *
 * A workflow is not a skill. Built-in workflows register as
 * `VG(script,{name:te7,description:…,whenToUse:…,phases:[…]})`, which adds them to
 * the list the Workflow tool loads beside the user's own `.js` workflows. They carry
 * `whenToUse` too, so an object with a `phases` key is skipped: from 2.1.146 that is
 * `/autopilot`, `/bughunt`, `/plan-hunter` and the other built-in workflows.
 *
 * RESOLVING THE NAME. The identifier resolves by lexical scope (js-scope.ts), to
 * the binding that is visible at the object, and that binding must hold one string
 * literal:
 *   - a declaration `X="literal"`, with no assignment or update to that same binding
 *     that could change it;
 *   - or an import, followed to the one chunk that exports every name imported from
 *     that path (the fingerprint the control lane uses, since a chunk carries no name
 *     of its own), then to that chunk's top-level binding, under the same rule.
 * A parameter or a destructured name resolves to nothing, and so does a global.
 * The object must also not be able to replace its `name`: a second `name` key, or
 * a spread or computed key after it, rejects the entry. Anything else is a miss,
 * never a guess. The name must also fit the skill grammar (`[a-z][a-z0-9-]+`).
 *
 * From 2.1.333 the name and the aliases can also be properties of an object, followed
 * the same way, if no chunk writes a property of that object. An alias can be a
 * variable too:
 *   chunk A: var Uvo={name:"doctor",aliases:["checkup"]};export{Uvo}
 *   chunk B: Mu({name:Uvo.name,aliases:Uvo.aliases,menuDescription:…})
 *   chunk C: Mu({name:B9,aliases:[Exn],menuDescription:…})
 *
 * COMMAND FACTORIES. From 2.1.333 a command can be a call to a function that spreads
 * its one argument into the command object, so the name and the `type` marker of
 * extractCommands stand apart:
 *   function ZWt(e){return{...e,type:"local",…}}   ZWt({name:"stickers",…})
 * The call is a command when its function is exactly that (isCommandFactory), declared
 * once in the same chunk, and the name in the argument is a literal.
 *
 * COMMAND OBJECTS. In 2.1.337 a command object can name itself with a variable, or
 * spread a variable that holds its name, so the literal rule of extractCommands sees
 * no name:
 *   var mte="limit-reset";…{type:"local-jsx",name:mte,get description(){…}}
 *   var aCt="big-bets";var QYn={name:aCt,description:"…"},ZYn={...QYn,type:"local-jsx",…}
 * The object is a command when its `type` is a command type. A spread form must have
 * exactly one spread, of a variable, and no `name` key of its own. The name and
 * description then come from that variable's object, under the rules above.
 *
 * This lane is additive. A name the literal rule finds keeps its evidence and its
 * description; see withVariableSkills.
 */

import { importOrExportName, isNode, type Node } from './control-lane.js';
import { lookup, patternNames, walkScopes, type Binding, type Scope } from './js-scope.js';

const SKILL_NAME = /^[a-z][a-z0-9-]+$/;

/** How many `var A=B` steps a name may take to reach its literal. */
const MAX_NAME_STEPS = 3;

/** One variable-named skill entry, before its name is resolved. */
interface Entry {
  /** The `name` value: a variable, a property of one (`U.name`), or a string. */
  name: Node;
  scope: Scope;
  description: string | undefined;
  /** The `aliases` value: an array, or a property of a variable (`U.aliases`). */
  aliases: Node | undefined;
  /** A description written as a variable or a property of one; see descriptionValue. */
  descriptionValue?: Node;
  /** The call that builds the entry, for a command; see COMMAND FACTORIES. */
  factory?: string;
  /** Set for a command object; see COMMAND OBJECTS. */
  command?: true;
  /** The variable a command object spreads, which holds its name and description. */
  spread?: Node;
}

/** What one chunk contributes; see collectSkillEvidence. */
export interface SkillEvidence {
  entries: Entry[];
  /** The chunk's top-level scope, which its imports and exports bind in. */
  root: Scope;
  /** Bindings an assignment or update may change, so they hold no single literal. */
  written: Set<Binding>;
  /** Bindings whose object this chunk writes a property of, or deletes one from. */
  mutated: Set<Binding>;
  /** Functions that build a command from their one argument, by binding. */
  factories: Set<Binding>;
  /** Module path → the export names this chunk imports from it. */
  importNames: Map<string, Set<string>>;
  /** Export name → the local it publishes. */
  exports: Map<string, string>;
}

/** A resolved skill: its `/name`, its description, and whether it is an alias. */
export interface VariableSkill {
  symbol: string;
  description?: string;
  alias: boolean;
  /** Set when a command factory built it, so it is no skill. */
  registry?: 'command';
}

/** A property's key as written, or undefined for a computed key or a spread. */
function keyName(p: Node): string | undefined {
  if (p.type !== 'Property' || p.computed) return undefined;
  const key = p.key as Node;
  if (key.type === 'Identifier') return key.name as string;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return undefined;
}

/** A static string: a string literal, or a template literal with no `${…}`. */
function staticString(n: unknown): string | undefined {
  if (!isNode(n)) return undefined;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && (n.expressions as unknown[]).length === 0) {
    // An untagged template has no invalid escape, so its `cooked` text is always set.
    return ((n.quasis as Node[])[0]?.value as { cooked: string }).cooked;
  }
  return undefined;
}

/**
 * The description an entry carries, in the literal rule's order: `menuDescription`,
 * then `description`, then a `get description(){return "…"}` getter.
 */
function entryDescription(props: Node[]): string | undefined {
  const byKey = (k: string) => props.find((p) => keyName(p) === k && p.kind === 'init');
  const menu = staticString(byKey('menuDescription')?.value);
  if (menu !== undefined) return menu;
  const plain = staticString(byKey('description')?.value);
  if (plain !== undefined) return plain;
  const getter = props.find((p) => keyName(p) === 'description' && p.kind === 'get');
  const body = ((getter?.value as Node | undefined)?.body as Node | undefined)?.body as
    Node[] | undefined;
  const ret = body?.length === 1 && body[0]?.type === 'ReturnStatement' ? body[0] : undefined;
  return staticString(ret?.argument);
}

/**
 * The `menuDescription` or `description` of an entry when it is a variable or a
 * property of one, in that order. It counts only when entryDescription finds no text.
 * A key that a later spread or computed key could replace gives no description.
 */
function descriptionValue(props: Node[]): Node | undefined {
  for (const key of ['menuDescription', 'description']) {
    const index = props.findIndex((p) => keyName(p) === key && p.kind === 'init');
    if (index === -1) continue;
    if (!isFinal(props, index, key)) return undefined;
    const v = props[index]?.value as Node;
    if (v.type === 'Identifier' || member(v)) return v;
  }
  return undefined;
}

/** `!0` or `true`. */
function isTrue(v: Node): boolean {
  if (v.type === 'Literal') return v.value === true;
  const arg = v.argument as Node | undefined;
  return v.type === 'UnaryExpression' && v.operator === '!' && arg?.value === 0;
}

/** True when no later key of the object can replace the `key` at `index`. */
function isFinal(props: Node[], index: number, key: string): boolean {
  return props.every((p, i) => {
    if (i === index) return true;
    if (keyName(p) === key) return false;
    return i < index || (p.type !== 'SpreadElement' && !p.computed);
  });
}

/** The value of `key` in an object literal, when nothing later in it can replace it. */
function finalValue(object: unknown, key: string): Node | undefined {
  if (!isNode(object) || object.type !== 'ObjectExpression') return undefined;
  const props = object.properties as Node[];
  const index = props.findIndex((p) => keyName(p) === key && p.kind === 'init');
  return index !== -1 && isFinal(props, index, key) ? (props[index]?.value as Node) : undefined;
}

/** A synthetic `U.key` node, read by member() like one written in the source. */
function field(object: Node, key: string): Node {
  return {
    type: 'MemberExpression',
    object,
    property: { type: 'Identifier', name: key },
    computed: false,
  };
}

/** `U` and `name` of a plain `U.name`. */
function member(n: unknown): { object: string; key: string } | undefined {
  if (!isNode(n) || n.type !== 'MemberExpression' || n.computed === true) return undefined;
  const object = n.object as Node;
  return object.type === 'Identifier'
    ? { object: object.name as string, key: (n.property as Node).name as string }
    : undefined;
}

const COMMAND_TYPES: ReadonlySet<unknown> = new Set(['local', 'local-jsx', 'prompt']);

/**
 * True for `function Z(e){return{...e,type:"local",…}}`: its one argument, spread into a
 * command. The type is written after the spread, and nothing after it adds a name.
 */
function isCommandFactory(fn: Node): boolean {
  const [param, ...more] = fn.params as Node[];
  if (fn.async === true || fn.generator === true) return false;
  if (param?.type !== 'Identifier' || more.length > 0) return false;
  const [statement] = (fn.body as Node).body as Node[];
  const object = statement?.type === 'ReturnStatement' ? statement.argument : undefined;
  if (!isNode(object) || object.type !== 'ObjectExpression') return false;
  const props = object.properties as Node[];
  const spreads = props.filter((p) => p.type === 'SpreadElement' || p.computed === true);
  const argument = spreads[0]?.argument as Node | undefined;
  if (spreads.length !== 1 || argument?.type !== 'Identifier' || argument.name !== param.name) {
    return false;
  }
  if (props.some((p) => ['name', 'aliases', 'description'].includes(keyName(p) ?? '')))
    return false;
  return COMMAND_TYPES.has(staticString(finalValue(object, 'type')));
}

/** Every variable-named skill entry, write, import and export in one chunk. */
export function collectSkillEvidence(program: Node): SkillEvidence {
  const entries: Entry[] = [];
  const writes: { name: string; scope: Scope; value: string | undefined }[] = [];
  const importNames = new Map<string, Set<string>>();
  const exports = new Map<string, string>();
  const mutations: { name: string; scope: Scope }[] = [];
  const functions: { node: Node; scope: Scope }[] = [];
  const variables: { name: string; scope: Scope }[] = [];
  const root = walkScopes(program, (node, scope) => {
    if (node.type === 'VariableDeclarator') {
      const id = node.id as Node;
      if (id.type === 'Identifier' && node.init) variables.push({ name: id.name as string, scope });
      return;
    }
    if (node.type === 'FunctionDeclaration') {
      functions.push({ node, scope });
      return;
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee as Node;
      const [object, ...more] = node.arguments as Node[];
      const name = finalValue(object, 'name');
      if (callee.type !== 'Identifier' || more.length > 0 || staticString(name) === undefined)
        return;
      const description = staticString(finalValue(object, 'description'));
      const aliases = finalValue(object, 'aliases');
      entries.push({
        name: name as Node,
        scope,
        description,
        aliases,
        factory: callee.name as string,
      });
      return;
    }
    if (node.type === 'UnaryExpression' && node.operator === 'delete') {
      const target = node.argument as Node;
      const object = target.type === 'MemberExpression' ? (target.object as Node) : undefined;
      if (object?.type === 'Identifier') mutations.push({ name: object.name as string, scope });
      return;
    }
    if (node.type === 'ObjectExpression') {
      const props = node.properties as Node[];
      const value = finalValue(node, 'name');
      const command = COMMAND_TYPES.has(staticString(finalValue(node, 'type')));
      if (command && !props.some((p) => keyName(p) === 'name')) {
        const spreads = props.filter((p) => p.type === 'SpreadElement' || p.computed === true);
        const spread = spreads[0]?.argument as Node | undefined;
        if (spreads.length === 1 && spread?.type === 'Identifier') {
          // A key written after the spread replaces the spread variable's value,
          // even when that key cannot be read.
          const at = props.indexOf(spreads[0] as Node);
          const own = (k: string) => props.slice(at + 1).find((p) => keyName(p) === k);
          const ownDescription = own('description') ?? own('menuDescription');
          entries.push({
            name: field(spread, 'name'),
            scope,
            description: entryDescription(props.slice(at + 1)),
            aliases: own('aliases') ? (own('aliases')?.value as Node) : field(spread, 'aliases'),
            command: true,
            ...(ownDescription ? {} : { spread }),
          });
        }
        return;
      }
      if (!value || (value.type !== 'Identifier' && !member(value))) return;
      if (command) {
        entries.push({
          name: value,
          scope,
          description: entryDescription(props),
          descriptionValue: descriptionValue(props),
          aliases: props.find((p) => keyName(p) === 'aliases')?.value as Node | undefined,
          command: true,
        });
        return;
      }
      const marked = props.some((p) => {
        const k = keyName(p);
        if (k === 'menuDescription' || k === 'whenToUse') return true;
        if ((k !== 'userInvocable' && k !== 'rowFromHost') || p.kind !== 'init') return false;
        return isTrue(p.value as Node);
      });
      if (!marked || props.some((p) => keyName(p) === 'phases')) return;
      entries.push({
        name: value,
        scope,
        description: entryDescription(props),
        descriptionValue: descriptionValue(props),
        aliases: props.find((p) => keyName(p) === 'aliases')?.value as Node | undefined,
      });
      return;
    }
    if (node.type === 'AssignmentExpression') {
      const left = node.left as Node;
      if (left.type === 'Identifier') {
        const value = node.operator === '=' ? staticString(node.right) : undefined;
        writes.push({ name: left.name as string, scope, value });
      } else if (left.type === 'MemberExpression') {
        const object = left.object as Node;
        if (object.type === 'Identifier') mutations.push({ name: object.name as string, scope });
      } else {
        // `({n}=o)` or `[n]=a` writes every name of the pattern.
        for (const name of patternNames(left, [])) writes.push({ name, scope, value: undefined });
      }
      return;
    }
    // `for(n of xs)` and `for(n in o)` write to a variable declared elsewhere.
    if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
      const left = node.left as Node;
      if (left.type !== 'VariableDeclaration') {
        for (const name of patternNames(left, [])) writes.push({ name, scope, value: undefined });
      }
    }
    if (node.type === 'UpdateExpression') {
      const target = node.argument as Node;
      if (target.type === 'Identifier') {
        writes.push({ name: target.name as string, scope, value: undefined });
      }
      return;
    }
    if (node.type === 'ImportDeclaration') {
      const source = importOrExportName(node.source);
      for (const spec of node.specifiers as Node[]) {
        if (spec.type !== 'ImportSpecifier') continue;
        const names = importNames.get(source) ?? new Set<string>();
        names.add(importOrExportName(spec.imported));
        importNames.set(source, names);
      }
      return;
    }
    // A re-export facade (`export{X}from"m"`) publishes another module's name, so it
    // must not fingerprint this chunk as that name's source.
    if (node.type === 'ExportNamedDeclaration' && node.source == null) {
      for (const spec of node.specifiers as Node[]) {
        exports.set(importOrExportName(spec.exported), importOrExportName(spec.local));
      }
    }
  });
  // A write leaves a binding with one literal only when it writes that same literal.
  const written = new Set<Binding>();
  for (const { name, scope, value } of writes) {
    const binding = lookup(name, scope);
    if (binding && (value === undefined || staticString(binding.init) !== value)) {
      written.add(binding);
    }
  }
  const mutated = new Set<Binding>();
  for (const { name, scope } of mutations) {
    const binding = lookup(name, scope);
    if (binding) mutated.add(binding);
  }
  // A function name declared twice, or also a variable, could call either.
  const declared = new Map<Binding, Node[]>();
  for (const { node, scope } of functions) {
    const binding = lookup((node.id as Node).name as string, scope);
    if (binding) declared.set(binding, [...(declared.get(binding) ?? []), node]);
  }
  const assigned = new Set(variables.map(({ name, scope }) => lookup(name, scope)));
  const factories = new Set<Binding>();
  for (const [binding, nodes] of declared) {
    const [only] = nodes as [Node];
    if (
      nodes.length === 1 &&
      !assigned.has(binding) &&
      !written.has(binding) &&
      isCommandFactory(only)
    ) {
      factories.add(binding);
    }
  }
  return { entries, root, written, mutated, factories, importNames, exports };
}

/**
 * Resolves every chunk's entries to skill names, across chunks where an entry's name
 * is imported. See the file header for the rules.
 */
export function resolveVariableSkills(chunks: readonly SkillEvidence[]): VariableSkill[] {
  // A module path resolves only when exactly one chunk exports every name imported
  // from it, as in the control lane.
  const namesBySource = new Map<string, Set<string>>();
  for (const chunk of chunks) {
    for (const [source, names] of chunk.importNames) {
      const all = namesBySource.get(source) ?? new Set<string>();
      for (const n of names) all.add(n);
      namesBySource.set(source, all);
    }
  }
  const chunkBySource = new Map<string, SkillEvidence>();
  for (const [source, names] of namesBySource) {
    const matches = chunks.filter((c) => [...names].every((n) => c.exports.has(n)));
    if (matches.length === 1) chunkBySource.set(source, matches[0] as SkillEvidence);
  }
  /** The binding a name in `chunk` refers to, and the chunk that declares it. */
  const follow = (
    chunk: SkillEvidence,
    name: string,
    scope: Scope
  ): { owner: SkillEvidence; binding: Binding } | undefined => {
    const binding = lookup(name, scope);
    if (!binding) return undefined;
    if (!binding.imported) return { owner: chunk, binding };
    const owner = chunkBySource.get(binding.imported.source);
    const local = owner?.exports.get(binding.imported.name);
    // An export of an import (`import{a}…;export{a}`) is not followed further.
    const target = owner && local !== undefined ? lookup(local, owner.root) : undefined;
    return owner && target && !target.imported ? { owner, binding: target } : undefined;
  };
  /** Every binding whose object some chunk writes a property of, imports followed. */
  const mutated = new Set<Binding>();
  for (const chunk of chunks) {
    for (const binding of chunk.mutated) {
      const owner = binding.imported && chunkBySource.get(binding.imported.source);
      const local = binding.imported && owner?.exports.get(binding.imported.name);
      const target = owner && local !== undefined ? lookup(local, owner.root) : binding;
      if (target) mutated.add(target);
    }
  }
  /**
   * The value a variable, or a property of one, holds: an expression and where it is.
   * A variable that holds another variable (`var Ln=h3`, 2.1.337 `/ship-local`) is
   * followed to that variable's value, for at most MAX_NAME_STEPS steps.
   */
  const value = (
    chunk: SkillEvidence,
    node: Node,
    scope: Scope,
    steps = 0
  ): { node: Node; chunk: SkillEvidence; scope: Scope } | undefined => {
    const from = member(node);
    if (!from && node.type !== 'Identifier') return { node, chunk, scope };
    const found = follow(chunk, from ? from.object : (node.name as string), scope);
    if (!found || found.owner.written.has(found.binding) || mutated.has(found.binding)) {
      return undefined;
    }
    const { owner, binding } = found;
    const init = from ? finalValue(binding.init, from.key) : undefined;
    const held = from ? init : binding.init;
    if (!isNode(held)) return undefined;
    if (held.type === 'Identifier') {
      return steps < MAX_NAME_STEPS ? value(owner, held, binding.scope, steps + 1) : undefined;
    }
    return { node: held, chunk: owner, scope: binding.scope };
  };
  const literal = (chunk: SkillEvidence, node: Node, scope: Scope): string | undefined => {
    const text = staticString(value(chunk, node, scope)?.node);
    return text !== undefined && SKILL_NAME.test(text) ? text : undefined;
  };
  const aliasesOf = (chunk: SkillEvidence, entry: Entry): string[] => {
    const list = entry.aliases && value(chunk, entry.aliases, entry.scope);
    if (list?.node.type !== 'ArrayExpression') return [];
    return (list.node.elements as Array<Node | null>)
      .map((alias) => (alias ? literal(list.chunk, alias, list.scope) : undefined))
      .filter((alias): alias is string => alias !== undefined);
  };

  const names = new Map<string, string | undefined>();
  const aliases = new Set<string>();
  const commands = new Set<string>();
  for (const chunk of chunks) {
    for (const entry of chunk.entries) {
      if (entry.factory !== undefined) {
        const factory = lookup(entry.factory, entry.scope);
        if (!factory || !chunk.factories.has(factory)) continue;
      }
      const name = literal(chunk, entry.name, entry.scope);
      if (name === undefined) continue;
      const key = `/${name}`;
      if (entry.factory !== undefined || entry.command) commands.add(key);
      const description =
        entry.description ??
        (entry.descriptionValue
          ? staticString(value(chunk, entry.descriptionValue, entry.scope)?.node)
          : undefined) ??
        (entry.spread
          ? staticString(value(chunk, field(entry.spread, 'description'), entry.scope)?.node)
          : undefined);
      if (!names.has(key) || (names.get(key) === undefined && description)) {
        names.set(key, description);
      }
      for (const alias of aliasesOf(chunk, entry)) aliases.add(`/${alias}`);
    }
  }
  const out: VariableSkill[] = [];
  for (const [symbol, description] of names) {
    out.push({
      symbol,
      alias: false,
      ...(description ? { description } : {}),
      ...(commands.has(symbol) ? { registry: 'command' as const } : {}),
    });
  }
  for (const symbol of aliases) if (!names.has(symbol)) out.push({ symbol, alias: true });
  // Each symbol is listed once, so no two compare equal.
  return out.sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
}
