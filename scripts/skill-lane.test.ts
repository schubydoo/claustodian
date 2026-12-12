import { describe, expect, it } from 'vitest';
import { parse } from './control-lane.js';
import { collectSkillEvidence, resolveVariableSkills } from './skill-lane.js';

const skills = (...chunks: string[]) =>
  resolveVariableSkills(chunks.map((c) => collectSkillEvidence(parse(c))));

describe('resolveVariableSkills', () => {
  it('resolves a name bound in the same chunk, with its description and aliases', () => {
    const src =
      'var Skt="loop";x({name:Skt,menuDescription:"Repeat a prompt",aliases:["proactive","Bad"]});';
    expect(skills(src)).toEqual([
      { symbol: '/loop', alias: false, description: 'Repeat a prompt' },
      { symbol: '/proactive', alias: true },
    ]);
  });

  it('follows an import to the one chunk that exports the name', () => {
    const owner = 'var Moi="setup-claude",z=1;export{Moi,z as Z};';
    const user =
      'import{Moi as m,Z}from"/$bunfs/root/chunk-ppg.js";' +
      'el({name:m,aliases:["setup-cowork"],menuDescription:`Guided setup`});';
    expect(skills(owner, user)).toEqual([
      { symbol: '/setup-claude', alias: false, description: 'Guided setup' },
      { symbol: '/setup-cowork', alias: true },
    ]);
  });

  it('resolves an alias that is a variable, as 2.1.333 writes /loop', () => {
    const owner = 'var B9="loop",Exn="proactive";export{B9,Exn};';
    const user =
      'import{B9,Exn}from"/$bunfs/root/chunk-x.js";M({name:B9,menuDescription:"m",aliases:[Exn,"two",f(),q,...r]});';
    expect(skills(owner, user)).toEqual([
      { symbol: '/loop', alias: false, description: 'm' },
      { symbol: '/proactive', alias: true },
      { symbol: '/two', alias: true },
    ]);
    const written = owner.replace('export', 'Exn="other";export');
    expect(skills(written, user).map((x) => x.symbol)).toEqual(['/loop', '/two']);
  });

  it('resolves a name and aliases held by an object, as 2.1.333 writes /doctor', () => {
    const owner =
      'var U={name:"doctor",aliases:["checkup"]};function c(o){return o===U.name}export{U,c};';
    const user =
      'import{U,c}from"/$bunfs/root/chunk-x.js";function S(){M({name:U.name,aliases:U.aliases,menuDescription:"m"})}';
    const both = [
      { symbol: '/checkup', alias: true },
      { symbol: '/doctor', alias: false, description: 'm' },
    ];
    expect(skills(owner, user)).toEqual(both);
    const array = 'var B="one",A=["two"];M({name:B,aliases:A,menuDescription:"m"});';
    expect(skills(array).map((x) => x.symbol)).toEqual(['/one', '/two']);
    expect(skills(`${array}A[0]="x";`).map((x) => x.symbol)).toEqual(['/one']);
    const same =
      'var U={name:"doctor",aliases:["checkup"]};M({name:U.name,aliases:U.aliases,menuDescription:"m"})';
    expect(skills(same)).toEqual(both);
    for (const [from, to] of [
      ['export', 'U.name="x";export'], // a property write
      ['export', 'U["name"]="x";export'],
      ['export', 'delete U.name;export'],
      ['export', 'U.name+="x";export'],
      ['export', 'U=f();export'], // a reassignment
      ['{name', '{...z,name'], // which could not replace it, but see the next
      ['"]}', '"],...z}'], // a later spread
      ['"]}', '"],[k]:1}'], // a later computed key
      ['"]}', '"],name:"y"}'], // a second name
      ['name:"doctor"', 'name:f()'],
      ['name:"doctor"', 'get name(){return"doctor"}'],
      ['{name:"doctor",aliases:["checkup"]}', 'f()'],
    ] as const) {
      const got = skills(owner.replace(from, to), user);
      expect(got, to).toEqual(to === '{...z,name' ? both : []);
    }
    expect(skills(owner, user.replace('function S', 'U.name="x";function S'))).toEqual([]);
    expect(skills(owner, user, 'import{U}from"/$bunfs/root/chunk-x.js";U.name="x";')).toEqual([]);
    expect(skills(owner, user.replace('U.name', 'U[name]'))).toEqual([]);
    expect(skills(owner, user.replace('U.name', 'U.title'))).toEqual([]);
  });

  it('reads a command a factory builds from its argument, as 2.1.333 writes /stickers', () => {
    const fn =
      'function Z(e){return{...e,type:"local",isEnabled:()=>U(e.name),load:async()=>({})}}';
    const call = 'var l=[a,Z({name:"stickers",description:"Check it",aliases:["st"]}),b];';
    expect(skills(call + fn)).toEqual([
      { symbol: '/st', alias: true },
      { symbol: '/stickers', alias: false, description: 'Check it', registry: 'command' },
    ]);
    for (const [from, to] of [
      ['type:"local"', 'type:"text"'], // not a command type
      ['type:"local"', 'type:t'],
      ['...e,type:"local"', 'type:"local",...e'], // the argument can replace the type
      ['...e,type', '...e,name:"x",type'], // the factory replaces the name
      ['...e,type', '...e,...z,type'],
      ['...e,type', '...e,[k]:1,type'],
      ['...e,type', '...z,type'], // not the argument
      ['return{', 'q();return{'],
      ['function Z(e)', 'async function Z(e)'],
      ['function Z(e)', 'function* Z(e)'],
      ['function Z(e)', 'function Z({e})'],
      ['function Z(e)', 'function Z(e,f)'],
      ['function Z(e)', 'function Y(e)'], // unbound
    ] as const) {
      expect(skills(call + fn.replace(from, to)), to).toEqual([]);
    }
    expect(skills(`${call}${fn}Z=q;`)).toEqual([]); // reassigned
    expect(skills(`${call}${fn}${fn}`)).toEqual([]); // declared twice
    expect(skills(`var Z=q;${fn}${call}`)).toEqual([]); // also a variable, before
    expect(skills(`${fn}var Z=q;${call}`)).toEqual([]); // and after
    expect(skills(`${fn}function g(Z){${call}}`)).toEqual([]); // shadowed
    expect(skills(fn + call.replace('"stickers"', 'n'))).toEqual([]);
    expect(skills(fn + call.replace('"stickers"', '"Not One"'))).toEqual([]);
    expect(skills(fn + call.replace('"]}', '"],...z}'))).toEqual([]);
    expect(skills(`${fn}Z({name:"a1"},1);Z(...q);Z(q);Z();`)).toEqual([]);
  });

  it('skips a built-in workflow, which carries whenToUse and phases', () => {
    const src =
      'function VG(H,$){w.push({source:"built-in",...$,script:H})}' +
      'var te7="autopilot",ee7="An end-to-end task runner";' +
      'VG(`script`,{name:te7,description:ee7,whenToUse:"w",phases:[{title:"Plan"}]});';
    expect(skills(src)).toEqual([]);
  });

  it('needs the menuDescription or whenToUse marker', () => {
    expect(skills('var a="crmsh";x({name:a,aliases:["crm"],keywords:1})')).toEqual([]);
    expect(skills('var a="dream";x({name:a,whenToUse:"When idle"})')).toEqual([
      { symbol: '/dream', alias: false },
    ]);
  });

  it('takes a true userInvocable as the marker, the 2.1.152 /verify shape', () => {
    expect(skills('var T="verify";nY({name:T,description:"Try it",userInvocable:!0})')).toEqual([
      { symbol: '/verify', alias: false, description: 'Try it' },
    ]);
    expect(skills('var T="spelled";nY({name:T,userInvocable:true})')).toEqual([
      { symbol: '/spelled', alias: false },
    ]);
    for (const flag of ['!1', 'false', 'q', '!q', '-0', '!"0"']) {
      expect(skills(`var T="hidden";nY({name:T,userInvocable:${flag}})`), flag).toEqual([]);
    }
  });

  it('refuses a name that is reassigned, bound to a non-literal, or off-grammar', () => {
    const marker = 'menuDescription:"m"';
    expect(skills(`var a="one";a="two";x({name:a,${marker}})`)).toEqual([]);
    expect(skills(`var a="one";a+="s";x({name:a,${marker}})`)).toEqual([]);
    expect(skills(`var a=f();x({name:a,${marker}})`)).toEqual([]);
    expect(skills(`var a="one";a=f();x({name:a,${marker}})`)).toEqual([]);
    expect(skills(`var a="Not A Skill";x({name:a,${marker}})`)).toEqual([]);
    expect(skills(`x({name:unbound,${marker}})`)).toEqual([]);
    // A repeat of the same literal is one binding, and `let a;` binds nothing yet.
    expect(skills(`var a="same";let b;a="same";x({name:a,${marker}})`)).toEqual([
      { symbol: '/same', alias: false, description: 'm' },
    ]);
  });

  it('follows no import whose module is ambiguous or unexported', () => {
    const marker = 'menuDescription:"m"';
    const a = 'var n="from-a";export{n};';
    const b = 'var n="from-b";export{n};';
    const user = `import{n}from"/$bunfs/root/chunk-x.js";x({name:n,${marker}});`;
    expect(skills(a, b, user)).toEqual([]);
    const hidden = 'var n="hidden";export{q};var q=1;';
    const user2 = `import{q,n}from"/$bunfs/root/chunk-y.js";x({name:n,${marker}});`;
    expect(skills(hidden, user2)).toEqual([]);
  });

  it('skips a re-export facade, a namespace import and a getter-only name', () => {
    const marker = 'menuDescription:"m"';
    const owner = 'var n="real";export{n};';
    const facade = 'export{n}from"/$bunfs/root/chunk-z.js";import*as ns from"/x.js";';
    const user = `import{n}from"/$bunfs/root/chunk-z.js";x({name:n,${marker}});`;
    expect(skills(owner, facade, user)).toEqual([
      { symbol: '/real', alias: false, description: 'm' },
    ]);
    expect(skills(`var n="g";x({get name(){return n},${marker}})`)).toEqual([]);
  });

  it('takes the description in the literal rule order and keeps the first per name', () => {
    const src =
      'var a="one",b="two",c="three",d="four";' +
      'x({name:a,whenToUse:"w",description:"plain"});' +
      'x({name:b,whenToUse:"w",get description(){return "from getter"}});' +
      'x({name:c,whenToUse:"w",description:`${t} dynamic`});' +
      'x({name:d,whenToUse:"w"});x({name:d,whenToUse:"w",description:"later"});' +
      'x({name:a,whenToUse:"w",description:"ignored"});';
    expect(skills(src)).toEqual([
      { symbol: '/four', alias: false, description: 'later' },
      { symbol: '/one', alias: false, description: 'plain' },
      { symbol: '/three', alias: false },
      { symbol: '/two', alias: false, description: 'from getter' },
    ]);
  });

  it('reads a quoted key and skips computed keys, destructuring and member writes', () => {
    const marker = 'menuDescription:"m"';
    expect(skills(`var a="quoted";x({[k]:1,2:3,"name":a,${marker}})`)).toEqual([
      { symbol: '/quoted', alias: false, description: 'm' },
    ]);
    expect(
      skills(`var {a}=o,b="kept";o.b="x";x({name:b,${marker}});x({[name]:a,${marker}})`)
    ).toEqual([{ symbol: '/kept', alias: false, description: 'm' }]);
  });

  it('resolves by scope: a parameter or a destructured name hides an outer literal', () => {
    // From review: the outer `n` is not the name this function registers.
    const marker = 'menuDescription:"m"';
    expect(
      skills(`var n="unrelated";function register(n){x({name:n,${marker}})}register("actual");`)
    ).toEqual([]);
    expect(skills(`var n="outer";function f({n}){x({name:n,${marker}})}`)).toEqual([]);
    expect(skills(`var n="outer";function f(){let n="inner";x({name:n,${marker}})}`)).toEqual([
      { symbol: '/inner', alias: false, description: 'm' },
    ]);
    // A write to an inner `n` leaves the outer binding as it was.
    expect(skills(`var n="outer";function f(n){n="x"}o.n++;x({name:n,${marker}})`)).toEqual([
      { symbol: '/outer', alias: false, description: 'm' },
    ]);
    expect(skills(`var n="counted";n++;x({name:n,${marker}})`)).toEqual([]);
    expect(skills(`var n="dd";({n}=o);x({name:n,${marker}})`)).toEqual([]);
    expect(skills(`var n="dd";[n]=a;x({name:n,${marker}})`)).toEqual([]);
    expect(skills(`var n="dd";for(n of xs);x({name:n,${marker}})`)).toEqual([]);
    expect(skills(`var n="dd";for(let n of xs);x({name:n,${marker}})`)).toEqual([
      { symbol: '/dd', alias: false, description: 'm' },
    ]);
  });

  it('rejects an entry whose name a later key can replace', () => {
    const marker = 'menuDescription:"m"';
    expect(skills(`var n="old";x({name:n,...{name:"actual"},${marker}})`)).toEqual([]);
    expect(skills(`var n="old";x({name:n,[k]:1,${marker}})`)).toEqual([]);
    expect(skills(`var n="old";x({name:n,name:"actual",${marker}})`)).toEqual([]);
    expect(skills(`var n="old";x({name:"actual",name:n,${marker}})`)).toEqual([]);
    // A spread BEFORE the name cannot replace it.
    expect(skills(`var n="kept";x({...base,name:n,${marker}})`)).toEqual([
      { symbol: '/kept', alias: false, description: 'm' },
    ]);
  });

  it('does not follow an exported import into a third chunk', () => {
    const marker = 'menuDescription:"m"';
    const origin = 'var n="deep";export{n};';
    const relay = 'import{n}from"/origin.js";export{n as m};';
    const user = `import{m}from"/relay.js";x({name:m,${marker}});`;
    expect(skills(origin, relay, user)).toEqual([]);
  });

  it('follows a variable that holds another variable, as 2.1.337 writes /ship-local', () => {
    const owner = 'var h3="ship-local",Vb="steward";export{h3,Vb};';
    const user =
      'import{h3,Vb}from"/$bunfs/root/chunk-x.js";var Ln=h3,D=Vb;' +
      'var Ja={name:Ln,aliases:["ship"],menuDescription:"Open a PR"},' +
      'ed={name:D,aliases:["ship:steward"],menuDescription:"Watch it"};';
    expect(skills(owner, user)).toEqual([
      { symbol: '/ship', alias: true },
      { symbol: '/ship-local', alias: false, description: 'Open a PR' },
      { symbol: '/steward', alias: false, description: 'Watch it' },
    ]);
    // The step count is bounded, and a cycle resolves to nothing.
    const marker = 'menuDescription:"m"';
    expect(skills(`var a="x1",b=a,c=b,d=c;M({name:d,${marker}})`).map((s) => s.symbol)).toEqual([
      '/x1',
    ]);
    expect(skills(`var a="x1",b=a,c=b,d=c,e=d;M({name:e,${marker}})`)).toEqual([]);
    expect(skills(`var a=b,b=a;M({name:a,${marker}})`)).toEqual([]);
    expect(skills(`var a="x1",b=a;a="y";M({name:b,${marker}})`)).toEqual([]);
  });

  it('reads a command object whose name is a variable, as 2.1.337 writes /limit-reset', () => {
    const src =
      'var mte="limit-reset";var HTs={type:"local-jsx",name:mte,get description(){return"Use a reset"},aliases:["lr"]};';
    expect(skills(src)).toEqual([
      { symbol: '/limit-reset', alias: false, description: 'Use a reset', registry: 'command' },
      { symbol: '/lr', alias: true },
    ]);
    expect(skills(src.replace('local-jsx', 'text'))).toEqual([]);
    expect(skills(src.replace('="limit-reset"', '=f()'))).toEqual([]);
  });

  it('prefers the aliases a spread command object writes itself', () => {
    const src =
      'var n="demo";var Q={name:n,aliases:["old"]},Z={...Q,type:"local",aliases:["new"]};';
    expect(skills(src).map((s) => s.symbol)).toEqual(['/demo', '/new']);
  });

  it('does not inherit a description the object replaces with one it cannot read', () => {
    const src =
      'var a="x-y";var Q={name:a,description:"old"},Z={...Q,type:"local",description:f()};';
    expect(skills(src)).toEqual([{ symbol: '/x-y', alias: false, registry: 'command' }]);
  });

  it('prefers the description a spread command object writes itself', () => {
    const src =
      'var a="x-y";var Q={name:a,description:"old"},Z={...Q,type:"local",description:"new"};';
    expect(skills(src)).toEqual([
      { symbol: '/x-y', alias: false, description: 'new', registry: 'command' },
    ]);
  });

  it('reads a command object that spreads its name, as 2.1.337 writes /big-bets', () => {
    const src =
      'var aCt="big-bets";var QYn={name:aCt,description:"Find the big jobs"},' +
      'ZYn={...QYn,type:"local-jsx",isEnabled:()=>!0},e4n={...QYn,type:"local"};';
    expect(skills(src)).toEqual([
      { symbol: '/big-bets', alias: false, description: 'Find the big jobs', registry: 'command' },
    ]);
    for (const [from, to] of [
      ['...QYn,type:"local-jsx"', '...QYn,...z,type:"local-jsx"'], // two spreads
      ['...QYn,type:"local-jsx"', '...f(),type:"local-jsx"'], // not a variable
      ['...QYn,type:"local-jsx"', '...QYn,name:"other",type:"local-jsx"'], // its own name
      ['{name:aCt,', '{name:g(),'],
      ['var aCt', 'QYn.name="x";var aCt'], // the spread object is written
    ] as const) {
      const got = skills(src.replace(from, to).replace(',e4n={...QYn,type:"local"}', ''));
      expect(got, to).toEqual([]);
    }
  });

  it('resolves a description variable, as 2.1.337 writes /artifact-design', () => {
    const src =
      'var j7="artifact-design",ps="Design guidance",ms="Load before";Xu({name:j7,description:ps,whenToUse:ms});';
    expect(skills(src)).toEqual([
      { symbol: '/artifact-design', alias: false, description: 'Design guidance' },
    ]);
    // A static text wins, then menuDescription before description.
    const both = src.replace('description:ps', 'description:ps,menuDescription:ms');
    expect(skills(both)[0]?.description).toBe('Load before');
    expect(
      skills(src.replace('description:ps', 'description:"own",menuDescription:ms'))[0]
    ).toEqual({
      symbol: '/artifact-design',
      alias: false,
      description: 'own',
    });
    // A description that a later spread or computed key can replace gives none.
    for (const tail of [',...base', ',[k]:1']) {
      const replaced = `var n="demo",d="Old",base={description:"Actual"};M({description:d${tail},name:n,whenToUse:"w"})`;
      expect(skills(replaced), tail).toEqual([{ symbol: '/demo', alias: false }]);
    }
    const menuReplaced =
      'var n="demo",d="Old",m="Menu";M({menuDescription:m,...b,description:d,name:n,whenToUse:"w"})';
    expect(skills(menuReplaced)).toEqual([{ symbol: '/demo', alias: false }]);
    // A held object's property resolves too.
    const held = 'var j7="dd",D={text:"Held"};Xu({name:j7,description:D.text,whenToUse:"w"});';
    expect(skills(held)[0]?.description).toBe('Held');
    // A written or non-literal variable gives no description, and the skill stays.
    for (const [from, to] of [
      ['ms="Load before";', 'ms="Load before";ps="other";'],
      ['ps="Design guidance"', 'ps=f()'],
    ] as const) {
      expect(skills(src.replace(from, to)), to).toEqual([
        { symbol: '/artifact-design', alias: false },
      ]);
    }
  });

  it('reads a command object whose description is a variable', () => {
    const src = 'var n="limit-reset",d="Use a reset";var c={type:"local",name:n,description:d};';
    expect(skills(src)).toEqual([
      { symbol: '/limit-reset', alias: false, description: 'Use a reset', registry: 'command' },
    ]);
  });

  it('reads a variable-named skill that a true rowFromHost marks', () => {
    const src = 'var n="motion";var m={name:n,description:"Make motion",rowFromHost:!0};';
    expect(skills(src)).toEqual([{ symbol: '/motion', alias: false, description: 'Make motion' }]);
    expect(skills(src.replace('rowFromHost:!0', 'rowFromHost:!1'))).toEqual([]);
    expect(skills(src.replace('rowFromHost:!0', 'rowFromHost:x'))).toEqual([]);
  });

  it('does not list an alias that is also a registered name', () => {
    const src =
      'var a="code-review",b="review";x({name:a,whenToUse:"w",aliases:["review"]});' +
      'x({name:b,whenToUse:"w"});';
    expect(skills(src).map((s) => `${s.symbol}:${s.alias}`)).toEqual([
      '/code-review:false',
      '/review:false',
    ]);
  });
});
