// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { extractControlMessages } from './control-lane.js';
import {
  MOD_METHOD_FLOOR,
  RENDER_SITE_ENUM_FLOOR,
  extractControlAndModMethods,
  extractModElements,
  extractModEvents,
  extractModRenderSites,
  extractModEvidence,
  extractModMethods,
} from './mod-lane.js';

/**
 * The dispatch table as the real bundle writes it: each key is a method name, and
 * most values are `{check, run}` objects. Later releases point many entries at a
 * handler built elsewhere, so the fixture mixes in an identifier and a call too.
 * Identifiers are meaningless on purpose — the bundle renames them every release.
 */
const ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['ui.toast', '{check:(n)=>n,run:q("ui.toast",X)}'],
  ['ui.status', '{check:(n)=>n,run:(n)=>n}'],
  ['fs.read2', '{run:(n)=>n}'],
  ['ui.notice', 'J'],
  ['http.fetch', 'W("http.fetch")'],
  ['fs.write', '{check:(n)=>n,run:(n)=>n}'],
  ['store.get', '{run:(n)=>n}'],
  ['store.set', '{run:(n)=>n}'],
  ['clock.now', '{run:(n)=>n}'],
  ['env.get', '{check:(n)=>n,run:(n)=>n}'],
  ['tool.list', '{run:(n)=>n}'],
  ['command.run', 'K'],
];
const objectOf = (entries: ReadonlyArray<readonly [string, string]>) =>
  `{${entries.map(([key, value]) => `"${key}":${value}`).join(',')}}`;
const TABLE = `var T=${objectOf(ENTRIES)};`;
const METHODS = ENTRIES.map(([key]) => `$.${key}`).sort();

/**
 * The event list as 2.1.301 writes it: the settings hook events spread in as
 * `classic.<Name>`, the event-only names as literals, and the method list spread at
 * the end. Every literal must publish; neither spread may.
 */
const EVENT_NAMES = [
  'tool.call',
  'tool.check',
  'ui.render',
  'ui.resolve',
  'agent.spawn',
  'prompt.submit',
  'session.start',
  'turn.start',
  'turn.complete',
  'engine.create',
];
const EVENTS_OF = (literals: readonly string[], head = '...H,', tail = ',...M') =>
  `var H=["PreToolUse"].map((e)=>\`classic.\${e}\`),M=["ui.toast","fs.read2"];` +
  `var Z=[${head}${literals.map((name) => `"${name}"`).join(',')}${tail}];`;
const EVENTS = EVENTS_OF(EVENT_NAMES);
const EVENTS_SORTED = [...EVENT_NAMES].sort();

/** Render sites as 2.1.242 draws them: one `useRenderInput("<Site>", …)` call each. */
const SITE_CALLS = (sites: readonly string[]) =>
  sites.map((site, i) => `var u${i}=Y.useRenderInput("${site}",()=>({}),[]);`).join('');
/** The per-app element lists, as 2.1.301 writes them. */
const ELEMENT_LISTS = (
  lists: Record<string, readonly string[]> = {
    terminal: ['Box', 'Text', 'Button'],
    desktop: ['Box', 'Svg'],
  }
) =>
  `var A5={${Object.entries(lists)
    .map(([app, names]) => `${app}:[${names.map((n) => `"${n}"`).join(',')}]`)
    .join(',')}};`;

/** The described enum, as releases from 2.1.285 write it. */
const SITE_ENUM = (sites: readonly string[]) =>
  `var S=B([${sites.map((s) => `"${s}"`).join(',')}]).describe("@internal A component a plugin may draw through \`ui.render\`: one name per render site");`;

/**
 * A miniature control protocol that passes every control-lane floor (a routed
 * union, both directional sub-unions, a dispatcher), copied from the scrape-binary
 * fixture. It lets a test at MOD_METHOD_FLOOR reach the mod lane at all.
 */
/** A hook event list, which the shared parse reads at every version from 1.0.23. */
const HOOKS = 'var HK=["PreToolUse","PostToolUse"];';

/** A beta registry of twelve headers, the fewest the shared parse accepts from 2.1.124. */
const BETAS = `function BF(a,b){return Object.freeze({name:a,header:b})}var BR=[${Array.from(
  { length: 12 },
  (_, i) => `BF("beta_${i}","beta-${i}-2026-01-01")`
).join(',')}];`;

/** A model registry of ten entries, the fewest the shared parse accepts from 2.1.195. */
const MODELS = `var MR=[${Array.from(
  { length: 10 },
  (_, i) =>
    `{id:"claude-test-${i}",display_name:"Test ${i}",provider_ids:{first_party:"claude-test-${i}"}}`
).join(',')}];`;

const CONTROL = [
  `var Ee=(f)=>f,Se=(o)=>o,xt=(s)=>s,fs=(a)=>a;`,
  `var A1=Ee(()=>Se({subtype:xt("initialize")}).describe("Initializes the session."));`,
  `var A2=Ee(()=>Se({subtype:xt("set_model")}).describe("Sets the active model."));`,
  `var B1=Ee(()=>Se({subtype:xt("hook_callback")}).describe("Delivers a hook callback."));`,
  `var B2=Ee(()=>Se({subtype:xt("can_use_tool")}).describe("Asks whether a tool may run."));`,
  `var HOST=Ee(()=>fs([A1(),A2()]).describe("Control requests a client sends to drive the loop."));`,
  `var CLI=Ee(()=>fs([B1(),B2()]).describe("Control requests the agent loop originates and needs a reply to."));`,
  `var ALL=Ee(()=>fs([A1(),A2(),B1(),B2()]));`,
  `function handle(e){` +
    `if(e.request.subtype==="initialize")return 1;` +
    `else if(e.request.subtype==="set_model")return 2;` +
    `else if(e.request.subtype==="hook_callback")return 3;` +
    `else if(e.request.subtype==="can_use_tool")return 4;` +
    `return 0}`,
].join('');

describe('extractModMethods', () => {
  it('reads every key of the dispatch table as a $.-prefixed method, sorted', () => {
    expect(extractModMethods(TABLE, '2.1.300')).toEqual(METHODS);
    expect(METHODS).toContain('$.fs.read2');
    expect(METHODS).toContain('$.ui.notice');
  });

  it('finds the table in whichever chunk holds it', () => {
    expect(extractModMethods(['var a=1;', TABLE], '2.1.300')).toEqual(METHODS);
  });

  it('ignores a dotted-key object whose values are mostly not run handlers', () => {
    // The event tables share the key shape but hold bare handlers, never `{run}`.
    const events = `var E=${objectOf(ENTRIES.map(([key], i) => [key, i < 3 ? '{run:1}' : '(e)=>e'] as const))};`;
    expect(extractModMethods([events, TABLE], '2.1.300')).toEqual(METHODS);
  });

  it('ignores a small run-shaped object, such as a single handler registration', () => {
    // 2.1.300 registers core handlers as `{"prompt.compose":{name:"core",run:…}}`,
    // which has the table's shape at one key.
    const registration = 'var R={core:{"prompt.compose":{name:"core",run:(s)=>s}}};';
    expect(extractModMethods([registration, TABLE], '2.1.300')).toEqual(METHODS);
  });

  it('refuses a computed key or a template-literal key inside the table', () => {
    // A method the rule cannot read must stop the run: skipped silently, it would
    // publish as a removal, because absence from the table is removal evidence.
    for (const extra of ['["ui.computed"]:{run:1}', '[`ui.tpl`]:{run:1}', '"ui.a.b":{run:1}']) {
      const odd = TABLE.replace('};', `,${extra}};`);
      expect(() => extractModMethods(odd, '2.1.300')).toThrow(/^mod lane: .*cannot read/);
    }
  });

  it('refuses a spread inside the table', () => {
    const spread = TABLE.replace('};', ',...core};');
    expect(() => extractModMethods(spread, '2.1.300')).toThrow(/^mod lane: .*cannot read/);
  });

  it('reads a spread of a top-level function that returns an object, as 2.1.326 writes it', () => {
    // 2.1.326: `...R_o()` inside the table, and `function R_o(){return{}}` after it.
    const empty = TABLE.replace('};', ',...R()};') + 'function R(){return{}}';
    expect(extractModMethods(empty, '2.1.326')).toEqual(METHODS);
    const extra = TABLE.replace('};', ',...R()};') + 'function R(){return{"ui.extra":{run:1}}}';
    expect(extractModMethods(extra, '2.1.326')).toEqual([...METHODS, '$.ui.extra'].sort());
  });

  it('reads a call spread with arguments, declarations and an export, as 2.1.333 writes it', () => {
    // 2.1.333: `...J5i(e)`, whose function declares helpers and then returns the methods.
    const table = TABLE.replace('};', ',...R(e)};');
    const fn = 'function R(e){let n=1,r=(g)=>{return{run:g}};return{"ui.extra":r(n)}}';
    expect(extractModMethods(table + fn, '2.1.333')).toEqual([...METHODS, '$.ui.extra'].sort());
    expect(extractModMethods(`${table}${fn}export{R};`, '2.1.333')).toContain('$.ui.extra');
    expect(extractModMethods(`${table}${fn}export{R as q};`, '2.1.333')).toContain('$.ui.extra');
    expect(extractModMethods(`${table}function R(e){return{}}`, '2.1.333')).toEqual(METHODS);
  });

  it('reads a call spread whose function declares a helper function, as 2.1.336 writes it', () => {
    // 2.1.336: `...Lbo(e)`, whose `function s(h,y){…}` wraps each method before the return.
    const table = TABLE.replace('};', ',...R(e)};');
    const fn =
      'function R(e){let o;function s(h,y){function E(){return(o??=e)[h]}return{...y,run:E}}' +
      'let g={a:1};return{"ui.extra":s("ui.extra",g)}}';
    expect(extractModMethods(table + fn, '2.1.336')).toEqual([...METHODS, '$.ui.extra'].sort());
  });

  it('reads a function that returns `Object()` as an empty object, as 2.1.333 writes it', () => {
    const table = TABLE.replace('};', ',...R()};') + 'function R(){return Object()}';
    const uses = 'var k=Object.keys({}),o=f(Object),i=k instanceof Object;';
    expect(extractModMethods(table + uses, '2.1.333')).toEqual(METHODS);
    for (const bound of [
      'var Object=f;',
      'function Object(){}',
      'function g(Object){}',
      'class Object{}',
      'Object=f;',
      'var{Object}=x;',
      'import{Object}from"./x.js";',
    ]) {
      expect(() => extractModMethods(table + bound, '2.1.333'), bound).toThrow(/cannot read/);
    }
    const args = TABLE.replace('};', ',...R()};') + 'function R(){return Object({"ui.x":1})}';
    expect(() => extractModMethods(args, '2.1.333')).toThrow(/cannot read/);
  });

  it('reads a spread of a top-level variable that holds an object, as 2.1.333 writes it', () => {
    const table = TABLE.replace('};', ',...V};');
    const read = (rest: string) => extractModMethods(table + rest, '2.1.333');
    expect(read('var V={"ui.extra":{run:1}};')).toEqual([...METHODS, '$.ui.extra'].sort());
    expect(read('var q=1,V={"ui.extra":{run:1}};')).toContain('$.ui.extra');
    const NAME = /a spread of V, whose name is not only one top-level variable and this spread/;
    for (const [rest, reason] of [
      ['', NAME], // declared in another chunk
      ['import{V}from"./x.js";', NAME],
      ['function f(){var V={"ui.extra":{run:1}}}', NAME], // not top-level
      ['var V={};V["ui.extra"]={run:1};', NAME], // a later write
      ['var V={};Object.assign(V,x);', NAME], // a later mutation
      ['var V={};V={"ui.extra":{run:1}};', NAME], // a reassignment
      ['var V={};function f(V){}', NAME], // shadowed
      ['var V={};export{V};', NAME], // another chunk can write to its properties
      ['var V={};var V={};', NAME], // declared twice
      ['var{V}=x;', NAME], // destructured
      ['var V;', /a spread of V, whose value is not an object literal/],
      ['var V=f();', /a spread of V, whose value is not an object literal/],
      ['var V={...S};', /a spread in a spread of V/],
      ['var V={other:1};', /a Identifier key in a spread of V/],
    ] as const) {
      expect(() => read(rest), rest).toThrow(reason);
    }
  });

  it('refuses a call spread it cannot resolve to one returned object', () => {
    const spread = TABLE.replace('};', ',...R()};');
    const NAME = /a spread of R\(\), whose name is not only one top-level function and this call/;
    const BODY = /a spread of R\(\), whose body is not declarations and one returned object/;
    const fn = 'function R(){return{}}';
    for (const [rest, reason] of [
      ['', NAME], // declared in another chunk, or not at all
      ['function f(){function R(){return{}}}', NAME], // not top-level
      [`${fn}function f(){function R(){return{}}}`, NAME], // declared twice
      [`${fn}function f(){var R=1}`, NAME], // a var of the same name
      [`${fn}var g=(R)=>R;`, NAME], // an arrow parameter
      [`${fn}var g=function(R){};`, NAME], // a function parameter
      [`${fn}function f({R}){}`, NAME], // a destructured parameter
      [`${fn}var g=(R=1)=>1;`, NAME], // a default parameter
      [`${fn}var g=(...R)=>1;`, NAME], // a rest parameter
      [`${fn}var{a:R}=x;`, NAME], // a destructured var
      [`${fn}class R{}`, NAME], // a class
      [`${fn}try{}catch(R){}`, NAME], // a catch parameter
      [`${fn}R=()=>({"ui.x":{run:1}});`, NAME], // a reassignment
      ['function R(){if(a)return{};return{}}', BODY], // a second return
      ['function R(){a();return{}}', BODY], // a statement that is not a declaration
      ['function R(){return{};let a=1}', BODY], // the return is not last
      ['function R(){}', BODY], // no return
      ['function R(){return a}', BODY], // not an object literal
      ['async function R(){return{"ui.x":{run:1}}}', BODY], // returns a Promise
      ['function* R(){return{"ui.x":{run:1}}}', BODY], // returns an iterator
      ['function R(){return{...S}}', /a spread in a spread of R\(\)/], // a nested spread
      ['function R(){return{other:1}}', /a Identifier key in a spread of R\(\)/], // not a method key
    ] as const) {
      expect(() => extractModMethods(spread + rest, '2.1.326'), rest).toThrow(reason);
    }
    for (const callee of ['a.R()', '{}', 'R``', 'new R()', '(0,R)()']) {
      const other = TABLE.replace('};', `,...${callee}};`) + fn;
      expect(() => extractModMethods(other, '2.1.333'), callee).toThrow(/cannot read/);
    }
  });

  it('refuses two tables, because the rule can no longer tell which is the API', () => {
    expect(() => extractModMethods([TABLE, TABLE.replace('var T', 'var U')], '2.1.300')).toThrow(
      /^mod lane: .*2 tables/
    );
  });

  it('refuses a release at or after the floor with no table', () => {
    expect(() => extractModMethods('var a=1;', MOD_METHOD_FLOOR)).toThrow(/^mod lane: /);
  });

  it('reports nothing for a release before the floor with no table', () => {
    expect(extractModMethods('var a=1;', '2.1.241')).toEqual([]);
  });
});

describe('extractModEvidence', () => {
  it('reports a method name that is quoted outside the table as a mention', () => {
    // `ui.resolve` left the table at 2.1.267 and is still quoted in every later
    // bundle: it moved, it was not removed. A mention is what keeps it live.
    const source = [TABLE, 'x("ui.resolve");', 'y(`ui.gone`);', 'z("other.thing");'];
    expect(extractModEvidence(source, '2.1.300')).toEqual({
      methods: METHODS,
      mentions: ['$.ui.gone', '$.ui.resolve'],
    });
  });

  it('skips a tagged template whose raw text has no cooked value', () => {
    // `String.raw` accepts an invalid escape, and its cooked value is then undefined.
    expect(extractModEvidence([TABLE, 'String.raw`\\unicode`;'], '2.1.300').mentions).toEqual([]);
  });

  it('does not count a table key as a mention of itself', () => {
    expect(extractModEvidence([TABLE, 'x("ui.toast");'], '2.1.300').mentions).toEqual([]);
  });

  it('reports no mentions before the floor, where there is no table to scope them', () => {
    expect(extractModEvidence('x("ui.resolve");', '2.1.241')).toEqual({
      methods: [],
      mentions: [],
    });
  });
});

describe('extractControlAndModMethods', () => {
  it('returns both lanes from one call', () => {
    const { controlMessages, modMethods } = extractControlAndModMethods(
      ['var a=1;', TABLE],
      '0.2.0'
    );
    expect(controlMessages).toEqual([]);
    expect(modMethods).toEqual(METHODS);
  });

  it('collects child env names from every chunk of the shared parse, sorted', () => {
    const { childEnvVars } = extractControlAndModMethods(
      ['x({env:{CLAUDE_ZETA:1}})', TABLE, 'y({env:{CLAUDE_ALPHA:1,CLAUDE_ZETA:2}})'],
      '0.2.0'
    );
    expect(childEnvVars).toEqual(['CLAUDE_ALPHA', 'CLAUDE_ZETA']);
  });

  it('resolves variable-named skills across the chunks of the shared parse', () => {
    const { variableSkills } = extractControlAndModMethods(
      [
        'var Moi="setup-claude";export{Moi};',
        TABLE,
        'import{Moi}from"/c.js";x({name:Moi,whenToUse:"w"})',
      ],
      '0.2.0'
    );
    expect(variableSkills).toEqual([{ symbol: '/setup-claude', alias: false }]);
  });

  it('applies the mod lane floor to the shared parse', () => {
    // CONTROL passes every control-lane floor at 2.1.242, so only the mod lane can
    // refuse here — a bare `var a=1;` would be refused by the control lane first.
    expect(() => extractControlAndModMethods(CONTROL, '0.2.0')).not.toThrow();
    expect(() => extractControlAndModMethods([CONTROL], MOD_METHOD_FLOOR)).toThrow(/^mod lane: /);
    expect(() =>
      extractControlAndModMethods(
        [CONTROL, TABLE, SITE_CALLS(['Spinner']), ELEMENT_LISTS()],
        MOD_METHOD_FLOOR
      )
    ).toThrow(/^mod lane: .*no mods event list/);
    const both = extractControlAndModMethods(
      [CONTROL, TABLE, EVENTS, SITE_CALLS(['Spinner']), ELEMENT_LISTS(), HOOKS, MODELS, BETAS],
      MOD_METHOD_FLOOR
    );
    expect(both.controlMessages).not.toEqual([]);
    expect(both.modMethods).toEqual(METHODS);
    expect(both.modEvents).toEqual(EVENTS_SORTED);
    expect(both).toMatchObject({ modRenderSites: ['Spinner'], modRenderSitesListed: false });
    expect(both.modElements).toEqual(['Box', 'Button', 'Svg', 'Text']);
    expect(both.hookEvents).toEqual(['PostToolUse', 'PreToolUse']);
    expect(both.models).toHaveLength(10);
    expect(both.betaHeaders).toHaveLength(12);
  });
});

describe('extractModRenderSites', () => {
  it('reads every site a "but" clause names before one "which", as 2.1.331 writes them', () => {
    const read = (clause: string) =>
      extractModRenderSites(
        SITE_CALLS(['AbovePrompt']) +
          'var S=B(["AbovePrompt","BesidePrompt"]).describe("A component a plugin may draw through ' +
          `\`ui.render\`: one name per render site (src/render.ts), but ${clause}");`,
        '2.1.333'
      ).sites;
    expect(
      read(
        '`AbovePromptList` and `BesidePromptList`, which the engine asks itself while it draws ' +
          "`AbovePrompt` and `BesidePrompt`, `Backdrop`, which a surface asks for as `Theme`'s " +
          '`backdrop`, `CommandRow`, which a ui_render alone names, and `Ask`, `StatusLine`, ' +
          '`Placeholder`, `Underlay` and `UnderlayList`, which the terminal alone draws.'
      )
    ).toEqual([
      'AbovePrompt',
      'AbovePromptList',
      'Ask',
      'Backdrop',
      'BesidePrompt',
      'BesidePromptList',
      'CommandRow',
      'Placeholder',
      'StatusLine',
      'Underlay',
      'UnderlayList',
    ]);
    // A list this rule cannot read whole would lose the names before the last.
    for (const clause of [
      '`Ask` (terminal), `Underlay`, which the terminal draws.',
      '`Pane`, which it opens, and `Ask` (terminal), `Underlay`, which the terminal draws.',
      'also `Ask` plus `Underlay`, which the terminal draws.',
      '`Ask` (terminal), `Underlay`, which the terminal draws, and the `Pane`, which it opens.',
    ]) {
      expect(() => read(clause), clause).toThrow(/cannot read as a render site/);
    }
  });

  it('skips the one call that draws a site a mod names itself, as 2.1.333 writes it', () => {
    const one = SITE_CALLS(['Pane']) + SITE_ENUM(['Pane', 'Spinner']);
    const exported = 'var K={};yo(K,{NamedRowSite:()=>yg,default:()=>K});';
    const draws = (site: string, name = 'yg') =>
      `function ${name}(d){let{site:m}=d;return Y.useRenderInput(${site},j,z)}`;
    const read = (rest: string) => extractModRenderSites(one + rest, '2.1.333');
    expect(read(exported + draws('m.component'))).toEqual({
      sites: ['Pane', 'Spinner'],
      listed: true,
    });
    for (const rest of [
      draws('m.component'), // not exported as NamedRowSite
      exported + draws('m.component', 'other'), // another function
      exported + draws('m[component]'), // a computed member
      exported + draws('m.name'),
      exported + draws('m'),
      exported + draws('f().component'),
      exported.replace('()=>yg', 'yg') + draws('m.component'), // not a getter
      exported.replace('()=>yg', '()=>f()') + draws('m.component'),
      exported.replace('NamedRowSite', 'PlacedSite') + draws('m.component'),
      exported + 'function yg(){}Y.useRenderInput(m.component,j,z);', // outside it
    ]) {
      expect(() => read(rest), rest).toThrow(/cannot read as a render site/);
    }
  });

  /** Fifteen sites the enum lists, the fewest the hook must be called with, as 2.1.336 calls them. */
  const LISTED = [
    'Spinner',
    'ToolUse',
    'ToolResult',
    'Pane',
    'Ask',
    'StatusLine',
    'AgentRow',
    'UserMessage',
    'PromptHint',
    'ToolGroup',
    'AbovePrompt',
    'BesidePrompt',
    'SessionMode',
    'InfoNotice',
    'TurnDuration',
  ];
  const HOOK_CALLS = (sites: readonly string[], name = 'Dy') =>
    sites.map((site, i) => `var c${i}=${name}("${site}",a,b);`).join('');

  it('reads every site of the one function called with fifteen listed sites, as 2.1.336 does', () => {
    // 2.1.336: no `useRenderInput` member call is left. One chunk defines the hook and
    // exports it, and the others import it by name and call it with each site.
    const hook = 'function Dy(r,n,l){return{surface:"terminal",component:r}}export{Dy};';
    const user = (sites: readonly string[], alias = 'Dy') =>
      `import{Dy as ${alias}}from"/$bunfs/root/chunk-h.js";${HOOK_CALLS(sites, alias)}`;
    const read = (chunks: string[]) =>
      extractModRenderSites([SITE_ENUM(LISTED), ...chunks], '2.1.336');
    // `Welcome` and `CodeBlock` are not in the enum, and the hook still proves them.
    const all = [...LISTED, 'Welcome', 'CodeBlock'];
    // Split over the defining chunk and two importing chunks, one under another name.
    const split = [
      hook + HOOK_CALLS(all.slice(0, 4)),
      user(all.slice(4, 8)),
      user(all.slice(8), 'q'),
    ];
    expect(read(split)).toEqual({ sites: [...all].sort(), listed: true });
    // Fourteen listed sites are too few to pick the hook, whatever else it is called with.
    expect(() => read([hook + HOOK_CALLS(all.slice(1))])).toThrow(/no render-site call/);
    // Site-shaped names the enum does not list do not count: zod's `f("ZodAny",…)`.
    const zod = Array.from({ length: 26 }, (_, i) => `Zod${String.fromCharCode(65 + i)}`);
    expect(() => read([hook + HOOK_CALLS(zod)])).toThrow(/no render-site call/);
    // An import whose path no one chunk exports is not followed to the hook, so its
    // calls are not added to the hook's own.
    const unresolved = user(all.slice(8)).replace('Dy as', 'Other as');
    expect(() => read([hook + HOOK_CALLS(all.slice(0, 8)), unresolved])).toThrow(
      /no render-site call/
    );
    // A name declared inside a function is not the top-level hook.
    expect(() => read([`${hook}function f(Dy){${HOOK_CALLS(all)}}`])).toThrow(
      /no render-site call/
    );
    // Two functions that each take fifteen listed sites: the rule cannot tell which draws.
    const twice = `${hook}function Ex(r){}${HOOK_CALLS(all)}${HOOK_CALLS(all, 'Ex')}`;
    expect(() => read([twice])).toThrow(/2 functions/);
  });

  it('refuses any other first argument to the hook but the mod-named site', () => {
    const base = SITE_ENUM(LISTED) + 'function Dy(r){}' + HOOK_CALLS([...LISTED, 'Welcome']);
    const read = (rest: string) => extractModRenderSites(base + rest, '2.1.336');
    // 2.1.336 draws a mod's own named row through the hook, as 2.1.333 did (NamedRowSite).
    const named = (arg: string, pattern = '{row:a,site:m,named:c,draw:p}') =>
      `function wg(d){let w=E(23),${pattern}=d;return Dy(${arg},W,z)}`;
    expect(read(named('m.component')).sites).toContain('Welcome');
    for (const rest of [
      'Dy(site,a);',
      'Dy();',
      'Dy("lower",a);',
      named('m.name'),
      named('m[component]'),
      named('x.component'),
      named('m.component', '{row:a,site:m,draw:p}'), // no `named`
      named('m.component', '{row:a,place:m,named:c}'),
      'function g(){Dy(m.component,W,z)}',
    ]) {
      expect(() => read(rest), rest).toThrow(/cannot read as a render site/);
    }
  });

  it('reads each useRenderInput site before the enum ships, unlisted', () => {
    expect(extractModRenderSites(SITE_CALLS(['ToolUse', 'Spinner']), '2.1.250')).toEqual({
      sites: ['Spinner', 'ToolUse'],
      listed: false,
    });
  });

  it('unions the enum with the calls, and marks the release listed', () => {
    // `Pane` is in the enum only, as from 2.1.269 on; `Spinner` in both.
    const source = [SITE_ENUM(['Spinner', 'Pane']), SITE_CALLS(['Spinner'])];
    expect(extractModRenderSites(source, '2.1.301')).toEqual({
      sites: ['Pane', 'Spinner'],
      listed: true,
    });
  });

  it('counts the sites the enum text names as exceptions as listed members', () => {
    // From 2.1.323 the enum leaves two sites out of its array and names them in its
    // own text. `AbovePrompt` and `Theme` are also in backticks there, but neither is
    // an exception: `AbovePrompt` is in the array, and `Theme` is not a site.
    const text =
      'one name per render site of the hooks engine (src/plugins/functionHooks/types/render/' +
      'render-component.ts), but `AbovePromptList`, which the engine asks itself while it ' +
      "draws `AbovePrompt`, and `Backdrop`, which a surface asks for as `Theme`'s `backdrop`.";
    const source = SITE_ENUM(['AbovePrompt', 'Pane']).replace('one name per render site', text);
    expect(extractModRenderSites(SITE_CALLS(['Pane']) + source, '2.1.323')).toEqual({
      sites: ['AbovePrompt', 'AbovePromptList', 'Backdrop', 'Pane'],
      listed: true,
    });
  });

  it('refuses an exception clause that names no site it can read', () => {
    // An exception it cannot read would publish as a removal of that site.
    const source = SITE_ENUM(['Pane']).replace(
      'one name per render site',
      'one name per render site, but the prompt band, which the engine asks itself'
    );
    expect(() => extractModRenderSites(source, '2.1.323')).toThrow(/cannot read/);
  });

  it('refuses a release at or after the enum floor without the enum', () => {
    expect(() => extractModRenderSites(SITE_CALLS(['Spinner']), RENDER_SITE_ENUM_FLOOR)).toThrow(
      /^mod lane: .*no described render-site enum/
    );
  });

  it('refuses a release past the method floor with no render-site call', () => {
    // 2.1.336 dropped every `useRenderInput` call, and the enum alone still passed.
    expect(() => extractModRenderSites('var a=1;', MOD_METHOD_FLOOR)).toThrow(
      /^mod lane: .*no render-site call/
    );
    expect(() => extractModRenderSites(SITE_ENUM(['Pane']), '2.1.336')).toThrow(
      /^mod lane: .*no render-site call/
    );
  });

  it('refuses two enums, an enum element it cannot read, and a call it cannot read', () => {
    const one = SITE_ENUM(['Spinner']);
    expect(() => extractModRenderSites([one, one], '2.1.301')).toThrow(/2 described/);
    expect(() =>
      extractModRenderSites(one.replace('"Spinner"', '"Spinner",...X'), '2.1.301')
    ).toThrow(/cannot read/);
    expect(() =>
      extractModRenderSites([one, 'Y.useRenderInput(site,()=>({}),[]);'], '2.1.301')
    ).toThrow(/cannot read/);
  });

  it('ignores a describe call with other text, and asserts nothing before the floor', () => {
    const other = 'var O=B(["Nope"]).describe("Some other enum");';
    expect(extractModRenderSites([other, SITE_CALLS(['Spinner'])], '2.1.250').sites).toEqual([
      'Spinner',
    ]);
    expect(extractModRenderSites(SITE_CALLS(['Spinner']), '2.1.241')).toEqual({
      sites: [],
      listed: false,
    });
  });
});

describe('extractModEvents', () => {
  it('reads each dotted literal of the event list, and neither spread', () => {
    const events = extractModEvents([TABLE, EVENTS], '2.1.301');
    expect(events).toEqual(EVENTS_SORTED);
    // The method spread and the classic.* spread stay out.
    expect(events).not.toContain('ui.toast');
    expect(events.some((name) => name.startsWith('classic.'))).toBe(false);
  });

  it('skips a bare settings hook event, as the 2.1.242 list writes PreToolUse', () => {
    const old = EVENTS_OF(EVENT_NAMES, '"PreToolUse",', ',...M');
    expect(extractModEvents(old, '2.1.242')).toEqual(EVENTS_SORTED);
  });

  it('refuses an element it cannot read, which would otherwise publish as a removal', () => {
    for (const odd of ['"not an event"', 'x', '`tool.tpl`', '"a.b.c"']) {
      const source = EVENTS_OF([...EVENT_NAMES, 'PLACEHOLDER']).replace('"PLACEHOLDER"', odd);
      expect(() => extractModEvents(source, '2.1.301')).toThrow(/^mod lane: .*cannot read/);
    }
  });

  it('refuses a spread that is not a bare identifier, which could carry unread events', () => {
    for (const tail of [',...["prompt.change"]', ',...(f?["prompt.change"]:[])', ',...g()']) {
      const source = EVENTS_OF(EVENT_NAMES, '...H,', `,...M${tail}`);
      expect(() => extractModEvents(source, '2.1.301')).toThrow(/^mod lane: .*a spread of/);
    }
  });

  it('ignores an array with no spread, or with too few dotted literals', () => {
    // 2.1.301 also holds `["classic.PreToolUse","tool.call",…]` with no spread, and
    // `["turn.step","process.spawn"]`.
    const noSpread = `var C=[${EVENT_NAMES.map((n) => `"${n}"`).join(',')}];`;
    const small = 'var V=[...X,"turn.step","process.spawn"];';
    expect(extractModEvents([noSpread, small, EVENTS], '2.1.301')).toEqual(EVENTS_SORTED);
  });

  it('does not count an empty array spread, as the 2.1.326 method list holds one', () => {
    // 2.1.326 writes the method list as `["model.complete",…,...[],"ui.toast",…]`.
    // That `...[]` adds nothing, so the list must not become a second candidate.
    const methodList = `var J=[${EVENT_NAMES.map((n) => `"x${n}"`).join(',')},...[]];`;
    expect(extractModEvents([methodList, EVENTS], '2.1.326')).toEqual(EVENTS_SORTED);
    // Inside the real event list it is skipped too, not refused.
    const withEmpty = EVENTS_OF(EVENT_NAMES, '...H,...[],', ',...M');
    expect(extractModEvents(withEmpty, '2.1.326')).toEqual(EVENTS_SORTED);
  });

  it('refuses two event lists, because the rule can no longer tell which is the list', () => {
    expect(() => extractModEvents([EVENTS, EVENTS], '2.1.301')).toThrow(/^mod lane: .*2 arrays/);
  });

  it('refuses a release at or after the floor with no event list', () => {
    expect(() => extractModEvents('var a=1;', MOD_METHOD_FLOOR)).toThrow(/^mod lane: /);
  });

  it('reports nothing for a release before the floor with no event list', () => {
    expect(extractModEvents('var a=1;', '2.1.241')).toEqual([]);
  });

  it('asserts nothing before the floor, even for an array with the event list shape', () => {
    expect(extractModEvents(EVENTS, '2.1.241')).toEqual([]);
  });
});

describe('extractControlMessages onProgram', () => {
  it('hands each parsed chunk to the callback once, so a second lane need not parse', () => {
    const seen: unknown[] = [];
    // Below the dispatch floor the control lane yields nothing and throws nothing.
    extractControlMessages(['var a=1;', 'var b=2;'], '0.2.0', (program) => seen.push(program));
    expect(seen).toHaveLength(2);
    expect(seen.every((p) => (p as { type: string }).type === 'Program')).toBe(true);
  });
});

describe('extractModElements', () => {
  it('reads the union of the per-app lists, sorted, lower-case tags included', () => {
    const source = ELEMENT_LISTS({ terminal: ['Box', 'Text', 'div'], desktop: ['div', 'Svg'] });
    expect(extractModElements(source, '2.1.250')).toEqual(['Box', 'Svg', 'Text', 'div']);
  });

  it('ignores an object with a terminal key whose values are not all string lists', () => {
    const other = 'var K={terminal:{bold:1},desktop:["x"]};var L={terminal:"x"};';
    expect(extractModElements([other, ELEMENT_LISTS()], '2.1.301')).toEqual([
      'Box',
      'Button',
      'Svg',
      'Text',
    ]);
  });

  it('refuses two element-list objects, none past the floor, and a name it cannot read', () => {
    expect(() => extractModElements([ELEMENT_LISTS(), ELEMENT_LISTS()], '2.1.301')).toThrow(
      /2 objects/
    );
    expect(() => extractModElements('var a=1;', MOD_METHOD_FLOOR)).toThrow(/no per-app element/);
    expect(() =>
      extractModElements(
        ELEMENT_LISTS({ terminal: ['Box', 'Text', 'Button', 'my-box'] }),
        '2.1.301'
      )
    ).toThrow(/cannot read/);
  });

  it('ignores a small look-alike, and throws when it is the only candidate', () => {
    const decoy = 'var D={terminal:[],desktop:["inherit"]};';
    expect(extractModElements([decoy, ELEMENT_LISTS()], '2.1.301')).toEqual([
      'Box',
      'Button',
      'Svg',
      'Text',
    ]);
    expect(() => extractModElements(decoy, '2.1.301')).toThrow(/no per-app element/);
  });

  it('asserts nothing before the floor', () => {
    expect(extractModElements(ELEMENT_LISTS(), '2.1.241')).toEqual([]);
  });
});
