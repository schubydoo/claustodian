// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane — extract Claude Code's own symbol surface from a bundle's source
 * text. The input is the plain JS of an npm `cli.js` (≤2.1.112) OR the embedded
 * bundle inside a compiled release binary (≥2.1.113); both preserve the source
 * as plaintext, so the same extractor serves both (see scratch/binary-spike.md).
 *
 * Guiding principle — POSITIVE-EVIDENCE INCLUSION, not scan-and-filter. Blindly
 * scanning for `--foo`/`/foo` literals drags in flags Claude Code passes to
 * subprocesses (git, browsers) and third-party API paths, and proving each one
 * is "pollution" is unreliable on a minified bundle (the git binary is a minified
 * accessor, the spawn call is renamed). So instead we only assert a symbol is
 * Claude Code's own when the code positively proves it in a way that survives
 * minification:
 *   - flags   — commander registration (`.option`/`.addOption`) OR argv
 *               inspection (`process.argv.includes/indexOf("--foo")`). A git or
 *               browser flag never appears in either.
 *   - env     — `process.env.X` access, OR an accessor-map getter entry
 *               `NAME:()=>…` (CC reads many vars through a generated getter map,
 *               not inline). The map shape alone is not proof — it also holds
 *               non-env constants (`NEVER`, `NUMBER_FORMAT_RANGES`: ~43% of
 *               matches) — so accessor-map entries are admitted ONLY when the
 *               classifier rates them first-party `claude-code` (CLAUDE_/ANTHROPIC_).
 *               All env symbols are categorized (own / provider / noise); noise
 *               dropped via the denylist.
 *   - command — the command-registry objects `{type,name,description,…}`; these
 *               are explicit definitions, and the description comes free.
 *
 * This is extraction only — no acquisition (download/unpack) and no cross-version
 * diffing. The backfill and the forward CI wrap this with those concerns.
 */
import { parseSync } from 'oxc-parser';
import { extractSwitchCaseScopes } from './argv-scopes.js';
import { isAccessorEvidenceEnv } from './binary-lane.js';
import { extractRegistryEnvVars } from './env-registry.js';
import { compareVersionsAsc } from './lib.js';
import { categorize, SYMBOL_DENYLIST, type ExtractedSymbolType } from './scrape-changelog.js';
import {
  extractSettingsKeys,
  moduleGraph,
  moduleOf,
  settingsKeyCategory,
} from './settings-schema.js';
import type { VariableSkill } from './skill-lane.js';

/** How a candidate earned inclusion — recorded so the review queue can triage. */
export type Evidence =
  | 'registration'
  | 'argv'
  | 'argv-switch'
  | 'process-env'
  | 'accessor-map'
  | 'env-registry'
  | 'command-registry'
  | 'skill-registry'
  | 'command-alias'
  | 'settings-schema'
  | 'child-env';

export interface BundleSymbol {
  symbol: string;
  type: ExtractedSymbolType;
  /** Shared ownership/source bucket (claude-code / cloud / runtime / … / other). */
  category: string;
  evidence: Evidence;
  /** Commands (registry object) and flags (commander `.option` spec) carry a description. */
  description?: string;
  /**
   * The env registry's own type for the value (str | bool | int | triBool | enum).
   * Recorded in the cache as observed evidence; deliberately NOT distilled or
   * published — a field that exists only for env vars and only from 2.1.160
   * would be a confusing shape in the 1.x contract. Capturing it now means the
   * data is there if that call is ever revisited.
   */
  declaredType?: string;
  /** True when the CLI registers this flag with `.hideHelp()` — see extractHiddenFlags. */
  hidden?: true;
  /** True when an args-array predicate is this release's only proof; see FLAG_PREDICATE. */
  predicateOnly?: true;
  /**
   * For a flag proved only by a subcommand's `case"--flag":` label: the complete
   * set of invocation paths whose parsers accept it (`self-hosted-runner`,
   * `self-hosted-runner orchestrator`, …). Absent when containment could not
   * establish a complete scope — see scripts/argv-scopes.ts.
   */
  scopes?: readonly string[];
}

/** How far back to look for a flag's own-evidence marker. */
const FLAG_EVIDENCE_WINDOW = 95;
/** Cap on how far past a `type:` marker to read a command's fields — used only
 * for the last object, which has no following marker to bound it. */
const COMMAND_FWD = 450;
/** Cap on how far *before* a `type:` marker to read a command's fields, for the
 * "type-last" objects where name/description precede type (e.g. /vim, /rewind).
 * Bounded and stopped at the object's own opening brace (depth-aware) so no
 * bleed-in. Sized to clear a computed-description getter body between `name:` and
 * a trailing `type:` — e.g. `/sandbox`, whose `get description(){…}` keeps growing
 * between releases; each time it outgrew the cap, the command was silently dropped
 * (see extract-bundle.test). The depth-aware scan stops at the object's own `{`, so
 * the cap is only a cost bound and is set well past any getter seen so far. */
const COMMAND_BACK = 2000;

/**
 * A flag literal is Claude Code's own when the code positively inspects it —
 * one of:
 *   - commander registration: `.option(…)` / `.requiredOption(…)` / `.addOption(…)`
 *     (the flag is the arg);
 *   - Option construction: `new G5("--flag", …)` whose first argument is a complete
 *     option spec — matched separately (FLAG_CTOR_SPEC + OPTION_SPEC), not by the
 *     look-back below, because a shared-factory refactor puts the `.addOption(` call
 *     out of window range entirely. See those two constants for why the spec must
 *     match end to end.
 *   - `process.argv` membership: `.includes`/`.indexOf` (optionally after `.slice(n)`);
 *   - switch-case dispatch: `case"--flag":` in a hand-rolled argv parser — matched
 *     separately (FLAG_SWITCH_CASE), see that constant.
 * All are self-referential — a subprocess/browser flag never appears this way.
 * Each branch requires the flag to be *inside* the check, not merely near it:
 * an unrelated `process.argv.slice(2)` next to a `spawn(g,["--x"])` must not
 * count, and a foreign flag array literal (`new RegExp(["--write","--fix"])`)
 * has no membership call, so it is correctly ignored.
 *
 *   - args-array predicate: `.find`/`.some`/`.filter((o)=>o==="--flag" …)`, including
 *     `||`/`&&`-chained comparisons in the same predicate. This one only corroborates:
 *     see FLAG_PREDICATE.
 */
const FLAG_OWN_EVIDENCE =
  /\.(?:option|requiredOption|addOption)\([^)]{0,85}$|process\.argv(?:\.slice\(\s*\d*\s*\))?\.(?:includes|indexOf)\(\s*["'`]$/;

/**
 * An args-array predicate, `.some((o)=>o==="--flag")`. Claude Code checks its own argv
 * this way (`t.find((m)=>m==="--bg"…)`), and so do its checks of shell commands it
 * analyzes: `tr --delete`, `ps --forest`, `sudo --shell`, `rm --recursive`,
 * `pyright --watch`. The text cannot tell whose arguments an array holds. So the
 * predicate keeps its old label and priority, which dates `--help` from 2.0.12 and
 * `--bg` from 2.1.119, but a flag it alone proves in a release is marked
 * `predicateOnly`, and backfill drops a flag that no release proves another way.
 * Every phantom it produced has no other proof in any release.
 */
const FLAG_PREDICATE = /\.(?:find|some|filter)\([\s\S]{0,80}?\b\w+\s*===?\s*["'`]$/;

/**
 * A `case"--flag":` label — Claude Code dispatching on its own already-parsed argv
 * in a hand-rolled parser, the shape commander-free subcommands use. `claude
 * self-hosted-runner` is the whole reason this exists: it is dispatched by raw argv
 * (`if(t[0]==="self-hosted-runner")`), hidden from `claude --help`, and parses ~28
 * flags this way, none of which the other evidence paths can see.
 *
 * Sound for the same reason the other paths are: it is self-referential. A flag
 * Claude Code merely PASSES to git or docker appears in an args array, never as a
 * case label in Claude Code's own switch — you cannot switch on a string you are
 * only forwarding. This is a narrower claim than the general `===` comparison the
 * 2026-07-10 backlog note worried about: `case` is a statement position, so it
 * cannot match a comparison against a subprocess's output or a config value.
 *
 * Capitals are captured so a camelCase label is rejected whole by FLAG_GRAMMAR
 * rather than truncated into a phantom — the same reason FLAG_TOKEN scans them.
 */
const FLAG_SWITCH_CASE = /case\s*(["'`])(--[A-Za-z][A-Za-z0-9-]*)\1\s*:/g;

/** An Option constructor and its first string argument — the candidate spec. */
const FLAG_CTOR_SPEC = /new [A-Za-z_$][\w$]*\(\s*(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;

/**
 * An Option the CLI hides from `claude --help` via commander's `.hideHelp()`.
 *
 * This is Claude Code's own marker for "real, but not for you to type": the flag
 * parses and works, yet is withheld from help because something else sets it —
 * a spawning parent (`--managed-settings`, "SDK use only"), the teammate
 * orchestrator (`--agent-id`, `--team-name`), a deep link, or a deprecated alias
 * kept alive for compatibility (`--pool`, `--remote`).
 *
 * Structural, which is the point. The alternative was a hand-curated list of
 * "internal-looking" flags, and there is no way to keep such a list honest as
 * Anthropic promotes or retires them. `.hideHelp()` moves when they move.
 *
 * Read by walking the constructor's own method chain (`.argParser(…).hideHelp()`),
 * with balanced parentheses, so a `.hideHelp()` that belongs to a LATER option
 * cannot be attributed to this one. A character window was the earlier rule. It
 * missed a description longer than the window (`--hold-repository-while-parked`)
 * and an `argParser` body that throws `new X(…)` (`--task-budget`).
 *
 * `.hideHelp(!0)` and `.hideHelp(true)` hide the option as `.hideHelp()` does
 * (`--replace`). Any other argument is a runtime condition (`.hideHelp(!Wue())`),
 * so the text cannot say whether the option is hidden, and it does not count.
 */
const HIDE_HELP_ARG = /^\s*(?:!0|true)?\s*$/;

/** The longest constructor call or chained call the hidden-flag walk reads. */
const CHAIN_CALL_LIMIT = 20000;

/** A chained method call: `.name(` with optional spaces. Group 1 is the name. */
const CHAIN_METHOD = /\.\s*([A-Za-z_$][\w$]*)\s*\(/y;

/** Long flags the bundle registers as hidden from `--help`. */
export function extractHiddenFlags(src: string): Set<string> {
  const hidden = new Set<string>();
  for (const m of src.matchAll(FLAG_CTOR_SPEC)) {
    /* v8 ignore next -- FLAG_CTOR_SPEC group 2 is non-optional (it can match empty, never undefined); the ?? only narrows the TS type */
    const spec = m[2] ?? '';
    if (!OPTION_SPEC.test(spec) || !optionHidden(src, m.index, m.index + m[0].indexOf('(')))
      continue;
    for (const flag of spec.match(FLAG_TOKEN) ?? []) {
      if (FLAG_GRAMMAR.test(flag)) hidden.add(flag);
    }
  }
  return hidden;
}

/**
 * True when the Option built by the constructor at `at` (its call opens at `open`)
 * hides itself. Two shapes do that. The constructor's own chain can call
 * `.hideHelp()`. Or a variable can hold the Option, as in
 * `{let w=new Si(…);w.hideHelp(),o.addOption(w)}`, and the same block calls the
 * variable's `.hideHelp()`. A conditional call (`o.addOption(c?w:w.hideHelp())`,
 * `--proactivity`) counts, as it did under the earlier window rule.
 */
function optionHidden(src: string, at: number, open: number): boolean {
  const chain = chainHidesHelp(src, open);
  if (chain === undefined) {
    WINDOW_HIDDEN.lastIndex = at;
    return WINDOW_HIDDEN.test(src);
  }
  if (chain) return true;
  const held = /(?:let|const|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(
    src.slice(Math.max(0, at - 80), at)
  );
  if (!held) return false;
  const end = scanCode(src, open, ['}']);
  if (end < 0) return false;
  const name = (held[1] as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const shadows = shadowedSpans(src, open, end, name);
  const call = new RegExp(`(?<![\\w$.])${name}\\.hideHelp\\(\\s*(?:!0|true)?\\s*\\)`, 'g');
  call.lastIndex = open;
  for (let m = call.exec(src); m && m.index < end; m = call.exec(src)) {
    const at = m.index;
    if (!shadows.some(([from, to]) => at >= from && at < to)) return true;
  }
  return false;
}

/**
 * The spans between `open` and `end` where a nested binding hides the name, so a
 * `NAME.hideHelp()` there belongs to another value. A nested `let`, `const` or
 * `var` hides it to the end of its block. A function or `catch` parameter hides it
 * in the body. An arrow parameter hides it in its body. An expression body ends at
 * the bracket that closes around the arrow.
 */
function shadowedSpans(src: string, open: number, end: number, name: string): [number, number][] {
  const id = `(?<![\\w$.])${name}(?![\\w$])`;
  const binding = new RegExp(
    `(?<![\\w$.])(?:let|const|var)\\s+${name}(?![\\w$])` +
      `|(?<![\\w$.])(?:function\\s*[\\w$]*|catch)\\s*\\((?=[^)]*${id})[^)]*\\)\\s*\\{` +
      `|${id}(?=(?:\\s*,[^()]*)?\\)\\s*=>|\\s*=>)`,
    'g'
  );
  const spans: [number, number][] = [];
  binding.lastIndex = open;
  for (let m = binding.exec(src); m && m.index < end; m = binding.exec(src)) {
    if (m[0].endsWith('{')) {
      const close = closeOf(src, m.index + m[0].length - 1);
      spans.push([m.index, close < 0 ? end : close]);
      continue;
    }
    if (/^(?:let|const|var)\s/.test(m[0])) {
      const close = scanCode(src, m.index + m[0].length, ['}']);
      spans.push([m.index, close < 0 ? end : close]);
      continue;
    }
    const arrow = /^[^=]*=>\s*/.exec(src.slice(m.index, m.index + 400));
    const bodyAt = arrow ? m.index + arrow[0].length : -1;
    if (bodyAt >= 0 && src[bodyAt] === '{') {
      const close = closeOf(src, bodyAt);
      spans.push([m.index, close < 0 ? end : close]);
      continue;
    }
    // An expression body ends at the bracket that closes around the arrow.
    const closes = bodyAt < 0 ? [] : [')', ']', '}'].map((c) => scanCode(src, bodyAt, [c]));
    const close = Math.min(...closes.filter((c) => c >= 0));
    spans.push([m.index, Number.isFinite(close) ? close : end]);
  }
  return spans;
}

/**
 * Whether the call that opens at `open` is followed by a method chain that holds
 * `.hideHelp()`, or undefined when the walk cannot read the chain. A regex
 * literal can do that: `.replace(/"/g,"")` reads as an open string.
 */
function chainHidesHelp(src: string, open: number): boolean | undefined {
  let at = closeOf(src, open);
  if (at < 0) return undefined;
  for (;;) {
    CHAIN_METHOD.lastIndex = at;
    const m = CHAIN_METHOD.exec(src);
    if (!m) return false;
    const argsAt = at + m[0].length;
    const end = closeOf(src, argsAt - 1);
    if (end < 0) return undefined;
    if (m[1] === 'hideHelp' && HIDE_HELP_ARG.test(src.slice(argsAt, end - 1))) return true;
    at = end;
  }
}

/**
 * The earlier window rule, for a chain the walk cannot read: the `.hideHelp()` must
 * follow within 400 characters, with no other `new X(` between. It keeps the
 * result that rule gave before the walk existed.
 */
const WINDOW_HIDDEN =
  /new [A-Za-z_$][\w$]*\(\s*(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1(?:(?!new [A-Za-z_$][\w$]*\().){0,400}?\.hideHelp\(\)/sy;

/**
 * The index after the bracket that closes the one at `open`, or -1. Reads string
 * and template literals, so a bracket inside a description does not count. A regex
 * literal is not read. A quote in one opens a string, and a bracket in one moves
 * the depth, so the walk can fail or close at the wrong bracket. It never reads
 * past CHAIN_CALL_LIMIT.
 */
function closeOf(src: string, open: number): number {
  return scanCode(src, open, []);
}

/**
 * Reads code from `from` and returns the index after the bracket that empties
 * `stack` (its expected closers), or -1. An empty stack reads one bracketed span.
 * `['}']` reads to the end of the enclosing block.
 */
function scanCode(src: string, from: number, stack: string[]): number {
  const limit = Math.min(src.length, from + CHAIN_CALL_LIMIT);
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  // Expected closers. `\`` marks template text, and `\${` a code span inside it.
  for (let i = from; i < limit; i++) {
    const c = src[i] as string;
    const top = stack.at(-1);
    if (top === '`') {
      if (c === '\\') i++;
      else if (c === '`') stack.pop();
      else if (c === '$' && src[i + 1] === '{') {
        stack.push('${');
        i++;
      }
    } else if (c === '"' || c === "'") {
      for (i++; i < limit && src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if (c === '`') {
      stack.push('`');
    } else if (c in pairs) {
      stack.push(pairs[c] as string);
    } else if (c === ')' || c === ']' || c === '}') {
      if ((top === '${' ? '}' : top) !== c) return -1;
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * A commander option spec IN FULL: one or more `-x` / `--long` tokens (comma- or
 * space-separated, aliases optionally bracketed) and an optional `<arg>` / `[arg]`
 * placeholder — and nothing else.
 *
 * Anchored end to end, and that anchoring is the whole point. A look-back that
 * merely requires the literal to START with the flag admits any Error whose message
 * opens with a flag name — the bundle has `new lr("--configure-git: could not
 * restore hook stubs …")` and several like it, which is how a first attempt at this
 * fix published `--configure-git` and `--messaging-socket-path` as registered flags.
 * Prose after the flag is not spec syntax, so it is rejected here.
 *
 * The alias separator is a comma OR bare whitespace, because commander accepts
 * both (`"-d --debug"` is as valid as `"-d, --debug"`). 2.1.224 happens to use the
 * comma form everywhere, so this costs nothing today and stops a future style
 * change from silently dropping a flag.
 */
const OPTION_SPEC =
  /^-{1,2}[A-Za-z][A-Za-z0-9-]*(?:(?:\s*,\s*|\s+)\[?\s*-{1,2}[A-Za-z][A-Za-z0-9-]*\s*\]?)*(?:\s+[<[][^>\]]*[>\]])?$/;

/**
 * Every long-flag-shaped token, capitals INCLUDED, so a camelCase flag is seen
 * whole and can be rejected by the grammar rather than silently truncated at its
 * first capital. `--allowedTools, [--allowed-tools] <tools...>` must yield
 * `--allowedTools` (rejected, out of grammar) and `--allowed-tools` (kept) — never
 * the phantom `--allowed` a bare `/--[a-z][a-z0-9-]+/` scan produces by stopping at
 * the `T`. That phantom shipped with `--allowedTools`'s real description attached,
 * which made it look well-evidenced (scratch/parser-proto FINDINGS defect 2).
 */
const FLAG_TOKEN = /--[A-Za-z][A-Za-z0-9-]*/g;
/** The lane's flag grammar — lowercase, at least two chars. Shared with the other
 * lanes, so a binary find coalesces instead of forking a divergent symbol. */
const FLAG_GRAMMAR = /^--[a-z][a-z0-9-]+$/;

/** `process.env.NAME` and `process.env["NAME"]` — the positive signal for env. */
const ENV_ACCESS: readonly RegExp[] = [
  /process\.env\.([A-Z][A-Z0-9_]+)/g,
  /process\.env\[\s*["'`]([A-Z][A-Z0-9_]+)["'`]/g,
];

/**
 * Accessor-map getter entry `{ …, NAME:()=>fn, … }` — CC exposes many env vars
 * through a generated getter map rather than reading `process.env.NAME` inline.
 * Anchored to an object-key position (`{`/`,` before the name) so it can't match
 * mid-identifier. The value is a zero-arg arrow; what follows is unconstrained
 * (`()=>x` or `()=>{…}`).
 */
const ENV_ACCESSOR = /[{,]\s*([A-Z][A-Z0-9_]{2,}):\s*\(\)\s*=>/g;

/** Command-registry object marker: `type:"local"|"prompt"|"local-jsx"`. */
const COMMAND_TYPE = /type:\s*["'`](?:local|prompt|local-jsx)["'`]/g;
/** Command name — the SAME grammar as the changelog/docs lanes
 * (`[a-z][a-z0-9-]+`, no `:`), so a binary find coalesces with the other lanes
 * instead of forking a divergent `/ns:cmd` symbol. A namespaced name won't
 * match here (skipped, not truncated). Non-global: we take the first in-object
 * match. */
const COMMAND_NAME = /name:\s*["'`]([a-z][a-z0-9-]+)["'`]/;
// Delimiter-aware: capture the opening quote (group 1) and allow the OTHER quote
// chars inside (a `"..."` description may contain an apostrophe), stopping only at
// the matching delimiter. The literal body is group 2. A plain `[^"'`]` class here
// truncated e.g. "Don't …" at the apostrophe.
const COMMAND_DESC = /description:\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/;

/**
 * The SECOND command registry — skills and slash-menu commands. These register as
 * `FACTORY({name:"x", menuDescription|whenToUse, …})`; the minified factory name
 * varies every release, so we key on the object SHAPE: a `name:` literal (same
 * slash-less grammar as COMMAND_NAME) co-located with a `menuDescription:` or
 * `whenToUse:` marker, or with a true `userInvocable` (`!0` or `true`). A bundled skill the user can call
 * by name sets that flag, and some have no other marker: 2.1.111 registers
 * `{name:"less-permission-prompts",description:"…",userInvocable:!0,…}`. The false
 * form `userInvocable:!1` is a skill the user cannot invoke, so it is not a marker.
 * A true `rowFromHost` is a marker too. Only the skill factory reads that field
 * (`isHidden:e.rowFromHost||…`), and 2.1.337 describes `/motion` with it alone:
 * `m={name:"motion",…,description:"…",rowFromHost:!0}`.
 * The built-in `type:`-tagged registry never carries those
 * markers, so extractCommands misses this whole class (e.g. /loop, /schedule,
 * /claude-in-chrome, /dream). We deliberately do NOT key on `aliases:` — that also
 * matches bundled highlight.js language grammars
 * (`{name:"crmsh",aliases:["crm","pcmk"],keywords:…}`), which are not commands.
 * An `aliases:` list is read only from the window an accepted entry already uses.
 */
const SKILL_NAME = /name:\s*["'`]([a-z][a-z0-9-]+)["'`]/g;
const SKILL_MARKER =
  /(?:menuDescription|whenToUse):|(?:userInvocable|rowFromHost):\s*(?:!0|true)(?![\w$])/;
/** How far past a `name:` to look for the marker/description — one object's worth. */
const SKILL_FWD = 400;
/** Cap on how far past a skill's `name:` to look for its object's closing brace,
 * when reading its aliases. A long `whenToUse:` string can push the brace past
 * SKILL_FWD; the depth-aware scan stops at the brace well before this cap. */
const SKILL_OBJECT_FWD = 4000;
/** Description sources, in priority order: the slash-menu string, a plain
 * `description:` literal, then a `get description(){return"…"}` accessor. (`\b`
 * before `description` keeps the plain matcher from matching `menuDescription`.) */
const SKILL_MENU_DESC = /menuDescription:\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/;
const SKILL_PLAIN_DESC = /\bdescription:\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/;
const SKILL_GET_DESC = /get description\(\)\s*\{\s*return\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/;

/**
 * Cleans a captured description literal (`raw`) for storage, given its opening
 * `delimiter`. Returns `undefined` for a runtime TEMPLATE literal — a BACKTICK
 * string containing `${…}` interpolation, whose value depends on a variable whose
 * MINIFIED name churns every release (captured as garbage like `Submit feedback
 * about ${K4}` or the truncated `Effort level … (${UV.join(`); a version
 * contributing no description is strictly better. A plain `"`/`'` string that
 * merely contains the text `${` is a static literal and is KEPT. Otherwise
 * unescapes the JS string escapes in a SINGLE left-to-right pass, so an escaped
 * backslash (`\\`) consumes the next char before `\n`/`\t`/`\uXXXX` can misfire on
 * it (`"C:\\new"` stays `C:\new`, not `C:` + newline + `ew`).
 */
function cleanDescription(
  raw: string | undefined,
  delimiter: string | undefined
): string | undefined {
  if (raw === undefined) return undefined;
  if (delimiter === '`' && raw.includes('${')) return undefined;
  const ESCAPES: Record<string, string> = {
    n: '\n',
    t: '\t',
    r: '',
    b: '\b',
    f: '\f',
    v: '\v',
    '0': '\0',
  };
  return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/gs, (_m, e: string) =>
    e[0] === 'u' ? String.fromCharCode(parseInt(e.slice(1), 16)) : (ESCAPES[e] ?? e)
  );
}

/** Env vars whose existence we assert from the bundle, keyed by access syntax. */
export function extractEnvVars(src: string): Map<string, string> {
  const out = new Map<string, string>(); // symbol -> category
  for (const pattern of ENV_ACCESS) {
    for (const m of src.matchAll(pattern)) {
      const name = m[1];
      if (!name || SYMBOL_DENYLIST.has(name)) continue;
      out.set(name, categorize(name, 'env_var'));
    }
  }
  return out;
}

/**
 * Env vars CC reads through an accessor-map getter (`NAME:()=>…`). Admitted only
 * on a positive first-party signal — the getter map also holds unrelated ALL-CAPS
 * constants (~43% of raw matches: `NEVER`, `BROWSER_TOOLS`,
 * `NUMBER_FORMAT_RANGES`, …), and the getter body (a minified ref) does not
 * itself prove a `process.env` read.
 *
 * The signal is `isAccessorEvidenceEnv`: the CLAUDE_/ANTHROPIC_ convention, or a
 * name on PROMOTE_CC_ENV, whose audit states it is one of Claude Code's own
 * feature toggles that merely skips the convention. Previously only the prefix
 * counted, so an already-audited var was dropped here — and when its inline
 * `process.env` read disappeared the symbol vanished from extraction and the lane
 * recorded a REMOVAL. That is how EMBEDDED_SEARCH_TOOLS, ENABLE_LSP_TOOL and
 * ENABLE_SESSION_PERSISTENCE came to carry removed_in while sitting in the tip
 * binary as `NAME:()=>ref`.
 *
 * Deliberately NOT the publication predicate, which is wider. See
 * isAccessorEvidenceEnv for why NEEDS_REVIEW_ENV cannot serve as evidence here.
 *
 * THE MAP MUST ALSO BE AN ENV MAP. The getter shape is the export map of any
 * bundled module (`Tr(x,{NAME:()=>ref,…})`), and the real env map is one of them,
 * so the shape cannot tell them apart. What it holds can. An entry counts only when
 * another key of the same object is in `proven`, the names that a read already
 * proves in this release. The env map is full of such names (`DISABLE_TELEMETRY`,
 * `CLAUDE_CODE_USE_BEDROCK`); the OAuth scope constants, the agents-md
 * `CLAUDE_NAMES` table and the skill modules hold none, and every name the
 * ungated rule ever found in the archive came from one of those.
 */
export function extractAccessorEnvVars(
  src: string,
  proven: ReadonlySet<string>
): Map<string, string> {
  const out = new Map<string, string>(); // symbol -> category
  const envMap = new Map<number, boolean>(); // object start -> holds a proven name
  for (const m of src.matchAll(ENV_ACCESSOR)) {
    const name = m[1];
    if (!name || SYMBOL_DENYLIST.has(name)) continue;
    const category = categorize(name, 'env_var');
    if (!isAccessorEvidenceEnv(name, category)) continue;
    // The match starts on the `{` or `,` before the key; scan from just after it.
    const at = (m.index as number) + 1;
    const open = objectOpenFrom(src, at, at - ACCESSOR_MAP_SPAN);
    let isEnvMap = envMap.get(open);
    if (isEnvMap === undefined) {
      // From the brace itself, so the first key keeps the `{` the pattern needs.
      const object = src.slice(open - 1, objectCloseFrom(src, open, open + ACCESSOR_MAP_SPAN));
      isEnvMap = [...object.matchAll(ENV_ACCESSOR)].some((k) => proven.has(k[1] as string));
      envMap.set(open, isEnvMap);
    }
    if (isEnvMap) out.set(name, category);
  }
  return out;
}

/** How far around an accessor entry to look for its map's braces: the 2.1.314 env map is ~13 KB. */
const ACCESSOR_MAP_SPAN = 40_000;

/**
 * From an opening bracket at `open`, the index of its match — tracking (), [], {}
 * depth and skipping string literals. A backtick runs to the next unescaped
 * backtick; a nested template (`` `a${`b`}c` ``) is therefore mis-scanned. Regex
 * literals are NOT recognised either, so a bracket-bearing literal like `/[)}]/`
 * inside a scanned span can bail or over-run. Both are vanishingly rare in the
 * call- and parameter-lists this reads, and the worst either does is misalign one
 * call's argument indices — which the uniqueness guard and the first-party name
 * gate keep from asserting a spurious symbol. -1 if unmatched.
 */
function matchBracket(src: string, open: number): number {
  const close: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [close[src[open] as string] as string];
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i] as string;
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === c) break;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') stack.push(close[c] as string);
    else if (c === ')' || c === ']' || c === '}') {
      if (stack[stack.length - 1] !== c) return -1;
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/**
 * Words after which a `/` starts a regex literal, although they look like values.
 * `of` is left out: minified code uses it as a variable name (2.1.312 has
 * `${of/1000}`), and a regex after `for(x of` is far rarer.
 */
const REGEX_AFTER_WORD: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'case',
  'do',
  'else',
  'in',
  'void',
  'delete',
  'instanceof',
  'throw',
  'new',
  'yield',
  'await',
]);

/**
 * matchBracket that also skips comments and regex literals. A quote or bracket
 * inside `/["']/g` or `/* don't *\/` ends matchBracket's extent early, and the
 * param env lane then loses every read in that function. This is a heuristic
 * tokenizer, and some code that matchBracket reads right it reads wrong (a regex
 * holding `/` right after a block's `}`), so extractParamEnvVars uses it only as a
 * fallback, for a function that matchBracket could not resolve.
 *
 * A `/` opens a regex unless the previous TOKEN ends a value: an identifier that
 * is not a keyword such as `return`, a property name after `.` (`b.return/2`), a
 * number, a string, a regex, `)`, `]`, `}` or a postfix `++`/`--`. The scan tracks
 * that token as it moves forward, so text in a comment never counts. A regex after a block's `}` or after `if(…)` still reads as
 * division. A backtick runs to the next unescaped backtick, so a nested template
 * (`` `a${`b`}c` ``) is still mis-scanned. The worst a wrong extent does is
 * misalign one call's argument indices or leave text that does not parse, and the
 * uniqueness guard, the parse check and the first-party name gate keep either from
 * asserting a spurious symbol. -1 if unmatched.
 */
/** A character of an identifier or a number, non-ASCII letters included. */
const WORD_CHAR = /[\p{ID_Continue}$]/u;

function matchBracketLexed(src: string, open: number): number {
  const close: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [close[src[open] as string] as string];
  let afterValue = false;
  // A word after `.` is a property name, so even `return` there is a value.
  let afterDot = false;
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i] as string;
    if (/\s/.test(c)) continue;
    const dot = afterDot;
    afterDot = false;
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === c) break;
      }
      afterValue = true;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (c === '/' && !afterValue) {
      let inClass = false;
      for (i++; i < src.length; i++) {
        const r = src[i];
        if (r === '\\') i++;
        else if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        else if (r === '\n') return -1;
      }
      afterValue = true;
      continue;
    }
    if (WORD_CHAR.test(c)) {
      let j = i;
      while (j < src.length && WORD_CHAR.test(src[j] as string)) j++;
      afterValue = dot || !REGEX_AFTER_WORD.has(src.slice(i, j));
      i = j - 1;
      continue;
    }
    // A postfix `++`/`--` leaves a value, and a prefix one is followed by its operand.
    if ((c === '+' || c === '-') && src[i + 1] === c) {
      i++;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      stack.push(close[c] as string);
      afterValue = false;
    } else if (c === ')' || c === ']' || c === '}') {
      if (stack[stack.length - 1] !== c) return -1;
      stack.pop();
      if (stack.length === 0) return i;
      afterValue = true;
    } else {
      afterValue = false;
      // Only a single dot is property access: a word after the `...` of a spread is
      // an operand (`[...await /re/.exec(s)]`), and `?.` ends with a single dot.
      afterDot = c === '.' && src[i - 1] !== '.' && src[i + 1] !== '.';
    }
  }
  return -1;
}

/** Split a bracket interior on TOP-LEVEL commas (same nesting/string rules). */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < s.length; i++) {
        if (s[i] === '\\') i++;
        else if (s[i] === c) break;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

/**
 * `process.env` as the global object — at a token boundary or a `...` spread
 * (`{...process.env}`), but NOT a member access on either side: `foo.process.env`
 * (a leading dot) or `process.env.HOME` (a trailing dot, a scalar value read, not
 * the object), and not `process.envX`.
 */
const PROCESS_ENV_ARG = /(?:^|\.\.\.|[^.\w$])process\.env(?![.\w$])/;

/**
 * The bound name of a parameter, and whether it is defaulted to `process.env`.
 * Handles a plain identifier (`e`), a default (`e=…`), and a destructure default
 * (`{env:n=process.env}` → `n`). Null for a param this reader cannot name (a bare
 * destructure, a rest element).
 */
function paramBinding(p: string): { name: string; envDefault: boolean } | null {
  const t = p.trim();
  const def = /([A-Za-z_$][\w$]*)\s*=\s*process\.env(?![.\w$])/.exec(t);
  if (def) return { name: def[1] as string, envDefault: true };
  const id = /^([A-Za-z_$][\w$]*)\s*(?:=|$)/.exec(t);
  return id ? { name: id[1] as string, envDefault: false } : null;
}

/**
 * The full text of the function whose `function` keyword is at `start` and
 * whose parameter list opens at `paramOpen`, or `undefined` when its extent
 * cannot be matched.
 */
function functionText(
  src: string,
  start: number,
  paramOpen: number,
  scan: (src: string, open: number) => number = matchBracket
): string | undefined {
  const paramEnd = scan(src, paramOpen);
  if (paramEnd < 0) return undefined;
  let bodyOpen = paramEnd + 1;
  while (bodyOpen < src.length && /\s/.test(src[bodyOpen] as string)) bodyOpen++;
  if (src[bodyOpen] !== '{') return undefined;
  const bodyEnd = scan(src, bodyOpen);
  return bodyEnd < 0 ? undefined : src.slice(start, bodyEnd + 1);
}

/** An ESTree node as oxc-parser emits it. */
interface AstNode {
  type: string;
  start: number;
  [key: string]: unknown;
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string';

/** True when the binding pattern `pattern` declares `name`. */
function patternBinds(pattern: unknown, name: string): boolean {
  if (!isNode(pattern)) return false;
  switch (pattern.type) {
    case 'Identifier':
      return pattern.name === name;
    case 'AssignmentPattern':
      return patternBinds(pattern.left, name);
    case 'RestElement':
      return patternBinds(pattern.argument, name);
    case 'ArrayPattern':
      return (pattern.elements as unknown[]).some((el) => patternBinds(el, name));
    case 'ObjectPattern':
      return (pattern.properties as AstNode[]).some((prop) =>
        patternBinds(prop.type === 'RestElement' ? prop.argument : prop.value, name)
      );
    case 'VariableDeclaration':
      return (pattern.declarations as AstNode[]).some((d) => patternBinds(d.id, name));
    /* v8 ignore next 2 -- a binding pattern in a parameter, catch or declaration is always one of the types above */
    default:
      return false;
  }
}

const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

/**
 * True when a function body declares `name` with `var` or a function declaration.
 * The search stops at a nested function and at a class static block, because
 * each is its own `var` scope.
 */
function hoistsName(node: unknown, name: string): boolean {
  if (Array.isArray(node)) return node.some((n) => hoistsName(n, name));
  if (!isNode(node)) return false;
  if (FUNCTION_TYPES.has(node.type))
    return node.type === 'FunctionDeclaration' && patternBinds(node.id, name);
  if (node.type === 'StaticBlock') return false;
  if (node.type === 'VariableDeclaration' && node.kind === 'var' && patternBinds(node, name))
    return true;
  return Object.entries(node).some(
    ([key, value]) => key !== 'type' && typeof value === 'object' && hoistsName(value, name)
  );
}

/** True when a block's own statements declare `name` lexically. */
function blockBinds(statements: unknown, name: string): boolean {
  return (statements as AstNode[]).some(
    (st) =>
      (st.type === 'VariableDeclaration' && st.kind !== 'var' && patternBinds(st, name)) ||
      ((st.type === 'ClassDeclaration' || st.type === 'FunctionDeclaration') &&
        patternBinds(st.id, name))
  );
}

/**
 * The offsets in `fnText`, a whole `function …(…){…}`, of every identifier `name`
 * that refers to the function's own parameter. Minified code reuses short names,
 * so a nested function, arrow, `catch` or block that binds `name` again hides it
 * for exactly its own extent. oxc-parser resolves this, because the regular
 * expressions it replaces got property keys, default values and arrow bodies wrong.
 *
 * Returns undefined when the text does not parse, and the caller then takes no
 * read from it: text that cannot be resolved proves nothing. Bun's own syntax
 * still fails here: supports-color's `getColorDepth` carries `@undefined`. Its only
 * read is `FORCE_COLOR`, which the first-party gate drops anyway.
 */
function outerParamRefs(fnText: string, name: string, index?: number): Set<number> | undefined {
  const parse = (text: string) =>
    parseSync('fn.js', `(${text})`) as unknown as {
      program: { body: AstNode[] };
      errors: unknown[];
    };
  // The text starts at `function`, so an async function has lost its `async`, and
  // `await` in it does not parse. Retry with the keyword back: `await` is valid
  // only in an async function, so whatever spelled it before is irrelevant.
  let shift = 0;
  let parsed = parse(fnText);
  if (parsed.errors.length > 0) {
    shift = 'async '.length;
    parsed = parse(`async ${fnText}`);
  }
  const statement = parsed.program.body[0];
  // oxc keeps the wrapping parentheses as a ParenthesizedExpression node.
  const wrapped = isNode(statement) ? statement.expression : undefined;
  const fn = isNode(wrapped) ? wrapped.expression : undefined;
  if (parsed.errors.length > 0 || !isNode(fn) || !FUNCTION_TYPES.has(fn.type)) return undefined;
  // The name must be one of this function's own parameters. A name taken from a
  // default nested inside a parameter is some other binding. With `index`, it must
  // be that parameter: a call binds process.env by position, and a split that
  // miscounts (the brackets of `/[)]/`) would otherwise bind the wrong one.
  const params = fn.params as unknown[];
  if (
    index === undefined
      ? !params.some((p) => patternBinds(p, name))
      : !patternBinds(params[index], name)
  )
    return undefined;
  const refs = new Set<number>();
  const walk = (node: unknown, hidden: boolean): void => {
    if (Array.isArray(node)) {
      for (const n of node) walk(n, hidden);
      return;
    }
    if (!isNode(node)) return;
    switch (node.type) {
      case 'Identifier':
        // The wrapping `(` shifts every offset by one, and an `async ` prefix by `shift`.
        if (!hidden && node.name === name) refs.add(node.start - 1 - shift);
        return;
      case 'MemberExpression':
        walk(node.object, hidden);
        if (node.computed) walk(node.property, hidden);
        return;
      case 'Property':
        if (node.computed) walk(node.key, hidden);
        walk(node.value, hidden);
        return;
      case 'CatchClause':
        walk(node.body, hidden || patternBinds(node.param, name));
        return;
      case 'BlockStatement':
        walk(node.body, hidden || blockBinds(node.body, name));
        return;
      case 'SwitchStatement': {
        // All cases share one lexical scope, which the discriminant is outside of.
        walk(node.discriminant, hidden);
        const statements = (node.cases as AstNode[]).flatMap((c) => c.consequent as AstNode[]);
        const inner = hidden || blockBinds(statements, name);
        for (const c of node.cases as AstNode[]) {
          walk(c.test, inner);
          walk(c.consequent, inner);
        }
        return;
      }
      case 'ClassExpression':
        // A named class expression binds its name over the whole class.
        for (const [key, value] of Object.entries(node))
          if (key !== 'type') walk(value, hidden || patternBinds(node.id, name));
        return;
      case 'StaticBlock':
        // A static block is a var scope as well as a block.
        walk(node.body, hidden || blockBinds(node.body, name) || hoistsName(node.body, name));
        return;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const decl = node.type === 'ForStatement' ? node.init : node.left;
        const binds = isNode(decl) && decl.type === 'VariableDeclaration' && decl.kind !== 'var';
        const inner = hidden || (binds && patternBinds(decl, name));
        for (const [key, value] of Object.entries(node)) if (key !== 'type') walk(value, inner);
        return;
      }
    }
    if (FUNCTION_TYPES.has(node.type) && node !== fn) {
      // Defaults run before the body exists, so a `var` in the body hides the
      // name only in the body.
      const inParams =
        hidden ||
        (node.type === 'FunctionExpression' && patternBinds(node.id, name)) ||
        (node.params as unknown[]).some((p) => patternBinds(p, name));
      walk(node.params, inParams);
      walk(node.body, inParams || hoistsName(node.body, name));
      return;
    }
    if (node === fn) {
      walk(node.params, hidden);
      walk(node.body, hidden);
      return;
    }
    for (const [key, value] of Object.entries(node)) if (key !== 'type') walk(value, hidden);
  };
  walk(fn, false);
  return refs;
}

/**
 * Env vars read through a PARAMETER bound to `process.env` — the reads the inline
 * `process.env.NAME` patterns miss. Two proven bindings:
 *
 *   1. Call form — `f(process.env)` / `f({...process.env})` where `f`'s body reads
 *      `param.NAME`. The process.env argument's POSITION is matched to the
 *      parameter's position, so `f("linux",process.env)` binds the second param.
 *      Trusted ONLY when every `function NAME(` definition of the callee has the
 *      same text (a bundle embedded twice repeats each function verbatim): a
 *      minified name reused for two different functions is ambiguous — a call
 *      to one must not bind `process.env` onto the other's param — so it is
 *      dropped rather than risk a wrong provenance. Note Pass 1 also captures the
 *      trailing name of a METHOD call (`x.f(process.env)` records `f`), so a method
 *      call can supply the argument position that binds a same-named free function's
 *      param; the first-party name gate below is the backstop, since a real false
 *      positive would need a CLAUDE_/ANTHROPIC_-named property read off a non-env
 *      object.
 *   2. Default-param — `function(...,{env:n=process.env}){ n.NAME }` (or a plain
 *      `n=process.env` default). Its evidence is local; no call site needed, and
 *      the uniqueness rule does not apply.
 *
 * A name is admitted only when `isAccessorEvidenceEnv` rates it first-party (the
 * CLAUDE_/ANTHROPIC_ convention the accessor-map path also uses), so a caller that
 * passes `process.env` down cannot make this publish an OS or third-party var. A
 * `param.NAME =` WRITE is skipped — that is Claude Code SETTING an env var for a
 * child process, not reading one it is given. A read whose `param` resolves to a
 * nested binding of the same name is skipped (outerParamRefs): minified code
 * reuses short names, so `e` there is a different value.
 */
export function extractParamEnvVars(src: string, chunks?: readonly string[]): Map<string, string> {
  const out = paramEnvVarsIn(src);
  // From 2.1.242 each chunk minifies its own names, so a short name like `jE` is
  // often declared again in another chunk and fails the uniqueness rule across the
  // whole bundle. Each chunk is read on its own as well, where the name can be
  // unique. A call to an IMPORTED function is carried to the chunk that exports it:
  // 2.1.314 defines `i9t` in one chunk and calls `i9t(process.env)` in another.
  // Additive: the flat read above is kept as it was, so nothing it finds is lost.
  if (chunks && chunks.length > 1) {
    const local = chunks.map(envArgPositions);
    const links = moduleLinks(chunks);
    const merged = local.map((m) => new Map([...m].map(([k, v]) => [k, new Set(v)])));
    chunks.forEach((_, i) => {
      for (const [callee, positions] of local[i] as Map<string, Set<number>>) {
        const target = links.resolve(i, callee);
        if (!target || !onlyCalled(chunks[i] as string, callee)) continue;
        const into = merged[target.chunk] as Map<string, Set<number>>;
        const set = into.get(target.local) ?? new Set<number>();
        for (const p of positions) set.add(p);
        into.set(target.local, set);
      }
    });
    chunks.forEach((chunk, i) => {
      for (const [name, category] of paramEnvVarsIn(chunk, merged[i])) out.set(name, category);
    });
  }
  return out;
}

/**
 * True when every use of `name` in `chunk`, outside its import lists, is a call
 * `name(…)`. A text scan cannot see scopes, so this is how a call is known to reach
 * the import: a parameter, a declaration or any other use of the same spelling
 * (`function run(g){g(process.env)}`) could be a different variable, and then
 * nothing is transferred.
 */
function onlyCalled(chunk: string, name: string): boolean {
  const lists = [...chunk.matchAll(IMPORT_LIST)].map((m) => [
    m.index as number,
    (m.index as number) + m[0].length,
  ]);
  const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const m of chunk.matchAll(new RegExp(`(?<![\\w$.])${safe}(?![\\w$])`, 'g'))) {
    const at = m.index as number;
    if (lists.some(([from, to]) => at >= (from as number) && at < (to as number))) continue;
    if (chunk[at + name.length] !== '(') return false;
    if (/\bfunction\s*\*?\s*$/.test(chunk.slice(Math.max(0, at - 12), at))) return false;
  }
  return true;
}

const IMPORT_LIST = /\bimport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
const EXPORT_LIST = /\bexport\s*\{([^}]*)\}(?!\s*from\b)/g;
const SPECIFIER = /^\s*([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/;

/**
 * The code-split import graph, read from each chunk's `import{a as b}from"m"` and
 * `export{a as b}` lists. A module path names no chunk, so it resolves only when
 * exactly one chunk exports every name imported from it: the fingerprint the
 * control lane uses. `resolve(i, local)` answers which chunk and local name an
 * imported `local` of chunk `i` is, or undefined when it is not an import or its
 * module cannot be identified.
 */
function moduleLinks(chunks: readonly string[]): {
  resolve: (chunk: number, local: string) => { chunk: number; local: string } | undefined;
} {
  const imports = chunks.map((chunk) => {
    const map = new Map<string, { source: string; name: string }>();
    for (const m of chunk.matchAll(IMPORT_LIST)) {
      for (const spec of (m[1] as string).split(',')) {
        const s = spec.match(SPECIFIER);
        if (s) map.set((s[2] ?? s[1]) as string, { source: m[2] as string, name: s[1] as string });
      }
    }
    return map;
  });
  const exports = chunks.map((chunk) => {
    const map = new Map<string, string>();
    for (const m of chunk.matchAll(EXPORT_LIST)) {
      for (const spec of (m[1] as string).split(',')) {
        const s = spec.match(SPECIFIER);
        if (s) map.set((s[2] ?? s[1]) as string, s[1] as string);
      }
    }
    return map;
  });
  const wanted = new Map<string, Set<string>>();
  for (const map of imports) {
    for (const { source, name } of map.values()) {
      const names = wanted.get(source) ?? new Set<string>();
      names.add(name);
      wanted.set(source, names);
    }
  }
  const owner = new Map<string, number>();
  for (const [source, names] of wanted) {
    const matches = exports.flatMap((e, i) => ([...names].every((n) => e.has(n)) ? [i] : []));
    if (matches.length === 1) owner.set(source, matches[0] as number);
  }
  return {
    resolve: (chunk, local) => {
      const binding = imports[chunk]?.get(local);
      const at = binding && owner.get(binding.source);
      if (binding === undefined || at === undefined) return undefined;
      // The owner was chosen because it exports every name imported from its path.
      return { chunk: at, local: (exports[at] as Map<string, string>).get(binding.name) as string };
    },
  };
}

/** extractParamEnvVars over one source text: a whole bundle, or one chunk. */
/** Pass 1 of the param lane: callee name -> argument positions that receive process.env. */
function envArgPositions(src: string): Map<string, Set<number>> {
  const envArg = new Map<string, Set<number>>();
  for (const m of src.matchAll(/\b([A-Za-z_$][\w$]*)\(/g)) {
    const open = (m.index as number) + m[0].length - 1;
    // The plain scan only. splitTopLevel below splits the arguments by the same
    // rules, so a call that only the lexed scan could bound would be split wrong,
    // and `f(/[)]/,process.env)` would bind process.env to the regex's position.
    const end = matchBracket(src, open);
    // Skip pathologically wide call spans (a whole minified IIFE body); an
    // env-passing call's argument list is far shorter, so this only drops noise.
    if (end < 0 || end - open > 4000) continue;
    splitTopLevel(src.slice(open + 1, end)).forEach((arg, i) => {
      if (PROCESS_ENV_ARG.test(arg)) {
        let s = envArg.get(m[1] as string);
        if (!s) envArg.set(m[1] as string, (s = new Set()));
        s.add(i);
      }
    });
  }
  return envArg;
}

/**
 * The param lane's reads in one source text, a whole bundle or one chunk. `envArg`
 * is pass 1's result, by default for this same text.
 */
function paramEnvVarsIn(
  src: string,
  envArg: Map<string, Set<number>> = envArgPositions(src)
): Map<string, string> {
  // Definitions per name — the call form trusts only a uniquely-defined callee.
  // Uniqueness is by TEXT, not by count: a compiled binary can embed the whole
  // CLI bundle twice (2.1.113 does), so the same function appears twice with the
  // same text. That is one function. Two different bodies under one name are a
  // reused minified name and stay ambiguous. A definition whose extent cannot be
  // matched counts as distinct, so it can only make a name ambiguous.
  const defTexts = new Map<string, Set<string>>();
  for (const m of src.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    const at = m.index as number;
    // The lexed scan only where the plain one fails: two copies that both fail
    // would otherwise count as two different definitions and lose the binding.
    const popen = at + m[0].length - 1;
    const text =
      functionText(src, at, popen) ?? functionText(src, at, popen, matchBracketLexed) ?? `\0${at}`;
    const texts = defTexts.get(m[1] as string);
    if (texts) texts.add(text);
    else defTexts.set(m[1] as string, new Set([text]));
  }
  // Pass 2: function definitions -> `param.NAME` reads where the param is env-bound.
  // Each function is read with matchBracket first. Only when that leaves an
  // env-bound function unresolved (no extent, or text that does not parse) is it
  // read again with matchBracketLexed, and the reads are combined. So this never
  // loses a read that matchBracket alone finds.
  const out = new Map<string, string>();
  for (const m of src.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(/g)) {
    const first = paramReadsIn(src, m, matchBracket, defTexts, envArg);
    const reads = first.resolved
      ? first.reads
      : new Map([
          ...first.reads,
          ...paramReadsIn(src, m, matchBracketLexed, defTexts, envArg).reads,
        ]);
    for (const [name, category] of reads) out.set(name, category);
  }
  return out;
}

/**
 * The env reads of one function definition `m` through its env-bound params, its
 * extent found with `scan`. `resolved` is false when an env-bound function could
 * not be read: `scan` found no extent, or its text did not parse.
 */
function paramReadsIn(
  src: string,
  m: RegExpMatchArray,
  scan: (src: string, open: number) => number,
  defTexts: ReadonlyMap<string, Set<string>>,
  envArg: ReadonlyMap<string, Set<number>>
): { reads: Map<string, string>; resolved: boolean } {
  const reads = new Map<string, string>();
  const fname = m[1];
  const popen = (m.index as number) + m[0].length - 1;
  const pend = scan(src, popen);
  if (pend < 0) return { reads, resolved: false };
  let bi = pend + 1;
  while (bi < src.length && /\s/.test(src[bi] as string)) bi++;
  // Valid code always has a body here, so its absence means the scan ended the
  // parameter list too early (`r=/\)/`). That is unresolved, not a function without reads.
  if (src[bi] !== '{') return { reads, resolved: false };
  const bend = scan(src, bi);
  if (bend < 0) return { reads, resolved: false };
  // The whole function, not only its body: a later parameter's default can read
  // an earlier one (`function f(n=process.env,t=n.CLAUDE_CODE_X){…}`).
  const fnText = src.slice(m.index as number, bend + 1);
  let resolved = true;
  splitTopLevel(src.slice(popen + 1, pend)).forEach((p, i) => {
    const bind = paramBinding(p);
    if (!bind || !/^[A-Za-z_$][\w$]*$/.test(bind.name)) return;
    const callBound =
      fname !== undefined &&
      defTexts.get(fname)?.size === 1 &&
      (envArg.get(fname)?.has(i) ?? false);
    if (!bind.envDefault && !callBound) return;
    // Parsed for every env-bound param, even with no read in sight: an extent cut
    // short can hide the read, and only the parse failure shows that it was cut.
    // A call binds by position, so the parser must agree on it. A default binds by name.
    const refs = outerParamRefs(fnText, bind.name, bind.envDefault ? undefined : i);
    if (!refs) {
      resolved = false;
      return;
    }
    // `param.NAME` reads only — a following `=` (not `==`/`===`) is a WRITE.
    // A `(?<![\w$])` lookbehind (not `\b`) anchors the whole param name: `\b`
    // fails before a `$`-only identifier (a common minifier name), which would
    // silently drop every read through it. `paramBinding` only ever yields
    // `[A-Za-z_$][\w$]*`, so `$` is the sole metachar it can contain, but escape
    // the full regex metaclass anyway — complete rather than input-dependent.
    const safeName = bind.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      '(?<![\\w$])' + safeName + '\\.([A-Z][A-Z0-9_]{2,})\\b(?!\\s*=(?!=))',
      'g'
    );
    for (const r of fnText.matchAll(re)) {
      if (!refs.has(r.index as number)) continue;
      const name = r[1] as string;
      if (SYMBOL_DENYLIST.has(name)) continue;
      const category = categorize(name, 'env_var');
      if (!isAccessorEvidenceEnv(name, category)) continue;
      reads.set(name, category);
    }
  });
  return { reads, resolved };
}

/** The text of an arrow reader up to its `process.env`, in the shapes the SDK has used. */
const ARROW_READER_HEAD =
  /(?<![\w$.])([A-Za-z_$][\w$]*)=\(?([A-Za-z_$][\w$]*)\)?=>(?:\{if\(typeof (?:globalThis\.)?process(?:<"u"|!=="undefined")\)return (?:globalThis\.)?)?$/;
/** How far back from `process.env` the arrow head can start. */
const ARROW_READER_LOOKBACK = 120;

/**
 * Env vars read through a NAME-taking helper: `function St(e){let n=process.env[e];…}`
 * called as `St("SELF_HOSTED_RUNNER_SIGKILL_GRACE_MS")`. The literal argument
 * reaches `process.env[param]`, so the call is the same proof as an inline
 * `process.env["NAME"]` read, and it carries the same evidence tag without a
 * first-party name gate. Publication keeps its own gate (isPublishableBinaryEnv).
 *
 * A helper is a `function NAME(p,…){…}` whose body reads `process.env[p]` for its
 * FIRST parameter, not as an assignment or `delete` target. The body must also be
 * flat: no nested function, arrow, class or `catch`, and no assignment or
 * declaration of the parameter. Minified code reuses short names, so in
 * `function f(e){return["HOME"].map(e=>process.env[e])}` the read is the inner
 * `e`, and only a flat body leaves one binding for the name. Each chunk is read in
 * its own scope, because from 2.1.242 every chunk minifies its own names: 2.1.301 has
 * three unrelated functions named `St`, and only one of them reads the env. A
 * call is trusted only when every definition of the name in that chunk has the
 * same text, the rule extractParamEnvVars uses.
 *
 * The bundled SDK writes the same helper as an arrow: a concise
 * `S=(e)=>process.env[e]?.trim()||void 0`, or a guarded
 * `U=(e)=>{if(typeof globalThis.process<"u")return globalThis.process.env?.[e]…`.
 * Older SDKs spell the guard `!=="undefined"` and can omit `globalThis`. The read
 * comes first in every shape, so it is the arrow's own parameter. An arrow name
 * counts only when the chunk assigns it exactly once.
 *
 * From 2.1.285 the SDK's helper and its callers can sit in different chunks. A call
 * through `import{jg as T}from"m"` counts when `m` resolves to the one chunk that
 * exports `jg`, that export is a reader there, and the calling chunk does not also
 * define or assign `T`. Chunks carry no file names, so `m` resolves by the names
 * imported from it. A re-export facade exports nothing of its own in that match, so
 * a call through one resolves to the one chunk that defines the export.
 */
export function extractNameReaderEnvVars(chunks: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const perChunk = chunks.map((chunk) => {
    const defTexts = new Map<string, Set<string>>();
    const readers = new Set<string>();
    for (const m of chunk.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
      const name = m[1] as string;
      const at = m.index as number;
      const popen = at + m[0].length - 1;
      const text = functionText(chunk, at, popen);
      const texts = defTexts.get(name) ?? new Set<string>();
      texts.add(text ?? `\0${at}`);
      defTexts.set(name, texts);
      if (text === undefined) continue;
      const pend = matchBracket(chunk, popen);
      const first = splitTopLevel(chunk.slice(popen + 1, pend))[0]?.trim();
      if (!first || !/^[A-Za-z_$][\w$]*$/.test(first)) continue;
      const body = text.slice(pend - at + 1);
      if (/\bfunction\b|=>|\bclass\b|\bcatch\b/.test(body)) continue;
      const safe = first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rebound = new RegExp(
        '(?<![\\w$.])' +
          safe +
          '\\s*(?:[-+*/%&|^]|\\*\\*|<<|>>>?|\\?\\?|&&|\\|\\|)?=(?!=)|' +
          '\\b(?:let|const|var)\\s+' +
          safe +
          '(?![\\w$])'
      );
      if (rebound.test(body)) continue;
      // A `delete` or an assignment target removes or sets the variable, never reads it.
      const read = new RegExp(
        '(?<![\\w$.])(?<!\\bdelete\\s+)process\\.env\\[\\s*' + safe + '\\s*\\](?!\\s*=(?!=))'
      );
      if (read.test(body)) readers.add(name);
    }
    for (const m of chunk.matchAll(/process\.env(?:\?\.)?\[([A-Za-z_$][\w$]*)\](?!\s*=(?!=))/g)) {
      const at = m.index as number;
      const head = chunk
        .slice(Math.max(0, at - ARROW_READER_LOOKBACK), at)
        .match(ARROW_READER_HEAD);
      if (!head || head[2] !== m[1]) continue;
      const name = head[1] as string;
      const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const bindings = chunk.match(new RegExp(`(?<![\\w$.])${safe}\\s*=(?![=>])`, 'g'));
      if (bindings?.length !== 1) continue;
      const texts = defTexts.get(name) ?? new Set<string>();
      texts.add(`\0arrow${at}`);
      defTexts.set(name, texts);
      readers.add(name);
    }
    return { defTexts, readers };
  });
  const isLocalReader = (index: number, name: string): boolean => {
    const { defTexts, readers } = perChunk[index]!;
    return readers.has(name) && defTexts.get(name)?.size === 1;
  };
  const graph = moduleGraph(chunks);
  const isImportedReader = (index: number, name: string): boolean => {
    const imported = graph.scopes[index]!.imports.get(name);
    if (!imported || perChunk[index]!.defTexts.has(name)) return false;
    const home = moduleOf(imported.source, graph);
    const local = home?.exports.get(imported.name);
    if (!home || local === undefined || !isLocalReader(home.index, local)) return false;
    const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return !new RegExp(`(?<![\\w$.])${safe}\\s*=(?![=>])`).test(chunks[index]!);
  };
  chunks.forEach((chunk, index) => {
    const verdicts = new Map<string, boolean>();
    for (const m of chunk.matchAll(
      /(?<![\w$.])([A-Za-z_$][\w$]*)\(\s*["'`]([A-Z][A-Z0-9_]{2,})["'`]\s*[,)]/g
    )) {
      const helper = m[1] as string;
      let reads = verdicts.get(helper);
      if (reads === undefined) {
        reads = isLocalReader(index, helper) || isImportedReader(index, helper);
        verdicts.set(helper, reads);
      }
      if (!reads) continue;
      const name = m[2] as string;
      if (SYMBOL_DENYLIST.has(name)) continue;
      out.set(name, categorize(name, 'env_var'));
    }
  });
  return out;
}

/**
 * Where each chunk sits in the flat text, in order. Every chunk is a slice of the
 * same artifact, so each one is found after the one before it. A chunk that is not
 * found means the two views disagree, and that throws rather than guessing which
 * text is code. Without chunks, the whole text is one range.
 */
function chunkRanges(src: string, chunks: readonly string[] | undefined): [number, number][] {
  if (!chunks) return [[0, src.length]];
  const ranges: [number, number][] = [];
  let from = 0;
  for (const chunk of chunks) {
    const at = src.indexOf(chunk, from);
    if (at < 0) throw new Error('extract-bundle: a chunk is not a slice of the artifact text');
    ranges.push([at, at + chunk.length]);
    from = at + chunk.length;
  }
  return ranges;
}

/**
 * Flags with positive own-evidence. Scans every `--flag` occurrence and keeps a
 * flag the first time an occurrence carries registration or argv evidence in the
 * preceding window — so a flag that appears once as a subprocess arg and once in
 * `.option(...)` is still (correctly) kept.
 */
export function extractFlags(
  src: string,
  chunks?: readonly string[],
  predicateOnly?: Set<string>,
  predicateLabel?: Set<string>
): Map<string, Evidence> {
  const out = new Map<string, Evidence>();
  // Flags some rule other than the predicate proves in this release.
  const otherProof = new Set<string>();
  // Flags whose label came from a predicate, with no registration or argv check.
  const fromPredicate = new Set<string>();
  // Option constructors first: a shared factory moves the `.addOption(` call away
  // from the spec, so the look-back below cannot see it (the 2.1.84 `--cowork`
  // refactor). Registration is also the stronger label, so it should win.
  for (const m of src.matchAll(FLAG_CTOR_SPEC)) {
    /* v8 ignore next -- FLAG_CTOR_SPEC group 2 is non-optional (it can match empty, never undefined); the ?? only narrows the TS type */
    const spec = m[2] ?? '';
    if (!OPTION_SPEC.test(spec)) continue;
    for (const flag of spec.match(FLAG_TOKEN) ?? []) {
      if (FLAG_GRAMMAR.test(flag)) {
        out.set(flag, 'registration');
        otherProof.add(flag);
      }
    }
  }
  // The look-back counts only inside the JavaScript chunks. A compiled release also
  // embeds files that are not Claude Code's code, such as a skill's helper script with
  // its own `process.argv.includes('--seq-floor')`. The scan stays over the flat text,
  // in its order, so the first occurrence and its label are what they were.
  const ranges = chunkRanges(src, chunks);
  const inChunk = (at: number) => ranges.some(([from, to]) => at >= from && at < to);
  for (const m of src.matchAll(FLAG_TOKEN)) {
    const flag = m[0];
    if (!FLAG_GRAMMAR.test(flag) || otherProof.has(flag) || m.index === undefined) continue;
    if (!inChunk(m.index)) continue;
    const before = src.slice(Math.max(0, m.index - FLAG_EVIDENCE_WINDOW), m.index);
    const own = FLAG_OWN_EVIDENCE.test(before);
    if (!own && !FLAG_PREDICATE.test(before)) continue;
    // The first occurrence with any evidence sets the label, as it always has.
    if (!out.has(flag)) {
      out.set(
        flag,
        /\.(?:option|requiredOption|addOption)\(/.test(before) ? 'registration' : 'argv'
      );
      if (!own) fromPredicate.add(flag);
    }
    if (own) {
      otherProof.add(flag);
      fromPredicate.delete(flag);
    }
  }
  // Last, and additive only: a switch-case label never relabels a flag the stronger
  // paths above already proved, it only reaches the hand-rolled parsers they cannot.
  for (const m of src.matchAll(FLAG_SWITCH_CASE)) {
    const flag = m[2];
    if (flag === undefined || !FLAG_GRAMMAR.test(flag)) continue;
    otherProof.add(flag);
    if (!out.has(flag)) out.set(flag, 'argv-switch');
  }
  for (const flag of out.keys()) if (!otherProof.has(flag)) predicateOnly?.add(flag);
  for (const flag of fromPredicate) predicateLabel?.add(flag);
  return out;
}

/**
 * A commander flag registration's `(flagSpec, description)` pair — ANCHORED to the
 * call so a bare array of flag strings (`["--verbose","--input-format"]`) can't be
 * mistaken for a spec/description. Matches `.option(...)` / `.addOption(...)` and
 * the minified Option constructor `new Z("--x","desc")` (incl. `.addOption(new Z(…))`).
 * The spec starts with a dash and carries the long flag; the description is the
 * next string argument.
 */
// Groups: 1 = spec delimiter, 2 = flag spec, 3 = desc delimiter, 4 = description.
const FLAG_SPEC_DESC =
  /(?:\.option|\.addOption|new [A-Za-z_$][\w$]*)\(\s*(["'`])(-{1,2}[A-Za-z](?:(?!\1)[^\\]|\\.)*)\1\s*,\s*(["'`])((?:(?!\3)[^\\]|\\.)*)\3/g;

/** One more `+"literal"` of a description written as a concatenation (`"a "+"b"`). */
const DESC_CONCAT_PART = /\s*\+\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/y;

/**
 * The whole description that starts at FLAG_SPEC_DESC's group 4: the literal plus
 * every `+"literal"` after it. A chain that goes on with anything else (`+x`) is
 * built at run time, so it has no static text: undefined, never the first piece.
 */
function concatDescription(src: string, m: RegExpMatchArray): string | undefined {
  let text = cleanDescription(m[4], m[3]);
  // A matchAll match always carries its index.
  let at = m.index! + m[0].length;
  for (;;) {
    DESC_CONCAT_PART.lastIndex = at;
    const part = DESC_CONCAT_PART.exec(src);
    if (!part) break;
    const piece = cleanDescription(part[2], part[1]);
    if (text === undefined || piece === undefined) return undefined;
    text += piece;
    at = DESC_CONCAT_PART.lastIndex;
  }
  return /^\s*\+/.test(src.slice(at, at + 16)) ? undefined : text;
}

/**
 * Descriptions for flags that already have own-evidence (`flags`). A flag NAME is
 * NOT unique across subcommands — `--all` is "Disable all enabled plugins" on
 * `plugin disable` AND "Purge state for every project" on `project purge`, and
 * minification reorders occurrences per release — so we collect the SET of distinct
 * descriptions each flag registers in THIS bundle and emit one only when the flag
 * is UNAMBIGUOUS (exactly one distinct description). Guards: intersect with `flags`;
 * drop template-literal / flag-looking captures. A genuine cross-VERSION reword
 * (one description per bundle) is preserved.
 *
 * Every in-grammar long token the spec declares gets the description, aliases
 * included — `"--allowedTools, [--allowed-tools] <tools...>"` describes
 * `--allowed-tools`. Reading only the spec's FIRST token both truncated
 * `--allowedTools` to the phantom `--allowed` and left the real alias undescribed.
 */
export function extractFlagDescriptions(
  src: string,
  flags: ReadonlySet<string>
): Map<string, string> {
  const seen = new Map<string, Set<string>>();
  // Flags with a registration whose text is built at run time. That text is
  // unknown, so it can differ from every static one: emit none for such a flag.
  const unknown = new Set<string>();
  for (const m of src.matchAll(FLAG_SPEC_DESC)) {
    const description = concatDescription(src, m);
    if (description === undefined) {
      for (const long of m[2]!.match(FLAG_TOKEN) ?? []) unknown.add(long);
      continue;
    }
    if (!description) continue;
    if (/^-{1,2}[a-z]/.test(description)) continue; // a flag, not a description
    // FLAG_SPEC_DESC group 2 is non-optional, so a match always populates it.
    // The ?? [] IS reachable: a short-only spec has no long token.
    for (const long of m[2]!.match(FLAG_TOKEN) ?? []) {
      if (!FLAG_GRAMMAR.test(long) || !flags.has(long)) continue;
      let set = seen.get(long);
      if (!set) seen.set(long, (set = new Set()));
      set.add(description);
    }
  }
  const out = new Map<string, string>();
  for (const [long, descs] of seen) {
    if (descs.size === 1 && !unknown.has(long)) out.set(long, [...descs][0] as string);
  }
  return out;
}

/**
 * Slash commands from the command registry. Each `type:` marker anchors an
 * object; its `name:` (required) and `description:` (optional) are read from that
 * object's fields. Field order varies: usually `{type:…,name:…,description:…}`,
 * but some objects are "type-last" — `{name:…,description:…,type:…}` (e.g. /vim,
 * /rewind, /doctor) — where the fields precede the marker. We read forward first
 * (up to this object's closing brace, capped); if no name is there, the object is
 * type-last, so we read backward to the previous object's closing brace (capped).
 * Each direction stops at an object boundary so an adjacent command can't bleed
 * in. Names are slash-less in source; we restore the `/`.
 */

/** Index of the object's own closing brace, scanning forward from inside it at
 * `from`; brace-depth-aware so inner `{…}` (block-body fields) don't end it
 * early. Returns `cap` (clamped to the source length) if no such brace is found. */
function objectCloseFrom(src: string, from: number, cap: number): number {
  const limit = Math.min(cap, src.length);
  let depth = 0;
  for (let i = from; i < limit; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return limit;
}

/** Index just inside the object's own opening brace, scanning backward from
 * inside it at `to`; brace-depth-aware. Returns `floor` (clamped to 0) if no
 * such brace is found. */
function objectOpenFrom(src: string, to: number, floor: number): number {
  const limit = Math.max(floor, 0);
  let depth = 0;
  for (let i = to - 1; i >= limit; i--) {
    const c = src[i];
    if (c === '}') depth++;
    else if (c === '{') {
      if (depth === 0) return i + 1;
      depth--;
    }
  }
  return limit;
}

export function extractCommands(
  src: string,
  aliasesOut?: Set<string>
): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>(); // "/name" -> description
  const aliases = new Set<string>();
  for (const anchor of src.matchAll(COMMAND_TYPE)) {
    const t = anchor.index;
    /* v8 ignore next -- a matchAll match always carries a defined .index; the guard only narrows the TS type */
    if (t === undefined) continue;

    // Forward: from the marker to this object's own closing brace (capped),
    // depth-aware so a block-body field (e.g. `isEnabled:()=>{…}`) before `name:`
    // doesn't cut the window at its inner `}`.
    const forward = src.slice(t, objectCloseFrom(src, t, t + COMMAND_FWD));
    let name = forward.match(COMMAND_NAME)?.[1];
    const fdm = forward.match(COMMAND_DESC);
    let desc = cleanDescription(fdm?.[2], fdm?.[1]);

    // No name after the marker → type-last object; read the fields before it,
    // back to this object's own opening brace (capped, depth-aware), so a
    // neighbour can't bleed in.
    if (!name) {
      const backStart = objectOpenFrom(src, t, t - COMMAND_BACK);
      const before = src.slice(backStart, t);
      name = before.match(COMMAND_NAME)?.[1];
      // Keep a forward-window description if the pre-type slice has none (a
      // "type-middle" object, `{name:…,type:…,description:…}`, has its name
      // before but its description after the marker).
      const bdm = before.match(COMMAND_DESC);
      desc = cleanDescription(bdm?.[2], bdm?.[1]) ?? desc;
    }

    if (!name) continue;
    const key = `/${name}`;
    // first definition wins, but let a later one fill in a missing description
    if (!out.has(key)) out.set(key, desc);
    else if (out.get(key) === undefined && desc) out.set(key, desc);

    // The same object's `aliases:[…]` are commands too (`/settings` opens
    // `/config`). Read only inside an object that already proved itself a command,
    // so the keybinding table's `{name:"cmd",aliases:["command",…]}` stays out. An
    // alias takes no description: the text describes the command it points at.
    const object = src.slice(
      objectOpenFrom(src, t, t - COMMAND_BACK),
      objectCloseFrom(src, t, t + COMMAND_FWD)
    );
    for (const alias of commandAliases(object)) aliases.add(`/${alias}`);
  }
  // A name another object registers wins over an alias of the same spelling.
  for (const alias of aliases) {
    if (out.has(alias)) continue;
    out.set(alias, undefined);
    aliasesOut?.add(alias);
  }
  return out;
}

/** A command object's `aliases:["a","b"]` list, entries in the COMMAND_NAME grammar. */
const COMMAND_ALIASES = /aliases:\s*\[([^\]]*)\]/;
const ALIAS_ENTRY = /["'`]([a-z][a-z0-9-]+)["'`]/g;

/** The alias names in one command object's text, or none when it lists no aliases. */
function commandAliases(object: string): string[] {
  const list = object.match(COMMAND_ALIASES)?.[1];
  if (list === undefined) return [];
  /* v8 ignore next -- ALIAS_ENTRY group 1 is non-optional and cannot match an empty string; the guard only narrows the TS type */
  return [...list.matchAll(ALIAS_ENTRY)].flatMap((m) => (m[1] ? [m[1]] : []));
}

/**
 * Skill/slash-menu commands from the SECOND registry (see SKILL_NAME). For each
 * `name:` literal we read a forward window bounded by the next `name:` (so an
 * adjacent object can't bleed in, capped at SKILL_FWD) and include it only when
 * the window carries a menuDescription/whenToUse marker. Names are slash-less in
 * source; we restore the `/`. First definition wins; a later one may fill in a
 * missing description.
 */
export function extractSkillCommands(
  src: string,
  aliasesOut?: Set<string>
): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>(); // "/name" -> description
  const aliases = new Set<string>();
  const anchors = [...src.matchAll(SKILL_NAME)];
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    /* v8 ignore next -- anchors[i] exists for every i < length and a matchAll match always carries a defined .index; the guard only narrows the TS types */
    if (!anchor || anchor.index === undefined) continue;
    const start = anchor.index;
    const bound = Math.min(anchors[i + 1]?.index ?? src.length, start + SKILL_FWD);
    const object = src.slice(start, bound);
    if (!SKILL_MARKER.test(object)) continue;
    const name = anchor[1];
    /* v8 ignore next -- SKILL_NAME group 1 is non-optional and its grammar cannot match an empty string; the guard only narrows the TS type */
    if (!name) continue;
    const key = `/${name}`;
    const mm = object.match(SKILL_MENU_DESC);
    const mp = object.match(SKILL_PLAIN_DESC);
    const mg = object.match(SKILL_GET_DESC);
    const desc =
      cleanDescription(mm?.[2], mm?.[1]) ??
      cleanDescription(mp?.[2], mp?.[1]) ??
      cleanDescription(mg?.[2], mg?.[1]);
    if (!out.has(key)) out.set(key, desc);
    else if (out.get(key) === undefined && desc) out.set(key, desc);
    // Aliases come from the entry's own object, not from the marker window: that
    // window ends at the next `name:`, so it can reach into a neighbour and it misses
    // an `aliases:` written before `name:`. Brace-depth-aware, as in extractCommands.
    const own = src.slice(
      objectOpenFrom(src, start, start - COMMAND_BACK),
      objectCloseFrom(src, start, start + SKILL_OBJECT_FWD)
    );
    for (const alias of commandAliases(own)) aliases.add(`/${alias}`);
  }
  for (const alias of aliases) {
    if (out.has(alias)) continue;
    out.set(alias, undefined);
    aliasesOut?.add(alias);
  }
  return out;
}

/**
 * Full extraction: every own-evidenced symbol, sorted by type then symbol.
 *
 * `scopeChunks` is the artifact split into its `// @bun @bytecode` chunks (one
 * element in the pre-2.1.242 single-bundle and npm eras). Two lanes read it and
 * every other lane reads the flat `src`, byte-for-byte as before. The switch-case
 * scope lane needs it because from 2.1.242 each subcommand parser lives in its
 * own chunk and scope containment cannot see across the code-split (see
 * scripts/argv-scopes.ts). The settings lane needs it because each chunk minifies
 * its own names, so a sub-schema factory can only be resolved inside the chunk
 * that binds it (see scripts/settings-schema.ts). Omitted, it defaults to `[src]`,
 * which reproduces the single-bundle behaviour for callers (and tests) that do
 * not have the bytes.
 */
export function extractBundleSymbols(src: string, scopeChunks?: readonly string[]): BundleSymbol[] {
  const symbols: BundleSymbol[] = [];
  const envReads = extractEnvVars(src);
  for (const [symbol, category] of envReads) {
    symbols.push({ symbol, type: 'env_var', category, evidence: 'process-env' });
  }
  // The typed registry (>= 2.1.160) is the only path that PROVES env-var-ness
  // structurally rather than inferring it from the name, so it outranks the
  // accessor-map guess. A direct `process.env.X` read still wins: it proves both
  // that the var exists and that this code reads it.
  const registry = extractRegistryEnvVars(src);
  for (const [symbol, declaredType] of registry) {
    if (envReads.has(symbol)) continue;
    symbols.push({
      symbol,
      type: 'env_var',
      category: categorize(symbol, 'env_var'),
      evidence: 'env-registry',
      declaredType,
    });
  }
  // Accessor-map getters fill in first-party env vars CC never reads inline, for
  // the eras and entries the registry does not cover.
  const accessor = extractAccessorEnvVars(src, new Set([...envReads.keys(), ...registry.keys()]));
  for (const [symbol, category] of accessor) {
    if (envReads.has(symbol) || registry.has(symbol)) continue;
    symbols.push({ symbol, type: 'env_var', category, evidence: 'accessor-map' });
  }
  // Env vars read through a parameter bound to `process.env` — same proof as an
  // inline `process.env.NAME` read (that is why they share the `process-env`
  // evidence tag), reached one call away. Additive: only names no earlier path
  // already proved.
  const paramReads = extractParamEnvVars(src, scopeChunks);
  for (const [symbol, category] of paramReads) {
    if (envReads.has(symbol) || registry.has(symbol) || accessor.has(symbol)) continue;
    symbols.push({ symbol, type: 'env_var', category, evidence: 'process-env' });
  }
  // Env vars read by name through a helper. Additive only, like the path above.
  for (const [symbol, category] of extractNameReaderEnvVars(scopeChunks ?? [src])) {
    if (envReads.has(symbol) || registry.has(symbol) || accessor.has(symbol)) continue;
    if (paramReads.has(symbol)) continue;
    symbols.push({ symbol, type: 'env_var', category, evidence: 'process-env' });
  }
  const predicateOnly = new Set<string>();
  const predicateLabel = new Set<string>();
  const flags = extractFlags(src, scopeChunks, predicateOnly, predicateLabel);
  const flagDescriptions = extractFlagDescriptions(src, new Set(flags.keys()));
  // Scope only attaches to `argv-switch` evidence. The stronger paths are already
  // top-level or already curated, and a flag they proved must not be narrowed by a
  // subcommand parser that happens to accept the same name.
  const switchScopes = extractSwitchCaseScopes(scopeChunks ?? src);
  const hiddenFlags = extractHiddenFlags(src);
  for (const [symbol, label] of flags) {
    const description = flagDescriptions.get(symbol);
    // A predicate label is not top-level proof when this release's switch-case
    // parsers give the flag a complete scope: the runner compares
    // `--proxy-authorization-command` in its own argv and dispatches it by `case`.
    // `--help` keeps its label, because the /plugin parser leaves its scope incomplete.
    const evidence: Evidence =
      predicateLabel.has(symbol) && switchScopes.has(symbol) ? 'argv-switch' : label;
    const scopes = evidence === 'argv-switch' ? switchScopes.get(symbol) : undefined;
    symbols.push({
      symbol,
      type: 'cli_flag',
      category: categorize(symbol, 'cli_flag'),
      evidence,
      ...(description ? { description } : {}),
      ...(scopes ? { scopes } : {}),
      ...(hiddenFlags.has(symbol) ? { hidden: true as const } : {}),
      ...(predicateOnly.has(symbol) ? { predicateOnly: true as const } : {}),
    });
  }
  // An alias is tagged apart from a registered name: the date of an alias is not
  // the date of a command that later takes the same name (see named_first_seen).
  const commandAliases = new Set<string>();
  const skillAliases = new Set<string>();
  const commands = extractCommands(src, commandAliases);
  for (const [symbol, description] of commands) {
    symbols.push({
      symbol,
      type: 'command',
      category: categorize(symbol, 'command'),
      evidence: commandAliases.has(symbol) ? 'command-alias' : 'command-registry',
      ...(description ? { description } : {}),
    });
  }
  // The skill/menu registry is separate. A dual-registered command keeps its
  // command-registry evidence — but if that entry had no description, let the
  // skill registry backfill one (its menuDescription may be the only one). Same
  // `/name` grammar, so these coalesce with the other lanes.
  for (const [symbol, description] of extractSkillCommands(src, skillAliases)) {
    if (commands.has(symbol)) {
      // Every key of `commands` was pushed into `symbols` as a command by the
      // loop just above, so the find always succeeds.
      const existing = symbols.find((s) => s.type === 'command' && s.symbol === symbol)!;
      if (commands.get(symbol) === undefined && description) {
        existing.description = description;
      }
      // Only an alias there, but a registered skill name here: the name is the evidence.
      if (existing.evidence === 'command-alias' && !skillAliases.has(symbol)) {
        existing.evidence = 'skill-registry';
      }
      continue;
    }
    symbols.push({
      symbol,
      type: 'command',
      category: categorize(symbol, 'command'),
      evidence: skillAliases.has(symbol) ? 'command-alias' : 'skill-registry',
      ...(description ? { description } : {}),
    });
  }
  // Settings keys from the embedded zod schema. This throws rather than
  // returning a partial set when the schema is present but unwalkable, and that
  // is deliberate: a shrunken key set is indistinguishable downstream from ~230
  // keys being deleted upstream. Failing the whole version is the safe answer.
  for (const key of extractSettingsKeys(scopeChunks ?? src)) {
    symbols.push({
      symbol: key.path,
      type: 'config_key',
      category: settingsKeyCategory(key.description),
      evidence: 'settings-schema',
      ...(key.description ? { description: key.description } : {}),
    });
  }
  return symbols.sort((a, b) => {
    if (a.type !== b.type) return a.type < b.type ? -1 : 1;
    if (a.symbol < b.symbol) return -1;
    /* v8 ignore next -- every producing loop dedupes, so no two symbols share (type, symbol) and equality cannot occur */
    if (a.symbol === b.symbol) return 0;
    return 1;
  });
}

/** The types whose removal the raw-text check can confirm, with each one's token shape. */
const TEXT_TOKEN: Readonly<Record<'env_var' | 'cli_flag' | 'command', RegExp>> = {
  env_var: /(?<![A-Za-z0-9_$])[A-Z][A-Z0-9_]+(?![A-Za-z0-9_$])/g,
  cli_flag: /(?<![A-Za-z0-9_-])--[a-z0-9][a-z0-9-]*(?![A-Za-z0-9_-])/g,
  // A command name appears quoted, as a `name:` or an alias, and publishes with a `/`.
  command: /["'`]([a-z][a-z0-9-]*)["'`]/g,
};

/**
 * The `type:symbol` keys of `candidates` that do not appear anywhere in `src` as a
 * whole token: a variable name not part of a longer one, a flag not the start of a
 * longer flag, a command name in quotes. A candidate is a name an earlier release
 * had that this release's extraction did not find. Being absent from the text too
 * is what tells a real removal from an extraction miss (see computeTextRemoval).
 * A candidate of another type, or whose name the token shape cannot express, is
 * never reported, so it never counts as absent.
 */
export function textAbsent(
  src: string,
  candidates: readonly { type: string; symbol: string }[]
): string[] {
  const tokens = new Map<string, Set<string>>();
  const tokensOf = (type: keyof typeof TEXT_TOKEN): Set<string> => {
    let set = tokens.get(type);
    if (!set) {
      set = new Set();
      for (const m of src.matchAll(TEXT_TOKEN[type]))
        set.add(type === 'command' ? `/${m[1] as string}` : m[0]);
      tokens.set(type, set);
    }
    return set;
  };
  const absent: string[] = [];
  for (const { type, symbol } of candidates) {
    if (!(type in TEXT_TOKEN)) continue;
    const shape = new RegExp(`^(?:${TEXT_TOKEN[type as keyof typeof TEXT_TOKEN].source})$`);
    const bare = type === 'command' ? `"${symbol.slice(1)}"` : symbol;
    if (!shape.test(bare)) continue;
    if (!tokensOf(type as keyof typeof TEXT_TOKEN).has(symbol)) absent.push(`${type}:${symbol}`);
  }
  return absent.sort();
}

/**
 * `symbols` plus an env_var symbol for each name that env-reads.ts proves read and
 * no text rule already proved. Additive only: a name already present keeps its own
 * evidence tag.
 */
export function withEnvReadVars(
  symbols: readonly BundleSymbol[],
  names: readonly string[]
): BundleSymbol[] {
  const known = new Set(symbols.filter((s) => s.type === 'env_var').map((s) => s.symbol));
  const added: BundleSymbol[] = [];
  for (const symbol of names) {
    if (known.has(symbol) || SYMBOL_DENYLIST.has(symbol)) continue;
    added.push({
      symbol,
      type: 'env_var',
      category: categorize(symbol, 'env_var'),
      evidence: 'process-env',
    });
  }
  return [...symbols, ...added];
}

/**
 * `symbols` plus an env_var symbol for each child-env name (see child-env.ts) that
 * no read-based rule already proved. Additive only: a read is the stronger proof,
 * so it keeps its own evidence tag.
 */
export function withChildEnvVars(
  symbols: readonly BundleSymbol[],
  names: readonly string[]
): BundleSymbol[] {
  const known = new Set(symbols.filter((s) => s.type === 'env_var').map((s) => s.symbol));
  const added: BundleSymbol[] = [];
  for (const symbol of names) {
    if (known.has(symbol) || SYMBOL_DENYLIST.has(symbol)) continue;
    added.push({
      symbol,
      type: 'env_var',
      category: categorize(symbol, 'env_var'),
      evidence: 'child-env',
    });
  }
  return [...symbols, ...added];
}

/**
 * `symbols` plus a command for each variable-named skill (see skill-lane.ts) that no
 * other rule already registered. Additive only: a command found by the literal
 * rules keeps its own evidence and description.
 */
export function withVariableSkills(
  symbols: readonly BundleSymbol[],
  skills: readonly VariableSkill[]
): BundleSymbol[] {
  const known = new Set(symbols.filter((s) => s.type === 'command').map((s) => s.symbol));
  const added: BundleSymbol[] = [];
  for (const { symbol, description, alias, registry } of skills) {
    if (known.has(symbol)) continue;
    added.push({
      symbol,
      type: 'command',
      category: categorize(symbol, 'command'),
      evidence: alias ? 'command-alias' : registry ? 'command-registry' : 'skill-registry',
      ...(description ? { description } : {}),
    });
  }
  return [...symbols, ...added];
}

/** A name the binary lane has seen, and the first release that had it. */
export interface WatchedName {
  type: string;
  symbol: string;
  first_seen: string;
}

/**
 * textAbsent for one release: the candidates are the watched names first seen in an
 * earlier release that `symbols`, this release's extraction, does not contain.
 */
export function textAbsentFor(
  src: string,
  version: string,
  symbols: readonly { type: string; symbol: string }[],
  watch: readonly WatchedName[]
): string[] {
  const found = new Set(symbols.map((s) => `${s.type}:${s.symbol}`));
  return textAbsent(
    src,
    watch.filter(
      (w) => compareVersionsAsc(w.first_seen, version) < 0 && !found.has(`${w.type}:${w.symbol}`)
    )
  );
}
