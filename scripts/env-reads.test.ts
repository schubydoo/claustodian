import { describe, expect, it } from 'vitest';
import { parse } from './control-lane.js';
import { collectEnvReadNames, resolveEnvReads } from './env-reads.js';

const names = (src: string) => [...collectEnvReadNames(parse(src)).names].sort();
/** The names a set of chunks proves, imports resolved. */
const across = (...srcs: string[]) =>
  [...resolveEnvReads(srcs.map((s) => collectEnvReadNames(parse(s))))].sort();

describe('collectEnvReadNames', () => {
  it('reads a member of process.env in every written form', () => {
    expect(
      names(
        'a=process.env.CLAUDE_DOT;b=process.env?.CLAUDE_OPTIONAL;c=process?.env?.CLAUDE_BOTH;' +
          'd=process.env["CLAUDE_QUOTED"];e=globalThis.process.env.CLAUDE_GLOBAL'
      )
    ).toEqual(['CLAUDE_BOTH', 'CLAUDE_DOT', 'CLAUDE_GLOBAL', 'CLAUDE_OPTIONAL', 'CLAUDE_QUOTED']);
  });

  it('reads a computed member whose key variable holds one string', () => {
    // The 2.1.337 shape: var il="CLAUDE_AGENTS_AUTO_RELAUNCHED_AT";…process.env[il]
    expect(names('var il="CLAUDE_HELD_KEY";function f(){return process.env[il]}')).toEqual([
      'CLAUDE_HELD_KEY',
    ]);
    // A key variable that is assigned again holds no one string.
    expect(names('var k="CLAUDE_FIRST";k="CLAUDE_SECOND";process.env[k]')).toEqual([]);
    expect(names('let k;k="CLAUDE_LATE_KEY";process.env[k]')).toEqual(['CLAUDE_LATE_KEY']);
    // A parameter holds its argument first, so one assignment does not give it one value.
    expect(names('function f(k){if(!k)k="CLAUDE_FALLBACK";return process.env[k]}')).toEqual([]);
    expect(names('let k;k+="CLAUDE_COMPOUND";process.env[k]')).toEqual([]);
    expect(names('let k="CLAUDE_COUNTED";k++;process.env[k]')).toEqual([]);
  });

  it('reads "NAME" in process.env and a destructured key', () => {
    expect(names('if("CLAUDE_IN_TEST"in process.env)x()')).toEqual(['CLAUDE_IN_TEST']);
    expect(names('const{CLAUDE_PATTERN:a,"CLAUDE_QUOTED_KEY":b,[k]:c}=process.env')).toEqual([
      'CLAUDE_PATTERN',
      'CLAUDE_QUOTED_KEY',
    ]);
    expect(names('const{CLAUDE_FROM_OTHER:a}=e.env')).toEqual([]);
    expect(names('const{[CLAUDE_COMPUTED_KEY]:a}=process.env')).toEqual([]);
    expect(names('if("CLAUDE_IN_OTHER"in o)x()')).toEqual([]);
  });

  it('follows a variable or a parameter default that holds process.env', () => {
    expect(names('let t=process.env;t.CLAUDE_ALIAS')).toEqual(['CLAUDE_ALIAS']);
    expect(names('let t=process.env,u=t;u.CLAUDE_TWO_HOPS')).toEqual(['CLAUDE_TWO_HOPS']);
    expect(names('let t=process?.env;(t).CLAUDE_CHAIN_ALIAS')).toEqual(['CLAUDE_CHAIN_ALIAS']);
    expect(names('(process.env).CLAUDE_PARENS;"CLAUDE_IN_PARENS"in(process.env)')).toEqual([
      'CLAUDE_IN_PARENS',
      'CLAUDE_PARENS',
    ]);
    // The 2.1.337 GC-timer shape: function(e=process.env){…e.CLAUDE_…}
    expect(names('function g(e=process.env){if(e.CLAUDE_DEFAULT_PARAM)delete e.X}')).toEqual([
      'CLAUDE_DEFAULT_PARAM',
    ]);
    expect(names('function g({env:n=process.env}){return n.CLAUDE_NESTED_DEFAULT}')).toEqual([
      'CLAUDE_NESTED_DEFAULT',
    ]);
    // A parameter assigned again, or an alias of something else, is not followed.
    expect(names('function g(e=process.env){e=o;e.CLAUDE_REBOUND}')).toEqual([]);
    expect(names('let t=process.env;t=o;t.CLAUDE_REASSIGNED')).toEqual([]);
    expect(names('let t=process;t.env.CLAUDE_NOT_ENV')).toEqual([]);
    expect(names('function g(e=o){return e.CLAUDE_OTHER_DEFAULT}')).toEqual([]);
  });

  it('stops after a fixed number of aliases', () => {
    expect(names('let a=process.env,b=a,c=b,d=c;d.CLAUDE_FOUR_HOPS')).toEqual([]);
    expect(names('let a=process.env,b=a,c=b;c.CLAUDE_THREE_HOPS')).toEqual(['CLAUDE_THREE_HOPS']);
  });

  it('reads a name passed to a chain of env readers', () => {
    // The 2.1.337 credential-scrub shape: st reads, ft and te pass their parameter on.
    const src =
      'function outer(l){let st=(j)=>process.env[j],ft=(j)=>l[j]??st(j),' +
      'te=(j)=>{let ne=ft(j)?.trim();return ne?[ne]:[]};' +
      'return[st("CLAUDE_DIRECT"),ft("CLAUDE_ONE_HOP"),...te("CLAUDE_TWO_HOP")]}';
    expect(names(src)).toEqual(['CLAUDE_DIRECT', 'CLAUDE_ONE_HOP', 'CLAUDE_TWO_HOP']);
  });

  it('reads the position the reader reads, and only that one', () => {
    const src = 'const ue=(q,label)=>process.env[q]+label;ue("CLAUDE_FIRST_ARG","NOT_ENV_NAME")';
    expect(names(src)).toEqual(['CLAUDE_FIRST_ARG']);
    expect(names('const r=(a,b)=>process.env[b];r("NOT_THIS","CLAUDE_SECOND_ARG")')).toEqual([
      'CLAUDE_SECOND_ARG',
    ]);
    // A spread before the position makes the argument unknown.
    expect(names('const r=(a,b)=>process.env[b];r(...x,"CLAUDE_AFTER_SPREAD")')).toEqual([]);
  });

  it('binds a reader by declaration, initial value or its one assignment', () => {
    expect(names('function pn(e){let n=process.env[e];return n}pn("CLAUDE_DECLARED")')).toEqual([
      'CLAUDE_DECLARED',
    ]);
    expect(names('var st;init(()=>{st=(j)=>process.env[j]});st("CLAUDE_LAZY")')).toEqual([
      'CLAUDE_LAZY',
    ]);
    expect(names('var st=(j)=>process.env[j];st=other;st("CLAUDE_REPLACED_READER")')).toEqual([]);
    expect(names('const r=(j)=>{j=o(j);return process.env[j]};r("CLAUDE_REBOUND_PARAM")')).toEqual(
      []
    );
    // A var with an initial value, or a second declaration, replaces the function.
    expect(
      names('function r(k){return process.env[k]}var r=(k)=>o[k];r("CLAUDE_VAR_REPLACES")')
    ).toEqual([]);
    expect(
      names('var r=(k)=>o[k];function r(k){return process.env[k]}r("CLAUDE_VAR_FIRST")')
    ).toEqual([]);
    // Of two declarations in one scope, the later one is the function.
    expect(
      names('function r(k){return process.env[k]}function r(k){return o[k]}r("CLAUDE_TWO_DECLS")')
    ).toEqual([]);
    expect(
      names('function r(k){return o[k]}function r(k){return process.env[k]}r("CLAUDE_LATER_DECL")')
    ).toEqual(['CLAUDE_LATER_DECL']);
    expect(names('function pn(e){return process.env[e]}pn=o;pn("CLAUDE_REPLACED_DECL")')).toEqual(
      []
    );
  });

  it('resolves a reader by scope, not by spelling', () => {
    // An inner D that writes hides the outer D that reads.
    const src =
      'const D=(k)=>process.env[k];function f(O){const D=(C,A)=>{O[C]=A};D("CLAUDE_SET_ONLY",1)}' +
      'D("CLAUDE_OUTER_READ")';
    expect(names(src)).toEqual(['CLAUDE_OUTER_READ']);
    // A reader passed in as a parameter has no definition to read.
    expect(names('function a(e){return e("CLAUDE_INJECTED")}')).toEqual([]);
  });

  it('never reads a write', () => {
    for (const src of [
      'process.env.CLAUDE_ASSIGNED=1',
      'process.env["CLAUDE_QUOTED_WRITE"]="1"',
      'delete process.env.CLAUDE_DELETED',
      'process.env.CLAUDE_COUNTER++',
      'process.env.CLAUDE_OR_ASSIGN||="1"',
      'const w=(k,v)=>{process.env[k]=v};w("CLAUDE_WRITER","1")',
      'const w=(k)=>{delete process.env[k]};w("CLAUDE_DELETER")',
    ]) {
      expect(names(src), src).toEqual([]);
    }
  });

  it('treats a destructuring or loop target as a write', () => {
    for (const src of [
      'let k="CLAUDE_PATTERN_KEY";[k]=["PATH"];process.env[k]',
      'let k="CLAUDE_OBJECT_PATTERN";({a:k}=o);process.env[k]',
      'let k="CLAUDE_REST_PATTERN";[...k]=o;process.env[k]',
      'let k="CLAUDE_DEFAULT_PATTERN";[k="x"]=o;process.env[k]',
      'let k="CLAUDE_FOR_OF";for(k of o);process.env[k]',
      'let k="CLAUDE_FOR_IN";for(k in o);process.env[k]',
      'let k="CLAUDE_OBJECT_REST";({...k}=o);process.env[k]',
      'let t=process.env;[t]=[o];t.CLAUDE_REBOUND_ENV',
      '[process.env.CLAUDE_PATTERN_WRITE]=v',
      '({a:process.env.CLAUDE_OBJECT_WRITE}=v)',
      'for(process.env.CLAUDE_LOOP_WRITE of v);',
    ]) {
      expect(names(src), src).toEqual([]);
    }
    // A loop that declares its own variable changes no outer one.
    expect(names('let k="CLAUDE_OUTER_KEY";for(let k of o);process.env[k]')).toEqual([
      'CLAUDE_OUTER_KEY',
    ]);
  });

  it('does not treat a local process as the global one', () => {
    expect(names('function f(process){return process.env.CLAUDE_LOCAL_PROCESS}')).toEqual([]);
    expect(names('let globalThis=o;globalThis.process.env.CLAUDE_LOCAL_GLOBAL')).toEqual([]);
    expect(names('o.process.env.CLAUDE_MEMBER_PROCESS')).toEqual([]);
    expect(
      names(
        'process.environ.CLAUDE_OTHER_MEMBER;process["env"].CLAUDE_COMPUTED_ENV;process[env].CLAUDE_VAR_ENV'
      )
    ).toEqual([]);
  });

  it('resolves a key that another chunk exports as a string constant', () => {
    // The 2.1.242 teammate shape: the constant and the read live in two chunks.
    const owner = 'var s="CLAUDE_EXPORTED_KEY",o=1;export{s as Q4b,o as R4b};';
    expect(across(owner, 'import{Q4b as K}from"/c/one.js";process.env[K]')).toEqual([
      'CLAUDE_EXPORTED_KEY',
    ]);
    expect(across(owner, 'import{Q4b as K}from"/c/one.js";if(K in process.env)x()')).toEqual([
      'CLAUDE_EXPORTED_KEY',
    ]);
    expect(
      across(owner, 'import{Q4b as K}from"/c/one.js";const r=(j)=>process.env[j];r(K)')
    ).toEqual(['CLAUDE_EXPORTED_KEY']);
  });

  it('resolves no imported key that is ambiguous or holds no one string', () => {
    const reader = 'import{Q4b as K}from"/c/one.js";process.env[K]';
    // Two chunks export every imported name, so the module path is ambiguous.
    expect(
      across(
        'var s="CLAUDE_FIRST_OWNER";export{s as Q4b}',
        'var s="CLAUDE_SECOND_OWNER";export{s as Q4b}',
        reader
      )
    ).toEqual([]);
    for (const owner of [
      'var s=f();export{s as Q4b}',
      'var s="CLAUDE_WRITTEN_EXPORT";s="CLAUDE_OTHER";export{s as Q4b}',
      'import{s}from"/c/two.js";export{s as Q4b}',
      'var s="lowercase";export{s as Q4b}',
      // A re-export publishes another chunk's `s`, never this chunk's local one.
      'var s="CLAUDE_LOCAL_NOT_EXPORTED";export{s as Q4b}from"/c/three.js"',
    ]) {
      expect(across(owner, reader), owner).toEqual([]);
    }
    // A read of a key that is not an env object proves nothing.
    expect(
      across('var s="CLAUDE_NOT_READ";export{s as Q4b}', 'import{Q4b as K}from"/c/one.js";o[K]')
    ).toEqual([]);
    // An import assigned again holds no one string.
    expect(
      across(
        'var s="CLAUDE_REBOUND_IMPORT";export{s as Q4b}',
        'import{Q4b as K}from"/c/one.js";K=f();process.env[K]'
      )
    ).toEqual([]);
  });

  it('keeps only ALL-CAPS names', () => {
    expect(names('process.env.lowercase;process.env.AB;process.env.ABC;process.env[0]')).toEqual([
      'ABC',
    ]);
  });
});
