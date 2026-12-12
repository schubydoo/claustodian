// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane — the mods API methods (`$.ui.toast`, `$.command.run`, ...).
 *
 * A mod calls these through the `$` argument every hook receives. The bundle
 * implements them in one object literal, a dispatch table keyed by method name:
 *
 *   {"ui.toast":{check:…,run:…}, "ui.status":{check:…,run:…}, "ui.notice":Jmn, …}
 *
 * THE KEY IS THE EVIDENCE. A key in that table is a method the mods API serves.
 * The value is not evidence: later releases point many entries at a handler built
 * elsewhere (an identifier, a call), so the share of inline `{run}` values falls
 * from release to release. The size and the `run` share only PICK the table — see
 * collectModEvidence — and then every property in it must be a readable method key.
 * A spread of a call or of a variable is read as the object literal that it names, when
 * nothing can change that object (spreadKeys). Any other spread throws.
 *
 * THE TABLE IS NOT THE WHOLE API. `ui.resolve` left it at 2.1.267 and is still a
 * method, served from the `$` client object instead. So the table proves a method
 * exists, but leaving it does not prove a removal. Mentions — method names quoted
 * anywhere else in the bundle — carry the other half: a renamed method
 * (`fs.readFile` -> `fs.read`) vanishes from the bundle entirely, a moved one does
 * not. See modEvidenceFrom and distillModObservations.
 *
 * WHAT IS REJECTED, AND WHY.
 *   - Quoted `"$.ui.toast"` strings, as evidence that a method exists. They are labels
 *     in log, error and permission text, and they disagree with the table in both
 *     directions (`$.process.spawn` is a label but not a key; `$.session.append` is a
 *     key but only appears in a template literal as a label).
 *   - The event-name string array (`[...X, "tool.call", …]`), as evidence for a
 *     METHOD. Every method is also an event, so that array spreads the method list
 *     into itself and cannot tell the two apart. It is the EVENT evidence instead:
 *     see the events section below.
 *   - The event tables. They share the dotted key shape but hold bare handlers,
 *     never `{run}` objects, so the `run` share rules them out.
 *
 * EVENTS. One array literal lists every event name the hooks engine accepts:
 *
 *   2.1.242  Dn=["PreToolUse","tool.call","ui.render", …,"engine.create",...Ct]
 *   2.1.301  ZIe=[...Ve,"tool.call","tool.check", …,"engine.create",...FKn]
 *
 * Each dotted string literal in it is one event. The spreads are not read, and each
 * must be a bare identifier, as every real one is, except `...[]`, which adds nothing
 * and does not count as a spread (the 2.1.326 method list holds one). One is
 * the method list (every method is also an event, and those publish as methods),
 * and from 2.1.265 the other is the settings hook events as `classic.<Name>`. A
 * bare capitalized literal (`PreToolUse`, before 2.1.265) is a settings hook event
 * too, so it is skipped by name shape. Any other element throws, because the array
 * is the whole event list and an element this rule cannot read would publish as a
 * removal. The array is picked by shape: one spread or more, and at least
 * MIN_EVENT_LITERALS dotted literals. If a second array ever has that shape too, the
 * lane throws rather than guess (see modEventsFrom).
 *
 * RENDER SITES. The places a mod can draw, read from a described zod enum and from
 * the calls of the hook that draws them; see modRenderSitesFrom.
 *
 * ELEMENTS. The element types a `ui.render` tree is built from, read from the
 * per-app element lists; see modElementsFrom.
 *
 * FLOOR. The table first ships in MOD_METHOD_FLOOR; mods were only announced in
 * 2.1.287. At or after the floor, zero tables means the extractor lost the API and
 * throws, because downstream zero methods reads as every method removed at once.
 * Two tables means the rule can no longer tell which is the API, and throws at any
 * version.
 *
 * COST. This lane does no parsing of its own in the cache writers: it reads each
 * chunk's AST through `extractControlMessages`'s `onProgram` callback.
 */
import { collectChildEnvNames } from './child-env.js';
import { collectEnvReadNames, resolveEnvReads, type EnvReadEvidence } from './env-reads.js';
import {
  collectSkillEvidence,
  resolveVariableSkills,
  type SkillEvidence,
  type VariableSkill,
} from './skill-lane.js';
import { collectHookEvidence, hookEventsFrom, type HookEvidence } from './hook-lane.js';
import {
  collectModelEvidence,
  modelsFrom,
  type ModelEvidence,
  type ModelObservation,
} from './model-lane.js';
import {
  betasFrom,
  collectBetaEvidence,
  type BetaEvidence,
  type BetaObservation,
} from './beta-lane.js';
import { compareVersionsAsc } from './lib.js';
import {
  extractControlMessages,
  importOrExportName,
  isNode,
  parse,
  walk,
  type Node,
} from './control-lane.js';
import { lookup, walkScopes, type Scope } from './js-scope.js';

/** First release whose bundle carries the mods API dispatch table. */
export const MOD_METHOD_FLOOR = '2.1.242';

/**
 * The fewest dotted keys a table may have. The real table never had fewer than 35
 * (2.1.242), while 2.1.300 also carries single-key handler registrations such as
 * `{"prompt.compose":{name:"core",run:…}}`, which have the table's shape at one key.
 */
const MIN_TABLE_KEYS = 10;

/** A dispatch-table key: `namespace.method`. */
const METHOD_KEY = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/;

/**
 * The fewest dotted literals the event array may have. Smaller arrays with a spread,
 * such as `[...X,"turn.step","process.spawn"]`, are other lists of event names.
 */
const MIN_EVENT_LITERALS = 8;

/** A settings hook event written bare, as the 2.1.242 event array writes `PreToolUse`. */
const HOOK_EVENT_NAME = /^[A-Z][A-Za-z]*$/;

/** A render site's name, the value of `e.component` in a `ui.render` hook. */
const RENDER_SITE_NAME = /^[A-Z][A-Za-z]*$/;

/**
 * A site the enum's text names as left out of its array, from 2.1.323: "…one name
 * per render site of the hooks engine (…), but `AbovePromptList`, which the engine
 * asks itself while it draws `AbovePrompt`, and `Backdrop`, which a surface asks for
 * as `Theme`'s `backdrop`." Only the names before a ", which" are exceptions. From
 * 2.1.331 one "which" can follow several names: "`Ask`, `StatusLine` and `Underlay`,
 * which the terminal alone draws". The list starts the clause or follows a comma, so a
 * name the text says something else about ("while it draws `AbovePrompt`") and `Theme`
 * (not a site) are not read. siteEnumOf refuses a list this does not match whole.
 */
const EXCEPTED_SITES =
  /, (?:but |and )?(`[A-Z][A-Za-z]*`(?:(?:, (?:and )?| and )`[A-Z][A-Za-z]*`)*), which /g;

/** The text the bundle gives the render-site enum, from RENDER_SITE_ENUM_FLOOR. */
const RENDER_SITE_DESCRIBE = /^(?:@internal )?A component a plugin may draw through `ui\.render`/;

/** An element name, the `type` of a node in a `ui.render` tree: `Box`, and early on `div`. */
const ELEMENT_NAME = /^[A-Za-z]+$/;

/**
 * The fewest distinct elements the per-app lists may hold. They held 5 at 2.1.242 and
 * grow after that, so a smaller object with a `terminal` key is something else.
 */
const MIN_ELEMENTS = 4;

/** First release whose bundle carries the described render-site enum. */
export const RENDER_SITE_ENUM_FLOOR = '2.1.285';

/** A non-computed property key written as a string literal, else undefined. */
function literalKey(property: unknown): string | undefined {
  if (!isNode(property) || property.type !== 'Property' || property.computed === true) {
    return undefined;
  }
  const key = property.key;
  return isNode(key) && key.type === 'Literal' && typeof key.value === 'string'
    ? key.value
    : undefined;
}

function hasRunMember(value: unknown): boolean {
  if (!isNode(value) || value.type !== 'ObjectExpression') return false;
  return (value.properties as unknown[]).some(
    (p) => isNode(p) && p.type === 'Property' && isNode(p.key) && p.key.name === 'run'
  );
}

/** A candidate dispatch table: its method keys, and every property it cannot read. */
export interface ModTable {
  keys: string[];
  /** A spread, a computed key, or a literal key that is not `namespace.method`. */
  unreadable: string[];
}

function describeProperty(property: Node): string {
  if (property.type === 'SpreadElement') return 'a spread';
  if (property.computed === true) return 'a computed key';
  const key = literalKey(property);
  return key === undefined
    ? `a ${String((property.key as Node | undefined)?.type)} key`
    : `key "${key}"`;
}

/** A candidate event array: its event names, and every element it cannot read. */
export interface ModEventArray {
  events: string[];
  /** An element that is neither a spread, a dotted literal, nor a bare hook event name. */
  unreadable: string[];
}

/** One chunk's evidence: its candidate tables and event arrays, and every method-shaped string. */
export interface ModEvidence {
  tables: ModTable[];
  eventArrays: ModEventArray[];
  /** Every string literal, and template literal without substitutions, shaped `ns.method`. */
  names: string[];
  /** Each described render-site enum: its members, and every element it cannot read. */
  siteEnums: Array<{ sites: string[]; unreadable: string[] }>;
  /** The first argument of each `X.useRenderInput` call that is a site name. */
  siteCalls: string[];
  /** A note for each such call whose first argument is not readable as a site. */
  siteCallsUnreadable: string[];
  /**
   * Calls of a top-level or imported function, by callee (see calleeKey): the site
   * names passed first, and a note for the first other argument. modRenderSitesFrom
   * picks the render hook from these.
   */
  bareSites: Map<string, Set<string>>;
  bareOther: Map<string, string>;
  /** Module path → the export names this chunk imports from it. */
  importNames: Map<string, Set<string>>;
  /** Exported name → local name, for this chunk's own `export{…}` lists. */
  exports: Map<string, string>;
  /** Each candidate per-app element list object: every element name it holds. */
  elementLists: Array<{ elements: string[]; unreadable: string[] }>;
}

/**
 * The elements of a per-app element list object, or undefined when `node` is not one:
 * `{terminal:["Box","Text",…],desktop:[…],…}`, a `terminal` key, every value an array
 * of string literals, and at least MIN_ELEMENTS distinct names, so a small look-alike
 * such as `{terminal:[]}` is not picked. If a second object ever has that shape too,
 * the lane throws rather than guess.
 */
function elementListsOf(node: Node): { elements: string[]; unreadable: string[] } | undefined {
  const props = node.properties as Node[];
  const keyOf = (p: Node) => (p.key as Node).name ?? (p.key as Node).value;
  if (!props.some((p) => p.type === 'Property' && keyOf(p) === 'terminal')) return undefined;
  const lists = props.every(
    (p) =>
      p.type === 'Property' &&
      (p.value as Node).type === 'ArrayExpression' &&
      ((p.value as Node).elements as Array<Node | null>).every(
        (e) => e?.type === 'Literal' && typeof e.value === 'string'
      )
  );
  if (!lists) return undefined;
  const names = new Set(
    props.flatMap((p) => ((p.value as Node).elements as Node[]).map((e) => String(e.value)))
  );
  if (names.size < MIN_ELEMENTS) return undefined;
  const elements: string[] = [];
  const unreadable: string[] = [];
  for (const p of props) {
    if (p.computed === true) unreadable.push('a computed app key');
    for (const e of (p.value as Node).elements as Node[]) {
      const name = String(e.value);
      if (ELEMENT_NAME.test(name)) elements.push(name);
      else unreadable.push(`"${name}"`);
    }
  }
  return { elements, unreadable };
}

/**
 * The members of a described render-site enum, or undefined when `node` is not one:
 * `B([…]).describe("@internal A component a plugin may draw through `ui.render`…")`.
 * The members are the array's names and the exceptions its text names after ", but"
 * (EXCEPTED_SITES). Together they are the whole list. Without the exceptions, the
 * text's own "but" turns 2.1.323 into a removal of `Backdrop`, which still draws.
 */
function siteEnumOf(node: Node): { sites: string[]; unreadable: string[] } | undefined {
  const callee = node.callee as Node;
  const [text] = node.arguments as Node[];
  if (
    callee.type !== 'MemberExpression' ||
    (callee.property as Node).name !== 'describe' ||
    text?.type !== 'Literal' ||
    typeof text.value !== 'string' ||
    !RENDER_SITE_DESCRIBE.test(text.value)
  ) {
    return undefined;
  }
  const inner = callee.object as Node;
  const [list] = inner.type === 'CallExpression' ? (inner.arguments as Node[]) : [];
  if (list?.type !== 'ArrayExpression') {
    return { sites: [], unreadable: [`an enum built from a ${String(list?.type ?? inner.type)}`] };
  }
  const sites: string[] = [];
  const unreadable: string[] = [];
  for (const element of list.elements as Array<Node | null>) {
    if (
      element?.type === 'Literal' &&
      typeof element.value === 'string' &&
      RENDER_SITE_NAME.test(element.value)
    ) {
      sites.push(element.value);
    } else unreadable.push(element === null ? 'a hole' : `a ${element.type}`);
  }
  const butAt = text.value.indexOf(', but ');
  if (butAt !== -1) {
    const clause = text.value.slice(butAt).split(/\.(?:\s|$)/)[0] as string;
    const lists = [...clause.matchAll(EXCEPTED_SITES)].map((m) => m[1] as string);
    if (lists.length === 0) unreadable.push('a "but" clause that names no site');
    // Each name that starts an item of the clause must be in a list that was read.
    if (/, (?:but |and )?`[A-Z]/.test(clause.replace(EXCEPTED_SITES, ' '))) {
      unreadable.push('a "but" clause with a list of sites it cannot read');
    }
    sites.push(...lists.flatMap((list) => list.match(/[A-Z][A-Za-z]*/g) ?? []));
  }
  return { sites, unreadable };
}

/** The event array's reading of one array literal, or undefined when it is not a candidate. */
function eventArrayOf(node: Node): ModEventArray | undefined {
  const events: string[] = [];
  const unreadable: string[] = [];
  let spreads = 0;
  for (const element of node.elements as Array<Node | null>) {
    if (element?.type === 'SpreadElement') {
      const argument = element.argument as Node;
      // `...[]` adds no element. From 2.1.326 the method list holds one, and counting
      // it as a spread would make that list a second event-array candidate.
      if (argument.type === 'ArrayExpression' && (argument.elements as unknown[]).length === 0) {
        continue;
      }
      spreads += 1;
      // Every real spread names a list bound elsewhere (the methods, the classic
      // events). An inlined array or a conditional could carry events the rule never
      // reads, so it is refused rather than skipped.
      if (argument.type !== 'Identifier') unreadable.push(`a spread of a ${argument.type}`);
    } else if (element?.type === 'Literal' && typeof element.value === 'string') {
      if (METHOD_KEY.test(element.value)) events.push(element.value);
      else if (!HOOK_EVENT_NAME.test(element.value)) unreadable.push(`"${element.value}"`);
    } else unreadable.push(element === null ? 'a hole' : `a ${element.type}`);
  }
  return spreads > 0 && events.length >= MIN_EVENT_LITERALS ? { events, unreadable } : undefined;
}

function stringValue(node: Node): string | undefined {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type !== 'TemplateLiteral' || (node.expressions as unknown[]).length !== 0)
    return undefined;
  const cooked = ((node.quasis as Node[])[0]?.value as { cooked?: unknown } | undefined)?.cooked;
  return typeof cooked === 'string' ? cooked : undefined;
}

/**
 * A table spread that names its source: `...R_o()`, `...J5i(e)` (the arguments do not
 * matter, see spreadKeys), or a bare variable, `...V1o`.
 */
type NamedSpread = { name: string; call: boolean };

function namedSpread(node: unknown): NamedSpread | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === 'Identifier') return { name: String(node.name), call: false };
  if (node.type !== 'CallExpression') return undefined;
  const callee = node.callee as Node;
  return callee.type === 'Identifier' ? { name: String(callee.name), call: true } : undefined;
}

/**
 * True for the one call that draws a mod's own site, from 2.1.333:
 *
 *   yo(Ki,{NamedRowSite:()=>yg,…}) … function yg(d){…X.useRenderInput(m.component,…)…}
 *
 * A mod names such a site itself, in a name that starts lowercase, and the release
 * checks that before it renders `NamedRowSite`. So the call names no Claude Code site.
 * Only that exported component may hold it: a computed site anywhere else could stand
 * for sites this lane would then report as removed.
 */
function drawsModSite(
  site: Node | undefined,
  ancestors: readonly Node[],
  namedRowSites: ReadonlySet<string>
): boolean {
  if (site?.type !== 'MemberExpression' || site.computed === true) return false;
  if ((site.object as Node).type !== 'Identifier') return false;
  if ((site.property as Node).name !== 'component') return false;
  const top = ancestors[1];
  return top?.type === 'FunctionDeclaration' && namedRowSites.has(String((top.id as Node).name));
}

/**
 * True for a hook call that draws a mod's own site from 2.1.336, where no export names
 * `NamedRowSite` any more:
 *
 *   function wg(d){let w=E(23),{row:a,site:m,named:c,draw:p}=d;…Dy(m.component,W,z)…}
 *
 * The site object comes from the `site` key of a destructuring that also takes
 * `named`, the mod's own name for the row, in the top-level function holding the call.
 */
function drawsNamedSite(call: Node, ancestors: readonly Node[]): boolean {
  const [site] = call.arguments as Node[];
  if (site?.type !== 'MemberExpression' || site.computed === true) return false;
  const object = site.object as Node;
  if (object.type !== 'Identifier' || (site.property as Node).name !== 'component') return false;
  const top = ancestors[1];
  if (top?.type !== 'FunctionDeclaration') return false;
  return ((top.body as Node).body as Node[]).some(
    (statement) =>
      statement.type === 'VariableDeclaration' &&
      (statement.declarations as Node[]).some((d) => {
        const pattern = d.id as Node;
        if (pattern.type !== 'ObjectPattern') return false;
        const keys = new Map(
          (pattern.properties as Node[]).flatMap((p) =>
            p.type === 'Property' ? [[(p.key as Node).name, p.value as Node] as const] : []
          )
        );
        const bound = keys.get('site');
        return keys.has('named') && bound?.type === 'Identifier' && bound.name === object.name;
      })
  );
}

/**
 * A callee's key in ModEvidence.bareSites: `L:<name>` for a top-level binding of this
 * chunk, `I:<path>\0<name>` for an import, else undefined (a local binding, a global).
 */
function calleeKey(name: string, scope: Scope, root: Scope): string | undefined {
  const binding = lookup(name, scope);
  if (binding?.scope !== root) return undefined;
  return binding.imported ? `I:${binding.imported.source}\0${binding.imported.name}` : `L:${name}`;
}

/** `F` of the module export getter `NamedRowSite:()=>F`, which the minifier keeps named. */
function namedRowSiteOf(node: Node): string | undefined {
  if (node.type !== 'Property' || (node.key as Node).name !== 'NamedRowSite') return undefined;
  const getter = node.value as Node;
  if (getter.type !== 'ArrowFunctionExpression') return undefined;
  const result = getter.body as Node;
  return result.type === 'Identifier' ? String(result.name) : undefined;
}

/** What a chunk holds that a named spread is resolved against. */
interface SpreadScope {
  /** Functions declared at the top of the chunk. */
  functions: ReadonlyMap<string, Node>;
  /** The initial values of variables declared at the top of the chunk. */
  variables: ReadonlyMap<string, unknown>;
  /** How often each name occurs in the chunk. An export of it does not count. */
  occurrences: ReadonlyMap<string, number>;
  /** The names the chunk exports. */
  exported: ReadonlySet<string>;
  /** True when each `Object` in the chunk is a plain use of the global. */
  globalObject: boolean;
}

/**
 * The parents under which an identifier is only read. A binding or a reassignment of
 * the name has another parent, so `Object` under these alone is the global.
 */
const READ_PARENTS: ReadonlySet<string> = new Set([
  'MemberExpression',
  'CallExpression',
  'BinaryExpression',
]);

/** The statements a spread function may hold before its one `return` (see spreadKeys). */
const DECLARATIONS: ReadonlySet<string> = new Set(['VariableDeclaration', 'FunctionDeclaration']);

/** True for `Object()`, which is a new empty object. */
function isEmptyObjectCall(node: Node | undefined): boolean {
  if (node?.type !== 'CallExpression') return false;
  const callee = node.callee as Node;
  return (
    callee.type === 'Identifier' &&
    callee.name === 'Object' &&
    (node.arguments as unknown[]).length === 0
  );
}

/** Every property of `properties`, read as a method key or named as unreadable. */
function methodKeys(
  properties: readonly Node[],
  spread: string
): { keys: string[]; unreadable: string[] } {
  const keys: string[] = [];
  const unreadable: string[] = [];
  for (const property of properties) {
    const key = literalKey(property);
    if (key !== undefined && METHOD_KEY.test(key)) keys.push(key);
    else unreadable.push(`${describeProperty(property)} in ${spread}`);
  }
  return { keys, unreadable };
}

/**
 * The object a named table spread adds, read as table properties. The name must be
 * declared at the top of this chunk and occur exactly twice: in its declaration and in
 * this spread. An exported function also occurs in its export, which cannot change what a
 * call returns. An exported variable is refused, because another chunk can write to the
 * object it holds. Any other occurrence, such as a parameter, a destructured name, a
 * class or catch binding, a reassignment, or a write to a property, could change what
 * the spread adds, so it throws.
 *
 * A call is readable when its function is plain and its body is declarations, then one
 * `return` of an object literal, so that literal is the only result. A nested function
 * declaration runs nothing and its own `return` leaves only itself:
 *   2.1.326  ...R_o()    function R_o(){return{}}
 *   2.1.333  ...J5i(e)   function J5i(e){let n=…,r=…;return{"fs.remove":r(…),…}}
 *   2.1.333  ...B1o()    function B1o(){return Object()}
 *   2.1.336  ...Lbo(e)   function Lbo(e){let o;function s(h,y){…}let g=…;return{"process.open":s(…),…}}
 * A variable is readable when its initial value is an object literal:
 *   2.1.333  ...V1o      var V1o={"feedback.review":{…},…}
 * Every property must be readable as a method key, as a table's own must.
 */
function spreadKeys(
  { name, call }: NamedSpread,
  scope: SpreadScope
): { keys: string[]; unreadable: string[] } {
  const spread = `a spread of ${name}${call ? '()' : ''}`;
  const refuse = (why: string) => ({ keys: [], unreadable: [`${spread}, whose ${why}`] });
  const once = scope.occurrences.get(name) === 2;
  if (!call) {
    if (!once || scope.exported.has(name) || !scope.variables.has(name)) {
      return refuse('name is not only one top-level variable and this spread');
    }
    const value = scope.variables.get(name);
    if (!isNode(value) || value.type !== 'ObjectExpression') {
      return refuse('value is not an object literal');
    }
    return methodKeys(value.properties as Node[], spread);
  }
  const fn = scope.functions.get(name);
  if (!fn || !once) return refuse('name is not only one top-level function and this call');
  const body = ((fn.body as Node).body ?? []) as Node[];
  const last = body[body.length - 1];
  const returned = last?.type === 'ReturnStatement' ? (last.argument as Node) : undefined;
  // An async or generator function returns a Promise or an iterator, not the object.
  const plain = fn.async !== true && fn.generator !== true;
  const declares = body.slice(0, -1).every((s) => DECLARATIONS.has(s.type));
  if (plain && declares) {
    if (isEmptyObjectCall(returned) && scope.globalObject) return { keys: [], unreadable: [] };
    if (returned?.type === 'ObjectExpression') {
      return methodKeys(returned.properties as Node[], spread);
    }
  }
  return refuse('body is not declarations and one returned object');
}

/**
 * One walk over `program` for both kinds of evidence. A table is an object literal
 * with at least MIN_TABLE_KEYS dotted keys, at least half of them `{run}` objects.
 * Selection ignores the properties it cannot read; modEvidenceFrom refuses them in
 * the table it picks. A named spread is resolved after the walk (spreadKeys), because
 * the function or variable it names can be declared after the table.
 */
export function collectModEvidence(program: Node): ModEvidence {
  const candidates: Array<ModTable & { spreads: NamedSpread[] }> = [];
  const functions = new Map<string, Node>();
  const variables = new Map<string, unknown>();
  const occurrences = new Map<string, number>();
  let globalObject = true;
  const exported = new Set<string>();
  const namedRowSites = new Set<string>();
  const computedSites: Array<{ site: Node | undefined; ancestors: Node[] }> = [];
  const eventArrays: ModEventArray[] = [];
  const names: string[] = [];
  const siteEnums: ModEvidence['siteEnums'] = [];
  const siteCalls: string[] = [];
  const siteCallsUnreadable: string[] = [];
  const elementLists: ModEvidence['elementLists'] = [];
  const namedDraws = new Set<Node>();
  walk(program, (node, ancestors) => {
    const parent = ancestors[ancestors.length - 1];
    if (node.type === 'Identifier' && parent?.type === 'ExportSpecifier') {
      exported.add(String(node.name));
    } else if (node.type === 'Identifier') {
      occurrences.set(String(node.name), (occurrences.get(String(node.name)) ?? 0) + 1);
      if (node.name === 'Object' && !READ_PARENTS.has(String(parent?.type))) globalObject = false;
    }
    if (node.type === 'VariableDeclarator' && ancestors[ancestors.length - 2] === program) {
      const target = node.id as Node;
      if (target.type === 'Identifier') variables.set(String(target.name), node.init);
    }
    const namedRowSite = namedRowSiteOf(node);
    if (namedRowSite !== undefined) namedRowSites.add(namedRowSite);
    const id = node.type === 'FunctionDeclaration' ? (node.id as Node | null) : null;
    if (id && parent === program) functions.set(String(id.name), node);
    const value = stringValue(node);
    if (value !== undefined && METHOD_KEY.test(value)) names.push(value);
    if (node.type === 'CallExpression') {
      const siteEnum = siteEnumOf(node);
      if (siteEnum) siteEnums.push(siteEnum);
      const callee = node.callee as Node;
      if (callee.type === 'Identifier' && drawsNamedSite(node, ancestors)) namedDraws.add(node);
      if (
        callee.type === 'MemberExpression' &&
        (callee.property as Node).name === 'useRenderInput'
      ) {
        const [site] = node.arguments as Node[];
        if (
          site?.type === 'Literal' &&
          typeof site.value === 'string' &&
          RENDER_SITE_NAME.test(site.value)
        ) {
          siteCalls.push(site.value);
        } else computedSites.push({ site, ancestors: [...ancestors] });
      }
      return;
    }
    if (node.type === 'ArrayExpression') {
      const array = eventArrayOf(node);
      if (array) eventArrays.push(array);
      return;
    }
    if (node.type !== 'ObjectExpression') return;
    const elementList = elementListsOf(node);
    if (elementList) elementLists.push(elementList);
    const keys: string[] = [];
    const unreadable: string[] = [];
    const spreads: NamedSpread[] = [];
    let runs = 0;
    for (const property of node.properties as Node[]) {
      const spread = property.type === 'SpreadElement' ? namedSpread(property.argument) : undefined;
      if (spread !== undefined) {
        spreads.push(spread);
        continue;
      }
      const key = literalKey(property);
      if (key === undefined || !METHOD_KEY.test(key)) {
        unreadable.push(describeProperty(property));
        continue;
      }
      keys.push(key);
      if (hasRunMember(property.value)) runs += 1;
    }
    if (keys.length >= MIN_TABLE_KEYS && runs * 2 >= keys.length) {
      candidates.push({ keys, unreadable, spreads });
    }
  });
  for (const { site, ancestors } of computedSites) {
    if (!drawsModSite(site, ancestors, namedRowSites)) {
      siteCallsUnreadable.push(`a ${String(site?.type ?? 'missing')} argument`);
    }
  }
  const scope: SpreadScope = { functions, variables, occurrences, exported, globalObject };
  const tables = candidates.map(({ keys, unreadable, spreads }): ModTable => {
    const read = spreads.map((spread) => spreadKeys(spread, scope));
    return {
      keys: [...keys, ...read.flatMap((r) => r.keys)],
      unreadable: [...unreadable, ...read.flatMap((r) => r.unreadable)],
    };
  });
  return {
    tables,
    eventArrays,
    names,
    siteEnums,
    siteCalls,
    siteCallsUnreadable,
    elementLists,
    ...collectBareCalls(program, namedDraws),
  };
}

/**
 * Each call of a top-level or imported function, by callee, with this chunk's module
 * links; see ModEvidence.bareSites. A name is resolved through its scopes, because a
 * chunk reuses short names inside its functions.
 */
function collectBareCalls(
  program: Node,
  namedDraws: ReadonlySet<Node>
): Pick<ModEvidence, 'bareSites' | 'bareOther' | 'importNames' | 'exports'> {
  const calls: Array<{ node: Node; scope: Scope }> = [];
  const importNames = new Map<string, Set<string>>();
  const exports = new Map<string, string>();
  const root = walkScopes(program, (node, scope) => {
    if (node.type === 'CallExpression' && (node.callee as Node).type === 'Identifier') {
      calls.push({ node, scope });
    } else if (node.type === 'ImportDeclaration') {
      const source = importOrExportName(node.source);
      for (const spec of node.specifiers as Node[]) {
        if (spec.type !== 'ImportSpecifier') continue;
        const names = importNames.get(source) ?? new Set<string>();
        names.add(importOrExportName(spec.imported));
        importNames.set(source, names);
      }
    } else if (node.type === 'ExportNamedDeclaration' && node.source == null) {
      // A re-export facade (`export{X}from"m"`) publishes another module's name.
      for (const spec of node.specifiers as Node[]) {
        exports.set(importOrExportName(spec.exported), importOrExportName(spec.local));
      }
    }
  });
  const bareSites = new Map<string, Set<string>>();
  const bareOther = new Map<string, string>();
  // Bindings are complete only once the walk ends, so the callees resolve here.
  for (const { node, scope } of calls) {
    const key = calleeKey(String((node.callee as Node).name), scope, root);
    if (key === undefined || namedDraws.has(node)) continue;
    const [first] = node.arguments as Node[];
    if (first?.type === 'Literal' && typeof first.value === 'string') {
      if (RENDER_SITE_NAME.test(first.value)) {
        const sites = bareSites.get(key) ?? new Set<string>();
        sites.add(first.value);
        bareSites.set(key, sites);
        continue;
      }
    }
    if (!bareOther.has(key)) {
      const what = first?.type === 'Literal' ? `"${String(first.value)}"` : first?.type;
      bareOther.set(key, `a ${what ?? 'missing'} argument`);
    }
  }
  return { bareSites, bareOther, importNames, exports };
}

/**
 * The elements one release lists, sorted: the union of the per-app element lists, the
 * apps a `ui.render` tree can draw in. The object is the whole list, so leaving it is
 * a removal: `div`, `span` and `b` leave at 2.1.267. It ships with the method table, so
 * it shares MOD_METHOD_FLOOR: below it the lane asserts nothing, and from it zero or
 * two objects throw. Per-app support is not published; it varies by version.
 */
export function modElementsFrom(evidence: readonly ModEvidence[], version: string): string[] {
  if (compareVersionsAsc(version, MOD_METHOD_FLOOR) < 0) return [];
  const lists = evidence.flatMap((chunk) => chunk.elementLists);
  if (lists.length > 1) {
    throw new Error(
      `mod lane: ${version} has ${lists.length} objects that look like the per-app element ` +
        'lists. The rule can no longer tell which one it is; read the bundle and tighten ' +
        'elementListsOf.'
    );
  }
  if (lists.length === 0) {
    throw new Error(
      `mod lane: ${version} has no per-app element lists, and every release since ` +
        `${MOD_METHOD_FLOOR} has them. Refusing to report zero elements, which would read ` +
        'as every element removed at once.'
    );
  }
  const [list] = lists as [ModEvidence['elementLists'][number]];
  if (list.unreadable.length > 0) {
    throw new Error(
      `mod lane: ${version}'s element lists hold ${list.unreadable.join(', ')}, which this ` +
        'lane cannot read as an element. Read the bundle and teach elementListsOf the new shape.'
    );
  }
  return [...new Set(list.elements)].sort();
}

/**
 * The render sites one release proves, sorted, and whether its render-site enum was
 * read (`listed`). Two constructs, because neither covers every era:
 *
 *   - From RENDER_SITE_ENUM_FLOOR, a zod enum the bundle describes as "A component a
 *     plugin may draw through `ui.render`". It is the whole list, so leaving it is
 *     removal evidence, and it must be present.
 *   - From MOD_METHOD_FLOOR, the first argument of each call of the hook that draws a
 *     site: `X.useRenderInput("<Site>", …)` member calls up to 2.1.335, and from 2.1.336
 *     calls of the hook by a bare name (renderHookOf). A call proves a site exists and
 *     dates it, but the calls are not the whole list: from 2.1.269 to 2.1.335 a few
 *     sites draw through a bare name that too few sites share to pick it as the hook.
 *     So absence from the calls proves nothing: distillModRenderSiteObservations takes
 *     removals only from releases where `listed` is true.
 *
 * Some sites (`CodeBlock`, `Welcome`) are known only from the calls, so a release with
 * no call at all throws: it would publish them as removed. Below MOD_METHOD_FLOOR the
 * lane asserts nothing.
 */
export function modRenderSitesFrom(
  evidence: readonly ModEvidence[],
  version: string
): { sites: string[]; listed: boolean } {
  if (compareVersionsAsc(version, MOD_METHOD_FLOOR) < 0) return { sites: [], listed: false };
  const enums = evidence.flatMap((chunk) => chunk.siteEnums);
  const hook = renderHookOf(evidence, version, new Set(enums.length === 1 ? enums[0]?.sites : []));
  const calls = [...evidence.flatMap((chunk) => chunk.siteCalls), ...(hook?.sites ?? [])];
  const unreadable = [
    ...evidence
      .flatMap((chunk) => chunk.siteCallsUnreadable)
      .map((n) => `useRenderInput with ${n}`),
    ...(hook?.other ?? []).map((n) => `the render hook called with ${n}`),
    ...enums.flatMap((e) => e.unreadable).map((n) => `the render-site enum holding ${n}`),
  ];
  if (enums.length > 1) {
    throw new Error(
      `mod lane: ${version} has ${enums.length} described render-site enums. The rule ` +
        'can no longer tell which one is the list; read the bundle and tighten siteEnumOf.'
    );
  }
  if (unreadable.length > 0) {
    throw new Error(
      `mod lane: ${version} has ${unreadable.join(', ')}, which this lane cannot read as a ` +
        'render site. Read the bundle and teach collectModEvidence the new shape.'
    );
  }
  const listed = enums.length === 1;
  if (!listed && compareVersionsAsc(version, RENDER_SITE_ENUM_FLOOR) >= 0) {
    throw new Error(
      `mod lane: ${version} has no described render-site enum, and every release since ` +
        `${RENDER_SITE_ENUM_FLOOR} has one. Refusing to report its sites from the ` +
        'useRenderInput calls alone, which would read as removals.'
    );
  }
  if (calls.length === 0) {
    throw new Error(
      `mod lane: ${version} has no render-site call, and every release since ` +
        `${MOD_METHOD_FLOOR} has one. The sites known only from calls would read as ` +
        'removed. Read the bundle and teach collectModEvidence how it draws a site.'
    );
  }
  return { sites: [...new Set([...calls, ...(enums[0]?.sites ?? [])])].sort(), listed };
}

/**
 * The fewest distinct enum members the render hook is called with. 2.1.336 calls it
 * with 22, and the next function (a helper that asks about a site) with 8. No release
 * before 2.1.336 has a function this large. The floor sits between, so either change
 * throws: a second function this large, or a hook too small to pick, which leaves the
 * release with no render-site call.
 */
const MIN_HOOK_SITES = 15;

/**
 * The render hook called by a bare name, its sites, and a note for each call that does
 * not pass a site name. From 2.1.336 every site draws this way:
 *
 *   chunk A: function Dy(r,n,l){…new Me({surface:"terminal",component:r,…})…}export{…,Dy,…}
 *   chunk B: import{Dy}from"/$bunfs/root/chunk-fs6f9nrk.js";…Dy("Welcome",hr,Rr)…
 *
 * The function's body changes from era to era and a helper returns the same object, so
 * the hook is picked by its use: each call resolves to the one chunk and top-level name
 * it binds (an import through the one chunk that exports every name imported from its
 * path, the fingerprint the skill lane uses), and the hook is the one function called
 * with at least MIN_HOOK_SITES distinct members of the release's enum (`listed`). A
 * name that is only site-shaped does not count: zod builds its classes with calls such
 * as `f("ZodAny",…)`, which pass far more names. Two such functions throw. Then every
 * site name the hook is called with counts, listed or not. Before 2.1.336 no function
 * qualifies, and without an enum (before 2.1.285) none can.
 */
function renderHookOf(
  evidence: readonly ModEvidence[],
  version: string,
  listed: ReadonlySet<string>
): { sites: string[]; other: string[] } | undefined {
  const namesBySource = new Map<string, Set<string>>();
  for (const chunk of evidence) {
    for (const [source, names] of chunk.importNames) {
      const all = namesBySource.get(source) ?? new Set<string>();
      for (const name of names) all.add(name);
      namesBySource.set(source, all);
    }
  }
  const ownerBySource = new Map<string, number>();
  for (const [source, names] of namesBySource) {
    const owners = evidence.flatMap((chunk, i) =>
      [...names].every((n) => chunk.exports.has(n)) ? [i] : []
    );
    if (owners.length === 1) ownerBySource.set(source, owners[0] as number);
  }
  /** One key per function, whichever chunk calls it. */
  const resolve = (chunk: number, key: string): string => {
    if (key.startsWith('L:')) return `${chunk}:${key.slice(2)}`;
    const [source, name] = key.slice(2).split('\0') as [string, string];
    const owner = ownerBySource.get(source);
    const local = owner === undefined ? undefined : evidence[owner]?.exports.get(name);
    return local === undefined ? key : `${owner}:${local}`;
  };
  const sites = new Map<string, Set<string>>();
  const other = new Map<string, string[]>();
  evidence.forEach((chunk, i) => {
    for (const [key, names] of chunk.bareSites) {
      const all = sites.get(resolve(i, key)) ?? new Set<string>();
      for (const name of names) all.add(name);
      sites.set(resolve(i, key), all);
    }
    for (const [key, what] of chunk.bareOther) {
      other.set(resolve(i, key), [...(other.get(resolve(i, key)) ?? []), what]);
    }
  });
  const hooks = [...sites].filter(
    ([, names]) => [...names].filter((name) => listed.has(name)).length >= MIN_HOOK_SITES
  );
  if (hooks.length > 1) {
    throw new Error(
      `mod lane: ${version} has ${hooks.length} functions called with ${MIN_HOOK_SITES} or ` +
        'more listed render sites. The rule can no longer tell which one draws a site; read ' +
        'the bundle and tighten renderHookOf.'
    );
  }
  const [hook] = hooks;
  return hook && { sites: [...hook[1]], other: [...new Set(other.get(hook[0]) ?? [])] };
}

/**
 * The events one release's event array lists, sorted. The array ships with the
 * method table, so it shares MOD_METHOD_FLOOR and its refusals.
 */
export function modEventsFrom(evidence: readonly ModEvidence[], version: string): string[] {
  // Below the floor the lane asserts nothing: the shape is weaker than the method
  // table's, and an older array that happened to match would date events before the
  // mods API existed.
  if (compareVersionsAsc(version, MOD_METHOD_FLOOR) < 0) return [];
  const arrays = evidence.flatMap((chunk) => chunk.eventArrays);
  if (arrays.length > 1) {
    throw new Error(
      `mod lane: ${version} has ${arrays.length} arrays that look like the mods event ` +
        'list. The rule can no longer tell which one is the list; read the bundle and ' +
        'tighten eventArrayOf.'
    );
  }
  if (arrays.length === 0) {
    throw new Error(
      `mod lane: ${version} has no mods event list, and every release since ` +
        `${MOD_METHOD_FLOOR} has one. Refusing to report zero events, which would read ` +
        'as every event removed at once.'
    );
  }
  const [array] = arrays as [ModEventArray];
  if (array.unreadable.length > 0) {
    throw new Error(
      `mod lane: ${version}'s mods event list holds ${array.unreadable.join(', ')}, which ` +
        'this lane cannot read as an event. Read the bundle and teach eventArrayOf the ' +
        'new shape.'
    );
  }
  return [...new Set(array.events)].sort();
}

/**
 * The `$.`-prefixed methods one release's table proves, and its mentions: method
 * names quoted elsewhere in the bundle whose namespace is a table namespace but
 * which are not table keys. Both sorted.
 *
 * A mention is not evidence a method exists. It is what keeps one that LEFT the
 * table from reading as removed: `ui.resolve` moved out of the table at 2.1.267 and
 * is still a method, still quoted in every later bundle. The cost runs the other
 * way: a method dropped while a same-named event stays keeps being mentioned, so it
 * reads as live. That is the conservative error, a missed removal rather than a
 * false one; the measured renames (`fs.readFile` -> `fs.read`) vanish entirely.
 */
export function modEvidenceFrom(
  evidence: readonly ModEvidence[],
  version: string
): { methods: string[]; mentions: string[] } {
  const tables = evidence.flatMap((chunk) => chunk.tables);
  if (tables.length > 1) {
    throw new Error(
      `mod lane: ${version} has ${tables.length} tables that look like the mods API ` +
        'dispatch table. The rule can no longer tell which one is the API; read the ' +
        'bundle and tighten collectModEvidence.'
    );
  }
  if (tables.length === 0) {
    if (compareVersionsAsc(version, MOD_METHOD_FLOOR) < 0) return { methods: [], mentions: [] };
    throw new Error(
      `mod lane: ${version} has no mods API dispatch table, and every release since ` +
        `${MOD_METHOD_FLOOR} has one. Refusing to report zero methods, which would read ` +
        'as every method removed at once.'
    );
  }
  const [table] = tables as [ModTable];
  // Absence from the table is half of the removal evidence, so a method this rule
  // cannot read must stop the run rather than publish as removed.
  if (table.unreadable.length > 0) {
    throw new Error(
      `mod lane: ${version}'s mods API dispatch table holds ${table.unreadable.join(', ')}, ` +
        'which this lane cannot read as a method. Read the bundle and teach ' +
        'collectModEvidence the new shape.'
    );
  }
  const keys = new Set(table.keys);
  const namespaces = new Set(table.keys.map((key) => key.slice(0, key.indexOf('.'))));
  const mentions = new Set(
    evidence
      .flatMap((chunk) => chunk.names)
      .filter((name) => !keys.has(name) && namespaces.has(name.slice(0, name.indexOf('.'))))
  );
  const prefixed = (set: Set<string>) => [...set].map((key) => `$.${key}`).sort();
  return { methods: prefixed(keys), mentions: prefixed(mentions) };
}

/**
 * Parses and extracts in one call, for tests and archive sweeps. The cache writers
 * do not use this: they collect evidence through `extractControlMessages`'s
 * `onProgram`, so each chunk is parsed once.
 */
export function extractModEvidence(
  source: string | readonly string[],
  version: string
): { methods: string[]; mentions: string[] } {
  const evidence = (typeof source === 'string' ? [source] : source).map((src) =>
    collectModEvidence(parse(src))
  );
  return modEvidenceFrom(evidence, version);
}

/** The methods alone; see extractModEvidence. */
export const extractModMethods = (source: string | readonly string[], version: string): string[] =>
  extractModEvidence(source, version).methods;

/** The events alone, parsing each chunk; see extractModEvidence. */
export const extractModEvents = (source: string | readonly string[], version: string): string[] =>
  modEventsFrom(
    (typeof source === 'string' ? [source] : source).map((src) => collectModEvidence(parse(src))),
    version
  );

/** The render sites alone, parsing each chunk; see modRenderSitesFrom. */
export const extractModRenderSites = (
  source: string | readonly string[],
  version: string
): { sites: string[]; listed: boolean } =>
  modRenderSitesFrom(
    (typeof source === 'string' ? [source] : source).map((src) => collectModEvidence(parse(src))),
    version
  );

/** The elements alone, parsing each chunk; see modElementsFrom. */
export const extractModElements = (source: string | readonly string[], version: string): string[] =>
  modElementsFrom(
    (typeof source === 'string' ? [source] : source).map((src) => collectModEvidence(parse(src))),
    version
  );

/** Runs every AST lane over one parse of each chunk. */
export function extractControlAndModMethods(
  source: string | readonly string[],
  version: string
): {
  controlMessages: ReturnType<typeof extractControlMessages>;
  modMethods: string[];
  modMentions: string[];
  modEvents: string[];
  modRenderSites: string[];
  modRenderSitesListed: boolean;
  modElements: string[];
  /** Env var names Claude Code sets for a child process; see child-env.ts. */
  childEnvVars: string[];
  /** Env var names Claude Code reads through a variable or a helper; see env-reads.ts. */
  envReadVars: string[];
  /** Skills registered under a variable name; see skill-lane.ts. */
  variableSkills: VariableSkill[];
  /** The hook events the settings schema accepts; see hook-lane.ts. */
  hookEvents: string[];
  /** The models the release names, by first-party id; see model-lane.ts. */
  models: ModelObservation[];
  /** The beta headers the release registers, with their names; see beta-lane.ts. */
  betaHeaders: BetaObservation[];
} {
  const evidence: ModEvidence[] = [];
  const hooks: HookEvidence[] = [];
  const models: ModelEvidence[] = [];
  const betas: BetaEvidence[] = [];
  const childEnv = new Set<string>();
  const envReads: EnvReadEvidence[] = [];
  const skills: SkillEvidence[] = [];
  const controlMessages = extractControlMessages(source, version, (program) => {
    evidence.push(collectModEvidence(program));
    for (const name of collectChildEnvNames(program)) childEnv.add(name);
    envReads.push(collectEnvReadNames(program));
    skills.push(collectSkillEvidence(program));
    hooks.push(collectHookEvidence(program));
    models.push(collectModelEvidence(program));
    betas.push(collectBetaEvidence(program));
  });
  const { methods, mentions } = modEvidenceFrom(evidence, version);
  const { sites, listed } = modRenderSitesFrom(evidence, version);
  return {
    controlMessages,
    modMethods: methods,
    modMentions: mentions,
    modEvents: modEventsFrom(evidence, version),
    modRenderSites: sites,
    modRenderSitesListed: listed,
    modElements: modElementsFrom(evidence, version),
    childEnvVars: [...childEnv].sort(),
    envReadVars: [...resolveEnvReads(envReads)].sort(),
    variableSkills: resolveVariableSkills(skills),
    hookEvents: hookEventsFrom(hooks, version),
    models: modelsFrom(models, version),
    betaHeaders: betasFrom(betas, version),
  };
}
