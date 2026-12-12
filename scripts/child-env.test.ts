import { describe, expect, it } from 'vitest';
import { collectChildEnvNames, ENV_FLOW_HOPS } from './child-env.js';
import { parse } from './control-lane.js';

const names = (src: string) => [...collectChildEnvNames(parse(src))].sort();

describe('collectChildEnvNames', () => {
  it('reads the keys of an object literal passed as `env`', () => {
    expect(names('spawn("x",[],{env:{...process.env,CLAUDE_RUNNER_ORDER_ID:o}})')).toEqual([
      'CLAUDE_RUNNER_ORDER_ID',
    ]);
  });

  it('treats an assignment to an `env` member as an env site', () => {
    // The plugin MCP server shape from 2.1.78 to 2.1.318: the object is built,
    // then assigned to the server config's env, which Claude Code spawns with.
    const src =
      'function m(e,n){let z={...e},Y={CLAUDE_PLUGIN_ROOT:n.path,CLAUDE_PLUGIN_DATA:d(n),' +
      '...z.env||{}};if(z.env=Y,z.cwd)z.cwd=1;return z}';
    expect(names(src)).toEqual(['CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT']);
    expect(names('o.extendEnv={CLAUDE_ASSIGNED_ENV:1}')).toEqual(['CLAUDE_ASSIGNED_ENV']);
    expect(names('o["env"]={CLAUDE_QUOTED_MEMBER:1}')).toEqual(['CLAUDE_QUOTED_MEMBER']);
  });

  it('reads an object that spreads an `env` member, with no env site in sight', () => {
    // The 2.1.329 credential helper: the object leaves through a memoized thunk
    // and a positional argument into another chunk.
    expect(names('p=dH(()=>{return{...s,...e.env,CLAUDE_HELPER_CONTEXT:r}})')).toEqual([
      'CLAUDE_HELPER_CONTEXT',
    ]);
  });

  it('does not treat a spread of anything but a config `env` member as an environment', () => {
    for (const src of [
      // The 2.1.64 shape: a process.env copy with no env site.
      'class A{buildEnv(){return{...process.env,CLAUDE_CODE_SPAWNED_BY_SERVER:"1"}}}',
      'x={...globalThis.process.env,CLAUDE_GLOBAL_PROCESS:1}',
      'x={...e.environment,CLAUDE_OTHER_MEMBER:1}',
      'x={...env,CLAUDE_BARE_SPREAD:1}',
      'x={...e.env.nested,CLAUDE_DEEPER_SPREAD:1}',
      'x={...e[k],CLAUDE_COMPUTED_SPREAD:1}',
    ]) {
      expect(names(src)).toEqual([]);
    }
  });

  it('reads no assignment that is not a plain `=` to an env member', () => {
    for (const src of [
      'o.environment={CLAUDE_NOT_ENV:1}',
      'o[k]={CLAUDE_COMPUTED:1}',
      'env={CLAUDE_BARE_NAME:1}',
      'o.env||={CLAUDE_LOGICAL:1}',
      'o.env.X={CLAUDE_DEEPER:1}',
    ]) {
      expect(names(src)).toEqual([]);
    }
  });

  it('follows a variable through a wrapper call into its declaration', () => {
    // The hook shape: the object is declared first and reaches `env` inside a call.
    const src =
      'async function h(e){let n={...ie(),CLAUDE_RUNNER_EXIT_REASON:e.r};' +
      'on(e.p,[],{env:an(e.pins?gEs(n):n,un(e))})}';
    expect(names(src)).toEqual(['CLAUDE_RUNNER_EXIT_REASON']);
  });

  it('treats a camelCase *Env option as an env site', () => {
    // The session shape: enforcedEnv carries the object into a merge helper.
    const src =
      'function s(){let Zn={CLAUDE_CODE_REMOTE_SESSION_UUID:u},' +
      'Pe=La({inheritedEnv:process.env,enforcedEnv:Zn});return{env:Pe}}';
    expect(names(src)).toEqual(['CLAUDE_CODE_REMOTE_SESSION_UUID']);
  });

  it('reads both arms of a conditional and both sides of a logical spread', () => {
    const src = 'x({env:{...a&&{CLAUDE_A_ONE:"1"},...(b?{CLAUDE_B_TWO:1}:{CLAUDE_C_THREE:1})}})';
    expect(names(src)).toEqual(['CLAUDE_A_ONE', 'CLAUDE_B_TWO', 'CLAUDE_C_THREE']);
  });

  it('resolves a variable in an enclosing function', () => {
    // The checkout hook declares the object outside the Promise callback that spawns.
    const src =
      'async function g(e){let r={CLAUDE_RUNNER_REPO_URL:e.u};' +
      'await new Promise((b)=>{on(e.p,[],{env:r})})}';
    expect(names(src)).toEqual(['CLAUDE_RUNNER_REPO_URL']);
  });

  it('keeps two blocks that reuse a name apart', () => {
    const src =
      'function f(){if(a){let n={CLAUDE_ONE:1};spawn("x",[],{env:n})}' +
      'if(b){let n={CLAUDE_TWO:1};spawn("x",[],{env:n})}}';
    expect(names(src)).toEqual(['CLAUDE_ONE', 'CLAUDE_TWO']);
  });

  it('lets a parameter, a catch parameter or a bare declaration hide an outer name', () => {
    const src =
      'let n={OUTER_TABLE:1};function f(n){return{env:n}}' +
      'function g(){try{}catch(n){x({env:n})}}function h(){let n;return{env:n}}' +
      'function k(){let {n}=o;return{env:n}}';
    expect(names(src)).toEqual([]);
  });

  it('lets every name of a destructuring pattern, and a class, hide an outer name', () => {
    const outer = ['a', 'd', 'e', 'f', 'g', 'h', 'k'].map((n) => `${n}={OUT_${n}:1}`).join(',');
    const src =
      `let ${outer};` +
      'function p(a,{b,c:d,...e},[f,,...g],h=1){return{env:{...a,...d,...e,...f,...g,...h}}}' +
      '{class k{}x({env:k})}' +
      'const arrow=()=>({env:{CLAUDE_ARROW:1}});';
    expect(names(src)).toEqual(['CLAUDE_ARROW']);
  });

  it('keeps a var value through a repeated bare var, but not through a bare let', () => {
    expect(names('function f(){var n={CLAUDE_CHILD:1};var n;return{env:n}}')).toEqual([
      'CLAUDE_CHILD',
    ]);
    expect(names('function f(){let n={OUTER_N:1};{let n;x({env:n})}}')).toEqual([]);
  });

  it('binds a var to its function, and a function expression name inside it only', () => {
    const src =
      'function f(){if(a){var v={CLAUDE_HOISTED:1}}return{env:v}}' +
      'let q={OUTER_Q:1};const r=function q(){return{env:q}};';
    expect(names(src)).toEqual(['CLAUDE_HOISTED']);
  });

  it('resolves a name in an initialiser where that declaration is written', () => {
    // At the site, `n` is the inner table; the outer `p` was declared with the outer `n`.
    const src =
      'function f(){let n={CLAUDE_OUTER_N:1},p=w(n);function g(){let n={INNER_N:1};' +
      'return{env:p}}return g}';
    expect(names(src)).toEqual(['CLAUDE_OUTER_N']);
  });

  it('resolves a reused short name to the nearest declaration only', () => {
    // Minified code reuses `n`: the outer one is an unrelated constants table.
    const src =
      'function f(){let n={NOT_AN_ENV_NAME:1};function g(){let n={CLAUDE_INNER:1};' +
      'return{env:n}}return g}';
    expect(names(src)).toEqual(['CLAUDE_INNER']);
  });

  it('reads no property value and no member-access object', () => {
    // `CLAUDE_CODE_VERSION:{…}.VERSION` is one variable whose value is an object, and
    // `O.classes.FormData` is a library option, not an environment.
    const src =
      'let O={classes:{ALPHA_CONST:1}};' +
      'x({env:{...L,CLAUDE_CODE_VERSION:{README_URL:"u",VERSION:"1"}.VERSION}});' +
      'y({env:{FormData:O.classes.FormData}})';
    expect(names(src)).toEqual(['CLAUDE_CODE_VERSION']);
  });

  it('does not read the keys of an object that is a property value', () => {
    expect(names('x({env:{CLAUDE_OUTER:{NESTED_KEY:1}}})')).toEqual(['CLAUDE_OUTER']);
  });

  it('does not follow the object of a member access', () => {
    // `...cfg.table` spreads one property of cfg; cfg's own keys are not in the env.
    expect(names('let cfg={CFG_TABLE:t};x({env:{...cfg.table}})')).toEqual([]);
  });

  it('ignores computed keys, lower-case keys and objects that never reach an env site', () => {
    const src = 'let t={CLAUDE_UNUSED:1};x({env:{[k]:1,cwd:"/",PATH_LIKE:p}})';
    expect(names(src)).toEqual(['PATH_LIKE']);
  });

  it('reads quoted keys', () => {
    expect(names('x({env:{"CLAUDE_QUOTED":"1"}})')).toEqual(['CLAUDE_QUOTED']);
  });

  it('follows at most ENV_FLOW_HOPS declarations', () => {
    // a0 holds the object, and each later variable wraps the one before it.
    const chain = (depth: number) => {
      let src = 'function f(){let a0={CLAUDE_DEEP:1}';
      for (let i = 1; i <= depth; i++) src += `,a${i}=w(a${i - 1})`;
      return `${src};return{env:a${depth}}}`;
    };
    expect(names(chain(ENV_FLOW_HOPS - 1))).toEqual(['CLAUDE_DEEP']);
    expect(names(chain(ENV_FLOW_HOPS))).toEqual([]);
  });

  it('reads through a sequence, parentheses, await and a spread call argument', () => {
    const src =
      'async function f(){let a={CLAUDE_SEQ:1},b={CLAUDE_AWAITED:1},c=[{CLAUDE_SPREAD_ARG:1}];' +
      'x({env:(0,a)});y({env:await b});z({env:m(...c)});w({env:({CLAUDE_PAREN:1})})}';
    // The spread argument is an array, which is not an env shape, so it adds nothing.
    expect(names(src)).toEqual(['CLAUDE_AWAITED', 'CLAUDE_PAREN', 'CLAUDE_SEQ']);
  });

  it('skips numeric keys and a destructured or uninitialised declaration', () => {
    // The regex literal carries a plain `regex` object, which the scope walk must skip.
    const src = 'function f(){let {e}=o,u,r=/a/g;x({env:{1:"a",...e,...u,CLAUDE_KEPT:1}})}';
    expect(names(src)).toEqual(['CLAUDE_KEPT']);
  });

  it('survives a cycle between declarations', () => {
    expect(names('function f(){let a=b,b=a;return{env:a}}')).toEqual([]);
  });

  it('reads the object literals that a called local function returns', () => {
    // The 2.1.337 runner shape: {...P7t(),...D8n(id),…} reaches the hook env.
    const runner =
      'function D8n(e){return{CLAUDE_RUNNER_SESSION_UUID:e,CLAUDE_CODE_REMOTE_SESSION_UUID:e}}' +
      'function P7t(){return{...process.env,SELF_HOSTED_SECRET:void 0}}' +
      'let n={...P7t(),...D8n(id),CLAUDE_RUNNER_ORDER:1};spawn(p,[],{env:n})';
    expect(names(runner)).toEqual([
      'CLAUDE_CODE_REMOTE_SESSION_UUID',
      'CLAUDE_RUNNER_ORDER',
      'CLAUDE_RUNNER_SESSION_UUID',
      'SELF_HOSTED_SECRET',
    ]);
    // An arrow's expression body, both arms of a returned `?:`, and a nested call.
    expect(names('const g=(e)=>({GIT_DIR:e});x({env:g(d)})')).toEqual(['GIT_DIR']);
    expect(
      names(
        'function $o(e){return e?{GIT_WORK_TREE:e}:{GIT_IMPLICIT_WORK_TREE:"0"}}x({env:Ur($o(d))})'
      )
    ).toEqual(['GIT_IMPLICIT_WORK_TREE', 'GIT_WORK_TREE']);
    // An awaited async function gives its object.
    expect(
      names('async function f(){return{CLAUDE_AWAITED:1}}async function g(){x({env:await f()})}')
    ).toEqual(['CLAUDE_AWAITED']);
    // The await reaches a call through parentheses, `?:`, `&&`/`||`, a sequence or a variable.
    for (const value of ['await (c?f():{})', 'await (c&&f())', 'await (0,f())', 'await (f())']) {
      expect(
        names(
          `async function f(){return{CLAUDE_AWAITED_THROUGH:1}}async function g(){x({env:${value}})}`
        ),
        value
      ).toEqual(['CLAUDE_AWAITED_THROUGH']);
    }
    expect(
      names(
        'async function f(){return{CLAUDE_AWAITED_VAR:1}}async function g(){let r=await f();x({env:r})}'
      )
    ).toEqual(['CLAUDE_AWAITED_VAR']);
    // An await does not reach a call's arguments.
    expect(
      names(
        'async function f(){return{CLAUDE_AWAITED_ARG:1}}async function g(){x({env:await h(f())})}'
      )
    ).toEqual([]);
    // A call inside a return is not followed, so a function that calls itself ends.
    expect(names('function r(e){return e?r(e-1):{CLAUDE_RECURSIVE:1}}x({env:r(3)})')).toEqual([
      'CLAUDE_RECURSIVE',
    ]);
  });

  it("reads no return that is not the called function's own object literal", () => {
    for (const src of [
      // A return inside a nested function or class belongs to that function.
      'function f(){let g=()=>{return{CLAUDE_NESTED_ARROW:1}};return g}x({env:f()})',
      'function f(){class C{m(){return{CLAUDE_IN_CLASS:1}}}return C}x({env:f()})',
      // A returned variable resolves in the function's own scope, which is not kept.
      'let o={CLAUDE_OUTER_SAME_NAME:1};function f(){let o={a:1};return o}x({env:f()})',
      // A callee that is a parameter, a global or a member names no local function.
      'function w(f){x({env:f()})}',
      'x({env:getEnv()})',
      'x({env:o.f()})',
      'let f=1;x({env:f()})',
      // A function that is never called at an env site does not count.
      'function f(){return{CLAUDE_NOT_CALLED:1}}x({env:{}})',
      'function f(){return}x({env:f()})',
      // A generator's return is not what its call gives, nor an unawaited async one's.
      'function* f(){return{CLAUDE_GENERATOR:1}}x({env:{...f()}})',
      'async function f(){return{CLAUDE_UNAWAITED:1}}x({env:{...f()}})',
      'const f=async()=>({CLAUDE_ASYNC_ARROW:1});x({env:f()})',
      // A block-level declaration belongs to its block, which the scope walk does not keep.
      '{function f(){return{CLAUDE_BLOCK_DECL:1}}x({env:f()})}{function f(){return{CLAUDE_OTHER_BLOCK:1}}}',
    ]) {
      expect(names(src), src).toEqual([]);
    }
  });
});
