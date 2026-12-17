#!/usr/bin/env node
// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Changelog scraper for Claustodian.
 *
 * Reads `CHANGELOG.md` from anthropics/claude-code (either fetched from the
 * raw GitHub URL, or a local file passed via `--changelog`), extracts CLI
 * flags / commands / env vars mentioned in backticks, and builds a
 * cumulative per-version symbol snapshot: once a symbol is first observed in
 * some version, it carries forward into every later version's snapshot
 * (changelog entries only ever *introduce* symbols; they never remove them
 * from our knowledge, since we have no reliable "this was removed" signal
 * from prose alone).
 *
 * The docs lane is always read from the committed `data/docs.json` (produced by
 * `npm run fetch-docs` from the official docs pages) — it is not CLI-overridable,
 * so generated data can't attribute arbitrary local content to the docs lane.
 *
 * Usage:
 *   tsx scripts/scrape-changelog.ts [--changelog <path>] [--out <dir>] [--all]
 *
 *   --changelog <path>  Read the changelog from a local file instead of fetching
 *                       the official CHANGELOG.md. For in-process CLI tests only:
 *                       refused when --out is the committed "data" directory, so
 *                       the shipped dataset is always from the official fetch.
 *   --out <dir>         Output directory (default: "data")
 *   --all               Write every version's snapshot under <dir>/versions/,
 *                       plus <dir>/index.json and <dir>/latest.json. Without
 *                       this flag, only <dir>/index.json and <dir>/latest.json
 *                       are written (the full per-version backfill is opt-in).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  assertBinaryDescriptions,
  assertBinaryObservations,
  binaryConfigCategory,
  binaryEnvCategory,
  type BinaryDescriptions,
  type BinaryObservation,
  type BinaryObservations,
  descriptionAt,
  isCurrentDescriptionEra,
  isPublishableBinaryEnv,
  binaryFlagCategory,
  type HiddenEra,
  isPublishableBinaryFlag,
  binaryRedateVersion,
  loadBinaryDescriptions,
  controlRecordDating,
  eraValueAt,
  loadControlObservations,
  loadModObservations,
  type ControlObservation,
  type ModObservation,
  loadBinaryObservations,
  promotionFor,
} from './binary-lane.js';
import {
  DOCS_HISTORY_PATH,
  docsTextAt,
  loadDocsHistory,
  type DocsHistory,
  type DocsText,
} from './docs-history.js';
import { assertOfficialDocs, docUrl, type DocsIndex } from './fetch-docs.js';
import {
  applyChangelogDeprecations,
  applyChangelogRemovals,
  changelogRemovals,
  removalCandidatesFromBlocks,
} from './removals.js';
import { compareVersionsAsc, type ExtractedSymbolType, runCli, loadChangelog } from './lib.js';
import { scopesFor } from './symbol-scopes.js';

// Re-exported from lib for existing importers (tests, extract-bundle, etc.).
export { compareVersionsAsc, type ExtractedSymbolType };

const SOURCE_URL = 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md';
const SCHEMA_VERSION = '1.0.0';

/** One version's worth of raw changelog data, as parsed from the markdown. */
export interface ChangelogBlock {
  version: string;
  bullets: string[];
}

export interface ExtractedSymbol {
  symbol: string;
  type: ExtractedSymbolType;
}

/**
 * The shape this pipeline assembles. Still a SUBSET of schema/symbol.schema.json, not
 * a mirror: `internal_config_flag` is in the schema's `type` enum and no lane emits
 * it. `control_message` used to be in that same category and no longer is —
 * `controlRecordsFor` assembles those records, so the union carries it and the two
 * fields the schema requires on it.
 *
 * The rule the exclusion came from still stands: widen this only when something
 * populates what the widening adds.
 */
export interface SymbolRecord {
  symbol: string;
  type:
    | 'cli_flag'
    | 'env_var'
    | 'command'
    | 'config_key'
    | 'internal_config_flag'
    | 'control_message'
    | 'mod_method'
    | 'mod_event'
    | 'mod_render_site'
    | 'mod_element'
    | 'hook_event'
    | 'model'
    | 'beta_header';
  /**
   * Carried by control_message records and by no other type — the schema REQUIRES both
   * there and FORBIDS both elsewhere, so a stray one fails validation as surely as a
   * missing one.
   */
  family?: 'control_request';
  direction?: 'host_to_cli' | 'cli_to_host' | null;
  first_seen: string;
  first_seen_estimated?: boolean;
  removed_in: string | null;
  /**
   * Version whose changelog deprecated the symbol, if any. Metadata carried on
   * the record; the per-version `status` flip to `deprecated` at/after this
   * version happens in assembleSnapshots. Absent when the symbol is not deprecated.
   */
  deprecated_in?: string;
  status: 'active' | 'deprecated' | 'removed' | 'needs_review';
  provenance: 'changelog' | 'docs' | 'binary';
  confidence: 'high' | 'medium' | 'low';
  description: string;
  description_source?: 'docs' | 'changelog' | 'binary' | 'help';
  source_url: string | null;
  category: string;
  /**
   * Subcommands this flag is accepted under. Complete when present, so a
   * non-empty list also means the flag is NOT accepted on bare `claude`. Absent
   * means no scope information. See scripts/symbol-scopes.ts.
   */
  scopes?: readonly string[];
  /**
   * Per-scope description overrides for a flag whose docs text differs by
   * subcommand (see schema/symbol.schema.json). Keys are a SUBSET of `scopes`; a
   * scope absent here uses the primary `description`. Sourced from docs and
   * filtered per version in withScopes against the scopes live at that version.
   */
  scope_descriptions?: Readonly<Record<string, string>>;
}

export interface VersionSnapshot {
  version: string;
  symbols: SymbolRecord[];
}

export interface SymbolIndex {
  schemaVersion: string;
  latest: string;
  versions: string[];
}

const VERSION_HEADING_RE = /^##\s+(\d+\.\d+\.\d+)\s*$/;

/**
 * Splits a changelog markdown document into per-version blocks, in the same
 * order the headings appear in the file (upstream is newest-first). Any
 * content before the first `## X.Y.Z` heading (title, intro prose, etc.) is
 * ignored. Bullet lines are lines beginning with `- ` (after trimming
 * surrounding whitespace); the `- ` prefix is preserved on each bullet.
 */
export function parseChangelog(md: string): ChangelogBlock[] {
  const lines = md.split(/\r?\n/);
  const blocks: ChangelogBlock[] = [];
  let current: ChangelogBlock | null = null;

  for (const rawLine of lines) {
    const headingMatch = VERSION_HEADING_RE.exec(rawLine);
    if (headingMatch) {
      const version = headingMatch[1];
      /* v8 ignore next 3 -- TS narrowing only: the regex's capture group is non-optional, so a successful exec always populates it */
      if (version === undefined) {
        continue;
      }
      current = { version, bullets: [] };
      blocks.push(current);
      continue;
    }

    if (!current) {
      // Preamble before the first version heading; ignore.
      continue;
    }

    const trimmed = rawLine.trim();
    if (trimmed.startsWith('- ')) {
      current.bullets.push(trimmed);
    }
  }

  return blocks;
}

interface PositionedSymbol extends ExtractedSymbol {
  index: number;
}

const SYMBOL_PATTERNS: Array<[RegExp, ExtractedSymbolType]> = [
  // A flag is also written with its argument inside the backticks, after a space:
  // `--metadata key=value` (2.1.328), `--output-format stream-json`. Capture the
  // flag and consume the argument, or the flag falls to the binary lane. The
  // `--flag=value` form is deliberately not read: git's `--ignore-revs-file=.env`
  // (2.1.259) is written that way.
  [/`(--[a-z0-9][a-z0-9-]*)(?: [^`]*)?`/g, 'cli_flag'],
  [/`(\/[a-z][a-z0-9-]*)`/g, 'command'],
  // The changelog often documents an env var by its assignment form —
  // `set `NAME=1` to …` — with the value inside the backticks. Capture the name
  // and let an optional `=<value>` be consumed before the closing backtick, or
  // these rows fall to the binary lane and land needs_review with no description.
  [/`([A-Z][A-Z0-9_]{3,})(?:=[^`]*)?`/g, 'env_var'],
  // A mods API call, written bare (`$.ui.notify`) or as a call (`$.ui.toast({ text })`,
  // `$.session.usage().context`). Everything from the call's `(` to the closing
  // backtick is consumed and left out of the symbol.
  [/`(\$\.[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*)(?:\([^`]*)?`/g, 'mod_method'],
];

/**
 * Tokens that match the broad env_var pattern but are NOT Claude Code symbols —
 * mostly Node/libuv error codes and generic acronyms that appear in changelog
 * prose in backticks. Curated denylist; extend as new false positives surface.
 * Shared with extract-bundle, so only put here what is noise in BOTH lanes.
 * OS/shell env vars Claude Code reads but does not own (PATH, HOME, ...) are
 * suppressed for the changelog lane only — see CHANGELOG_SYMBOL_DENYLIST — so the
 * binary lane keeps observing them.
 */
export const SYMBOL_DENYLIST: ReadonlySet<string> = new Set([
  // Node/libuv errno codes
  'EACCES',
  'EADDRINUSE',
  'EADDRNOTAVAIL',
  'EAGAIN',
  'EBADF',
  'EBUSY',
  'ECANCELED',
  'ECHILD',
  'ECOMPROMISED',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EEXIST',
  'EFAULT',
  'EFBIG',
  'EHOSTUNREACH',
  'EINTR',
  'EINVAL',
  'EISCONN',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'EMSGSIZE',
  'ENAMETOOLONG',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'ENFILE',
  'ENOBUFS',
  'ENODEV',
  'ENOENT',
  'ENOMEM',
  'ENOPROTOOPT',
  'ENOSPC',
  'ENOSYS',
  'ENOTCONN',
  'ENOTDIR',
  'ENOTEMPTY',
  'ENOTFOUND',
  'ENOTSOCK',
  'ENOTSUP',
  'EOVERFLOW',
  'EPERM',
  'EPIPE',
  'EPROTO',
  'ERANGE',
  'EROFS',
  'ESHUTDOWN',
  'ESPIPE',
  'ESRCH',
  'ETIMEDOUT',
  'EXDEV',
  // formats / serialization / encodings
  'JSON',
  'HTML',
  'HTTP',
  'HTTPS',
  'YAML',
  'TOML',
  'ASCII',
  'UTF8',
  'MIME',
  'CRLF',
  'ANSI',
  'UUID',
  'SHA256',
  'SHASUMS',
  // literals / keywords
  'NULL',
  'TRUE',
  'FALSE',
  // git / doc terms
  'HEAD',
  'README',
  'TODO',
  'FIXME',
]);

/**
 * Tokens the CHANGELOG names incidentally in prose but which are a subprocess
 * tool's or the OS's own primitives — not Claude Code's — so they must not be
 * seeded as symbols from changelog text.
 *
 * Deliberately scoped to the changelog lane, NOT folded into the shared
 * SYMBOL_DENYLIST that extract-bundle also consults. The binary lane OBSERVES
 * these when the bundle reads `process.env.X` (a factual record) and filters them
 * at publication via `isPublishableBinaryEnv`'s claude-code whitelist. Suppressing
 * them in the shared denylist would erase those observations with no coverage
 * failure to catch it. For these tokens the two lanes then agree on what
 * PUBLISHES, while the binary lane keeps the raw evidence. (The lanes do NOT
 * agree in general — the kept vars below, e.g. NO_COLOR, publish from the
 * changelog while the binary lane withholds them.)
 */
export const CHANGELOG_SYMBOL_DENYLIST: ReadonlySet<string> = new Set([
  // git's own redirection primitives, from the 2.1.216 bugfix bullet "Fixed
  // worktree-isolated subagents redirecting git into the shared checkout via
  // `git -C`, `--git-dir`, or `GIT_DIR`/`GIT_WORK_TREE`" (`git -C` is already
  // safe — the space excludes it from the token patterns).
  '--git-dir',
  'GIT_DIR',
  'GIT_WORK_TREE',
  // More of git's own variables, named in self-hosted runner and worktree
  // bullets: 2.1.280 "… now need `GIT_ALLOW_PROTOCOL`", and 2.1.283 "… passed to
  // git as `GIT_CONFIG_COUNT` environment pairs" and "Changed `GIT_SSL_CAINFO`
  // and `GIT_SSL_NO_VERIFY` under Anthropic-managed git". Claude Code sets or
  // reads them, but git owns them, the same line as `GIT_DIR` above.
  'GIT_ALLOW_PROTOCOL',
  'GIT_CONFIG_COUNT',
  'GIT_SSL_CAINFO',
  'GIT_SSL_NO_VERIFY',
  // From the 2.1.305 bullet "Self-hosted runner: Fixed repository access failing
  // since 2.1.296 when a git credential helper or askpass program reads its
  // settings through `GIT_CONFIG`". git reads it; the 2.1.305 binary does not.
  'GIT_CONFIG',
  // From the 2.1.285 bullet "ignoring the ssh program set in `GIT_SSH`" and a runner
  // bullet that names `GIT_CONFIG_GLOBAL`. Claude Code sets or clears both for a child
  // process, so the binary lane observes them, but git defines them.
  'GIT_SSH',
  'GIT_CONFIG_GLOBAL',
  // The `gh` CLI / GitHub Actions auth-token convention, from the 2.1.251 bullet
  // "call the GitHub API directly (via `gh auth token`, `GH_TOKEN`, or
  // `GITHUB_TOKEN`)". Claude Code's GitHub integration reads these, but they are
  // the external tool's primitives — not Claude Code's own surface — the same
  // ownership line the git primitives above sit on.
  'GH_TOKEN',
  'GITHUB_TOKEN',
  // The same line, from the 2.1.290 bullet "a host other than github.com set in
  // `GH_HOST` or `GH_REPO` is now refused". The GitHub CLI defines both in its
  // `gh help environment` topic. Claude Code's built-in `gh api` reads them.
  'GH_HOST',
  'GH_REPO',
  // Shell (bash) built-in variables named only as EXAMPLES, from the 2.1.251
  // bugfix bullet "auto-approving commands that assign an arithmetic expression to
  // an integer shell variable (e.g. `OPTIND=1`/`0`, `RANDOM=2+2`)". They match via
  // the pattern's optional `=<value>` form; neither is a Claude Code variable.
  'OPTIND',
  'RANDOM',
  // The same class, from the 2.1.288 bugfix bullet "prompt before a `BASHPID`
  // assignment whose value the shell would evaluate as arithmetic". In the
  // 2.1.289 binary the name appears only in the Bash command analyzer's sets of
  // shell variable names; nothing reads it from the environment.
  'BASHPID',
  // The same class, from the 2.1.334 bugfix bullet "Fixed Bash reporting a failure
  // when a grep, rg, diff or git diff with a variable set before it, such as
  // `LC_ALL=C grep`, finds no match". The OS locale variable, named as an example
  // of a command prefix. fetch-docs.ts already drops it from the docs lane.
  'LC_ALL',
  // The same class, from the 2.1.316 bugfix bullet "Fixed bash scripts started
  // from the Bash tool stopping after their first command when `SHELLOPTS` is
  // exported". Bash owns it. In the 2.1.319 binary it appears only in the sets of
  // variables stripped from a child shell's environment. The binary lane keeps
  // its own record: 2.1.8 to 2.1.26 read it to set `igncr` on Windows.
  'SHELLOPTS',
  // OS/shell environment variables Claude Code reads but does not own; the
  // changelog names them incidentally ("a stale `PATH`"; and the 2.1.251 bullet
  // "no longer set `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_TMPDIR`, or `TMPDIR`/`TMP`/
  // `TEMP`"). NO_COLOR / FORCE_COLOR (genuinely respected) and TRACEPARENT /
  // TRACESTATE (OTEL context) stay published; AI_AGENT is ambiguous and left
  // as-is. (`TMP` needs no entry — at 3 chars it is below the env_var pattern's
  // 4-character floor and never matches.)
  'PATH',
  'HOME',
  'LANG',
  'COLUMNS',
  'LINES',
  'OLDPWD',
  'DIRSTACK',
  'XDG_DATA_HOME',
  'TMPDIR',
  'TEMP',
  // The terminal type, from the 2.1.305 bullet "Self-hosted runner: Fixed a start
  // script … failing with `Resource temporarily unavailable` when `TERM` is set".
  'TERM',
  // A Windows system variable, from the 2.1.282 bullet "Windows: Changed project
  // and local settings `env` to no longer set `ALLUSERSPROFILE`, `SystemDrive`,
  // or the `CommonProgramFiles` variables". The other two are mixed case, which
  // the env_var pattern does not match.
  'ALLUSERSPROFILE',
  // OS filesystem directories named in the 2.1.268 bugfix bullet "Fixed deny and
  // ask permission rules on symlinked directories (`/etc`, `/tmp`, `/var` on
  // macOS; `/bin` on Linux) …". The command pattern reads each backticked
  // `/word` as a slash-command, but these are directories the permission system
  // acts on, not Claude Code commands. `/tmp` also appears alone in an earlier
  // bullet (2.1.232), so this same entry clears that pre-existing false positive.
  // `/home` comes from the 2.1.282 bullet "… or a rules link to macOS's `/home`
  // being listed", the same class of false positive.
  '/bin',
  '/etc',
  '/home',
  '/tmp',
  '/var',
]);

/**
 * Phrases in which the changelog backticks a token that is not a Claude Code
 * symbol: a placeholder, or literal text the bullet quotes. Each entry holds the
 * backticked token plus the prose around it, and a token is dropped only where
 * that whole phrase surrounds it, so other usages in the changelog still count.
 * The prose can sit after the token or before it, for a token that ends its
 * bullet. A token-wide entry in CHANGELOG_SYMBOL_DENYLIST fits a name Claude Code
 * can never own (`/etc`, `GIT_DIR`); it is the wrong shape for a name a later
 * release could ship as a real symbol, or one Claude Code already owns, because
 * it would discard that evidence too.
 */
export const CHANGELOG_PLACEHOLDER_PHRASES: readonly string[] = [
  // "Any skill's name", from the 2.1.287 bullet "Improved `/skill` names typed
  // mid-message: Claude is now told they are skills". No command or alias named
  // `skill` is in the 2.1.287 binary's command registry; the real command is
  // `/skills`.
  '`/skill` names',
  // Source text in a diff, from the 2.1.334 VSCode bullet "… and code wrapping
  // inside `->` or `--force`". `--force` is a real plugin flag, so a token-wide
  // entry would drop its genuine changelog evidence. This bullet says nothing
  // about the flag and must not become its provenance.
  'inside `->` or `--force`',
];

/**
 * True when the backticked token at `start` sits inside one of
 * CHANGELOG_PLACEHOLDER_PHRASES. The phrase is aligned on the token's first
 * occurrence within it.
 */
function inPlaceholderPhrase(text: string, start: number, token: string): boolean {
  return CHANGELOG_PLACEHOLDER_PHRASES.some((phrase) => {
    const offset = phrase.indexOf(token);
    return offset !== -1 && start >= offset && text.startsWith(phrase, start - offset);
  });
}

/**
 * Extracts backtick-delimited cli_flag / command / env_var tokens from a
 * single bullet's text. Returns unique {symbol, type} pairs ordered by where
 * they first appear in the text (left to right), regardless of which of the
 * three patterns matched them.
 */
export function extractSymbols(text: string): ExtractedSymbol[] {
  const found: PositionedSymbol[] = [];

  for (const [pattern, type] of SYMBOL_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const symbol = match[1];
      /* v8 ignore next 3 -- TS narrowing only: every SYMBOL_PATTERNS capture group is non-optional, and matchAll always sets match.index */
      if (symbol === undefined || match.index === undefined) {
        continue;
      }
      if (SYMBOL_DENYLIST.has(symbol) || CHANGELOG_SYMBOL_DENYLIST.has(symbol)) {
        continue;
      }
      if (inPlaceholderPhrase(text, match.index, match[0])) {
        continue;
      }
      found.push({ symbol, type, index: match.index });
    }
  }

  found.sort((a, b) => a.index - b.index);

  const seen = new Set<string>();
  const result: ExtractedSymbol[] = [];
  for (const { symbol, type } of found) {
    const key = `${type}:${symbol}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ symbol, type });
    }
  }
  return result;
}

function bulletDescription(bullet: string): string {
  return bullet.startsWith('- ') ? bullet.slice(2) : bullet;
}

function compareSymbolRecords(a: SymbolRecord, b: SymbolRecord): number {
  if (a.type !== b.type) {
    return a.type < b.type ? -1 : 1;
  }
  if (a.symbol < b.symbol) return -1;
  /* v8 ignore next -- identity is type:symbol and every lane dedupes on it, so equality cannot occur */
  if (a.symbol === b.symbol) return 0;
  return 1;
}

/**
 * Best-effort ownership/source category, so consumers can filter Claude Code's
 * own surface from environment variables the bundle merely references. CLI
 * flags and commands are always Claude Code's own. Env vars are bucketed by
 * well-known third-party prefixes; anything unrecognized stays "other" (it may
 * still be a Claude Code var — categories are a filter aid, not a guarantee).
 */
const ENV_CATEGORY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(CLAUDE|ANTHROPIC)/, 'claude-code'],
  [
    /^(AWS|AZURE|GOOGLE|GCLOUD|GCP|GCE|CLOUD|CLOUDSDK|GAE|K_SERVICE|K_CONFIGURATION|FUNCTION_|VERCEL|NETLIFY|RAILWAY|FLY_|RENDER|DYNO|HEROKU|WEBSITE_|CODESPACE|GITPOD|DEVPOD|DAYTONA|CODER|REPL)/,
    'cloud',
  ],
  [
    /^(GITHUB|GITLAB|BUILDKITE|CIRCLE|JENKINS|TRAVIS|APPVEYOR|TEAMCITY|DRONE|BITBUCKET|RUNNER)|^CI$/,
    'ci',
  ],
  [/^(NODE|BUN|NPM|DENO|UV_|PNPM|YARN|COREPACK|GRPC)/, 'runtime'],
  [
    /^(TERM|ITERM|KITTY|ALACRITTY|KONSOLE|VTE|WEZTERM|COLORTERM|WT_|TMUX|ZELLIJ|TILIX|TERMINATOR|GNOME_TERMINAL|XTERM)/,
    'terminal',
  ],
  [/^OTEL/, 'telemetry'],
  [/_PROXY$|^NO_PROXY$|^ALL_PROXY$/, 'network'],
];

/**
 * The mods types. Each is read by AST under a floor guard, as `control_message` is, so a
 * record the binary alone proves lands `active`, and the binary is the removal authority
 * for an undocumented one. A new type joins this list only by that same standard.
 */
const MOD_TYPES: ReadonlySet<string> = new Set([
  'mod_method',
  'mod_event',
  'mod_render_site',
  'mod_element',
]);

/**
 * Every type read by AST under a floor guard: the mods types, `hook_event`, `model` and
 * `beta_header`. A record
 * the binary alone proves lands `active`, and the binary is the removal authority for an
 * undocumented one. A new type joins this list only by that same standard.
 */
const AST_TYPES: ReadonlySet<string> = new Set([
  ...MOD_TYPES,
  'hook_event',
  'model',
  'beta_header',
]);

export function categorize(symbol: string, type: ExtractedSymbolType): string {
  if (type === 'cli_flag') return 'cli';
  if (type === 'command') return 'command';
  // Settings keys are their own surface; the env-var prefix rules below would
  // otherwise bucket them all as "other".
  if (type === 'config_key' || type === 'internal_config_flag') return 'settings';
  if (MOD_TYPES.has(type)) return 'mods';
  if (type === 'hook_event') return 'hooks';
  if (type === 'model') return 'models';
  if (type === 'beta_header') return 'betas';
  for (const [pattern, category] of ENV_CATEGORY_RULES) {
    if (pattern.test(symbol)) return category;
  }
  return 'other';
}

/** A bullet that *introduces* a symbol (vs. names it incidentally in a fix). */
const INTRODUCING_RE =
  /^\s*(add|added|adds|new|introduce|introduced|introduces|now support|added support|support for)\b/i;

export function isIntroducingBullet(bullet: string): boolean {
  return INTRODUCING_RE.test(bulletDescription(bullet));
}

/** The backticked names an introducing bullet opens with: "Added `a`, `b` and `c` …". */
const OPENING_NAMES = /^\s*(?:an?\s+|the\s+)?(?:`[^`]*`(?:,\s*(?:and\s+)?|\s+and\s+)?)+/i;

/**
 * Whether an introducing bullet describes `symbol`, so its text can be the description.
 * A mods method must be among the names the bullet opens with. Any other mention is a
 * change to a method that exists: "Added `place`, `key` and `priority` options to
 * `$.ui.toast`" published as the description of `$.ui.toast`, in snapshots from long
 * before the options. The other types are announced in freer wording and keep any
 * introducing bullet.
 */
function bulletDescribes(text: string, symbol: string, type: string): boolean {
  if (type !== 'mod_method') return true;
  const opening = OPENING_NAMES.exec(text.replace(INTRODUCING_RE, ''))?.[0] ?? '';
  return extractSymbols(opening).some((s) => s.type === type && s.symbol === symbol);
}

/**
 * A bullet that documents support for a *subprocess tool's own* flags (git's,
 * docker's, etc.), listing them as examples — those flags belong to that tool,
 * not Claude Code, so they must not be extracted as `cli_flag` symbols. The tell
 * is a tool name + "flags" + a parenthesised example list, which the changelog
 * writes either with an "e.g.," lead-in or as a bare list opening straight off
 * the word "flags":
 *
 *  - 2.1.30 — "Added support for additional `git log` and `git show` flags in
 *    read-only mode (e.g., `--topo-order`, `--cherry-pick`, `--format`, `--raw`)"
 *  - 2.1.214 — "Added permission prompts for `docker` commands … carrying
 *    daemon-redirect flags (`--url`, `--connection`, `--identity`, …)"
 *  - 2.1.229 — "Changed `/commit-push-pr` so git/gh commands with dangerous
 *    flags (`--force`, `--amend`, `--no-verify`, etc.) are no longer
 *    auto-approved"
 *
 * Every flag those three clauses list belongs to git, gh or docker; the binary
 * lane never observes any of them as a Claude Code flag. Deliberately narrow — the
 * clause has to open off the word "flags" (or carry "e.g.,") AND contain at least
 * one flag token — so it cannot fire on a bullet whose only parenthetical is an
 * issue link.
 *
 * ⚠️ The tool word opens with `(?<![\w-])`, not `\b`, because `-` is a non-word
 * character: `\bgit\b` matches inside `--git-notes`. It CLOSES with `\b`, so
 * `docker-compose` and `git-lfs` still match. With `\b` on both sides,
 * `` - Added a `--git-notes` flag (`--no-git-notes` disables it) `` matched
 * this rule and suppressed a first-party flag introduced by the very bullet
 * announcing it — this rule's own failure, inverted. It also swallowed both flags
 * of an alias pair, since `collectChangelogSymbols` skips by symbol NAME rather
 * than by position, so a flag named inside and outside the clause vanishes
 * entirely.
 *
 * The three real bullets still match (`` `git log` `` has a backtick before and a
 * space after, `git/gh commands` a space and a slash, `` `docker` `` backticks) —
 * but those three are an illustration, not the check. `(?<![\w-])` is strictly
 * narrower than `\b`, so it can only ever remove matches; regenerating the whole
 * changelog after the change came back zero-diff, which is what says the matches
 * it removed were spurious across every bullet rather than just these. Re-run that
 * if you widen the rule. Requiring the clause to "look like
 * a list" instead was considered and rejected — it shrinks suppression on bullets
 * whose tool word is genuine, which trades a withheld record for an ASSERTED one,
 * and this project ranks a missing record above a wrong one.
 */
const SUBPROCESS_FLAG_BULLET =
  /(?<![\w-])(?:git|gh|npm|node|docker|ripgrep|rg)\b[^.]*\bflags?\b(?:[^.]*\(e\.g\.,|\s*\()/i;

/**
 * The parenthesised example clause of a subprocess-flag bullet, bounded to its
 * closing ")" so only the example flags are captured — a real first-party flag
 * before OR after the parenthetical is left for normal extraction. Null when the
 * bullet has no such clause.
 */
function subprocessExampleClause(bullet: string): string | null {
  const match = SUBPROCESS_FLAG_BULLET.exec(bullet);
  if (match === null) {
    return null;
  }
  // The match ends at the clause opener — either "(e.g.," or a bare "(" — so the
  // last "(" inside the match is that opener.
  const open = bullet.lastIndexOf('(', match.index + match[0].length - 1);
  /* v8 ignore next 3 -- unreachable: both SUBPROCESS_FLAG_BULLET alternatives end in a literal "(", so the matched text always contains one for lastIndexOf to find */
  if (open === -1) {
    return null;
  }
  const close = bullet.indexOf(')', open);
  return bullet.slice(open, close === -1 ? undefined : close + 1);
}

/**
 * The options of a backticked subprocess command, written as "`<tool> …` with"
 * or "without" a run of flags. The 2.1.323 bullet "Changed `glab config set`
 * without `--global` or `--host`, …" names glab's own flags and has no word
 * "flags", so SUBPROCESS_FLAG_BULLET does not engage. The run stops at the first
 * token that is not a flag joined by a comma, "or" or "and". The tool list is
 * SUBPROCESS_FLAG_BULLET's plus `glab`; a `claude …` or `/command` is never
 * matched, so a Claude Code command's own options still extract. A flag in the
 * run can carry its argument (`` `--json number` ``), as the cli_flag pattern
 * reads it.
 */
const SUBPROCESS_COMMAND_OPTIONS =
  /`(?:git|gh|glab|npm|node|docker|ripgrep|rg)(?:\s[^`]*)?`\s+(?:with|without)\s+(`--[\w-]+(?: [^`]*)?`(?:\s*(?:,\s*(?:or\s+|and\s+)?|or\s+|and\s+)`--[\w-]+(?: [^`]*)?`)*)/gi;

export function isSubprocessFlagBullet(bullet: string): boolean {
  return subprocessFlagExamples(bullet).size > 0;
}

/**
 * The `--flag` tokens a bullet names as a subprocess tool's own flags, which
 * must not be extracted as Claude Code `cli_flag` symbols: those inside a
 * subprocess-flag example clause, and the options of a backticked subprocess
 * command (SUBPROCESS_COMMAND_OPTIONS). Empty set for any other bullet.
 */
export function subprocessFlagExamples(bullet: string): ReadonlySet<string> {
  /* v8 ignore next -- TS narrowing only: the capture group is non-optional, so match[1] is always set */
  const clauses = [...bullet.matchAll(SUBPROCESS_COMMAND_OPTIONS)].map((match) => match[1] ?? '');
  const example = subprocessExampleClause(bullet);
  if (example !== null) {
    clauses.push(example);
  }
  const flags = new Set<string>();
  for (const clause of clauses) {
    for (const { symbol, type } of extractSymbols(clause)) {
      if (type === 'cli_flag') {
        flags.add(symbol);
      }
    }
  }
  return flags;
}

/**
 * Flag tokens the changelog sometimes writes in a usage that must not register
 * the flag: as prose rather than as a real flag, or for another command. Each
 * maps to a regex matching ONLY that usage, so the token is kept by default and
 * dropped only on a match — we would rather keep a real flag than mask one.
 *
 * `--compact`: the changelog writes it for the `/compact` command / compaction
 * *event* ("… not resuming … after `--compact`") — always as the object of a
 * preposition, never introduced as a flag. The real symbol is the `/compact`
 * command (confirmed absent from every released binary via the binary lane).
 * The regex matches the token only when a preposition immediately precedes it,
 * so a genuine introduction ("Added `--compact`", "Expose `--compact` as a
 * flag", "`--compact`: new flag") is left untouched and keeps its first_seen.
 *
 * `--name`: not a phantom, but the same mechanism. The 2.1.69 bullet writes
 * `` `--name "My Project"` `` for `claude remote-control`, the only place 2.1.69
 * parses it. Bare `claude --name` arrived in 2.1.76, and the record has no scopes,
 * so dating it from 2.1.69 would publish a top-level flag seven releases early.
 *
 * `--hostname`: a flag of the built-in `gh api` that cloud sessions provide, as the
 * 2.1.290 bullet writes it ("Changed the built-in `gh api` … (use `--hostname` …)").
 * The bundle parses it only in that command's argument switch, and `claude
 * --hostname` fails with "unknown option". Its `GH_HOST` and `GH_REPO` are denylisted
 * for the same reason.
 *
 * `--input`: a flag of `gh api` too, in the 2.1.333 bullet about pull requests opened
 * with it. `claude --input` fails with "unknown option".
 *
 * `--paginate`: a flag of `gh api` again, in the 2.1.288 bullet about the built-in
 * `gh api`. `claude --paginate` fails with "unknown option" on 2.1.337.
 */
const PHANTOM_FLAG_PROSE_USAGE: ReadonlyMap<string, RegExp> = new Map([
  ['--compact', /\b(?:after|before|during|following|upon|from|on|via)\s+`--compact`/i],
  ['--name', /`claude remote-control`.*`--name "/],
  ['--hostname', /`gh api`.*`--hostname`/],
  ['--input', /`gh api`.*`--input`/],
  ['--paginate', /`gh api`.*`--paginate`/],
]);

interface CollectedSymbol {
  record: SymbolRecord;
  introducing: boolean;
}

/**
 * Collects every changelog symbol, oldest -> newest, registering it on first
 * appearance with `first_seen` = that version and `description` = the bullet
 * text. Also flags whether that first bullet *introduces* the symbol (vs. names
 * it incidentally), which enrichment uses to judge first_seen confidence. First
 * registration wins; re-mentions never change a symbol.
 */
export function collectChangelogSymbols(blocks: ChangelogBlock[]): Map<string, CollectedSymbol> {
  const oldestFirst = [...blocks].reverse();
  const known = new Map<string, CollectedSymbol>();

  for (const block of oldestFirst) {
    for (const bullet of block.bullets) {
      const subprocessExampleFlags = subprocessFlagExamples(bullet);
      const introducing = isIntroducingBullet(bullet);
      for (const { symbol, type } of extractSymbols(bullet)) {
        if (type === 'cli_flag') {
          // A subprocess tool's own flags, listed in this bullet's "(e.g., …)"
          // example clause or as a backticked subprocess command's options (see
          // subprocessFlagExamples), are not Claude Code's — skip just those (a
          // real first-party flag elsewhere in the bullet still counts).
          if (subprocessExampleFlags.has(symbol)) {
            continue;
          }
          // Phantom flag the changelog writes as prose (e.g. `--compact` for the
          // /compact command) — drop it only in that incidental usage, never
          // when the bullet actually introduces it (see PHANTOM_FLAG_PROSE_USAGE).
          const phantomUsage = PHANTOM_FLAG_PROSE_USAGE.get(symbol);
          if (phantomUsage !== undefined && phantomUsage.test(bullet)) {
            continue;
          }
        }
        const key = `${type}:${symbol}`;
        if (known.has(key)) {
          continue;
        }
        known.set(key, {
          introducing,
          record: {
            symbol,
            type,
            first_seen: block.version,
            removed_in: null,
            status: 'active',
            provenance: 'changelog',
            confidence: 'high',
            description: bulletDescription(bullet),
            source_url: SOURCE_URL,
            category: categorize(symbol, type),
          },
        });
      }
    }
  }

  return known;
}

/**
 * Assembles cumulative per-version snapshots from a finalized symbol list: each
 * version's snapshot holds every symbol live at that version — `first_seen` <=
 * version AND (no `removed_in`, or version is before it) — sorted deterministically
 * by type then symbol name.
 *
 * `status` is resolved per version: a symbol carrying `deprecated_in` reads
 * `active` in snapshots before that version and `deprecated` at/after it (while
 * still present — deprecation, unlike removal, does not drop the symbol). Removal
 * is expressed by absence (`removed_in` filters the symbol out), so `status` never
 * needs to say "removed". `removed_in`/`deprecated_in` are set by the binary lane
 * and the curated changelog lifecycle lane ([[removals.ts]]).
 *
 * `description` is resolved per version too when a binary description timeline is
 * supplied: the current era keeps the record's curated (docs/changelog) description
 * when it has one; a HISTORICAL snapshot gets the description the symbol actually
 * had at that version (from the archived binaries); and a symbol with no curated
 * description at all is filled from the binary at every version. All binary-sourced
 * descriptions are stamped `description_source: "binary"`.
 *
 * `scopes` is resolved per version as well: a binary-proved scope applies only
 * from the version whose binary evidenced it, so a historical snapshot never
 * claims a subcommand that did not exist yet.
 */
/** A binary-proved scope set and the earliest version that evidenced it. */
export interface BinaryScopeWindow {
  from: string;
  scopes: readonly string[];
  /** Scopes proved later than `from`, each with its own first version. */
  scopeFrom?: Readonly<Record<string, string>>;
}

/**
 * A description that names state the snapshot cannot have yet.
 *
 * `docs.json` is ONE capture of the current documentation, so a docs-sourced
 * description is evidence about the tip and nothing else. `data/docs-history.json`
 * gives a snapshot older captures instead (see `docsTextFor`), but each of those can
 * still name a release later than the snapshot. Publishing one unchanged into every historical snapshot
 * backfills today's answer into the past, which is the thing invariant 4 exists
 * to forbid, and it produces text that refutes itself: `data/versions/2.1.200.json`
 * described `/review` with "Before v2.1.223, `/review` was a separate command".
 *
 * The check is self-consistency against the dataset rather than a heuristic about
 * prose. A description is anachronistic at `version` when it names either
 *   - a release later than `version` (`v2.1.223`, `2.1.223`), or
 *   - a backticked symbol whose OWN `first_seen` is later than `version`, of a type
 *     recordKeysFor can tell from its spelling — `/code-review` at 2.1.150 named
 *     `--post`, dated 2.1.227, and `DISABLE_TELEMETRY` at 0.2.100 named
 *     `DISABLE_GROWTHBOOK`, dated 2.1.124. The span must hold the symbol ALONE: a symbol inside a
 *     multi-word span such as `` `claude --cloud` `` is not matched. That gap
 *     under-corrects, since the guard only ever removes text.
 *
 * Neither half guesses. A dotted triple counts only when it is a release this
 * dataset actually has, and a symbol counts only when its date is evidence:
 *
 *   - `terminalProgressBarEnabled` is documented as "Ghostty 1.2.0+, and iTerm2
 *     3.6.6+". Those are other products' versions. Compared as releases, `3.6.6`
 *     beats every Claude Code version ever shipped, so a bare-triple rule reads
 *     correct current prose as anachronistic AT THE TIP, rewriting that record
 *     everywhere including `latest.json`. An IPv4 literal (`127.0.0.1` yields
 *     `127.0.0`) and a four-part build number do the same. Requiring a known
 *     release rejects all three, because none of them is one.
 *   - A `first_seen_estimated` date is an UPPER BOUND, not evidence — the schema
 *     says so. `--help` is stamped 2.1.200 and has existed since the earliest
 *     archived release. Treating that as proof of absence is the same guess this
 *     function refuses to make for a symbol it has never heard of, so an
 *     estimated record is excluded from the map by its builder.
 */
const VERSION_IN_PROSE = /\bv?(\d+\.\d+\.\d+)\b/g;
const TOKEN_IN_PROSE = /`([^`\s]+)`/g;

/**
 * The record keys a backticked token could name, by its own spelling.
 *
 * Every surface appears in these descriptions, not just flags and commands:
 * `DISABLE_TELEMETRY`'s docs text names `` `DISABLE_GROWTHBOOK` `` (2.1.124) and
 * publishes it at 0.2.100. Matching only `--flag` and `/command` left every env-var
 * and settings-key reference unchecked.
 *
 * A BARE lowercase word is deliberately excluded. `ultracode` and `env` are real
 * settings keys and also ordinary words a description can backtick meaning
 * something else, and a false positive here truncates correct text. camelCase and
 * dotted keys carry their own evidence of being an identifier. A capitalized word is
 * the exception: it is read as a hook event even when it is one word, such as
 * `Stop`. A collision must spell a hook event exactly, and none in the docs text did
 * when this rule was added.
 */
function recordKeysFor(token: string): string[] {
  if (/^--[a-z][a-z0-9-]*$/.test(token)) return [`cli_flag:${token}`];
  if (/^\/[a-z][a-z0-9-]*$/.test(token)) return [`command:${token}`];
  if (/^[A-Z][A-Z0-9_]{3,}$/.test(token)) return [`env_var:${token}`];
  // Before the dotted rule below, which would read `$.ui.toast` as a config key.
  if (/^\$\.[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/.test(token)) return [`mod_method:${token}`];
  // A capitalized name can be a hook event. `/add-dir`'s docs text names
  // `DirectoryAdded`, dated 2.1.219, and was published unguarded back to 1.0.23.
  // Render sites and elements are spelled the same way but are not matched: the
  // `AskUserQuestion` site shares its name with the tool that descriptions mean, and
  // an element's date is its first element list, not its first release.
  if (/^[A-Z][a-zA-Z]+$/.test(token)) return [`hook_event:${token}`];
  if (/[a-z][A-Z]/.test(token) || token.includes('.')) return [`config_key:${token}`];
  return [];
}

/**
 * The single latest version a text names, by either half of the rule, or null.
 *
 * Both halves depend only on the text, so this is computed once per distinct string
 * and then compared against each version. Without the memo `deanachronize` rescans
 * every description once per snapshot it is live in, and `matchAll` allocates an
 * iterator and a match object per hit — on the order of (records x versions) scans
 * of text that never changes between them.
 *
 * The memo is created per `assembleSnapshots` call, so it can never be read with a
 * different `firstSeenByKey` or `releases` than it was filled under.
 */
export function latestVersionNamed(
  text: string,
  firstSeenByKey: ReadonlyMap<string, string>,
  releases: ReadonlySet<string>,
  memo?: Map<string, string | null>
): string | null {
  const cached = memo?.get(text);
  if (cached !== undefined) return cached;

  let latest: string | null = null;
  const consider = (v: string) => {
    if (latest === null || compareVersionsAsc(v, latest) > 0) latest = v;
  };
  for (const match of text.matchAll(VERSION_IN_PROSE)) {
    const named = match[1] as string;
    if (releases.has(named)) consider(named);
  }
  for (const match of text.matchAll(TOKEN_IN_PROSE)) {
    for (const key of recordKeysFor(match[1] as string)) {
      const firstSeen = firstSeenByKey.get(key);
      if (firstSeen !== undefined) consider(firstSeen);
    }
  }
  memo?.set(text, latest);
  return latest;
}

export function describesFutureState(
  text: string,
  version: string,
  firstSeenByKey: ReadonlyMap<string, string>,
  releases: ReadonlySet<string>,
  memo?: Map<string, string | null>
): boolean {
  const latest = latestVersionNamed(text, firstSeenByKey, releases, memo);
  return latest !== null && compareVersionsAsc(latest, version) > 0;
}

/**
 * Split on sentence ends that are NOT inside a code span. A description carries
 * spans like `` `2.1.0` `` and `` `--flag` ``, and splitting inside one would cut
 * a token in half and defeat the check that runs on each sentence.
 */
const ABBREVIATION_END = /\b(?:e\.g|i\.e|etc|vs|approx|cf|no)\.$/i;

function sentencesOutsideCode(text: string): string[] {
  const out: string[] = [];
  let buffer = '';
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (char === '`') inCode = !inCode;
    buffer += char;
    const ends = char === '.' || char === '!' || char === '?';
    // `e.g.` and `etc.` end a word, not a sentence. Splitting there would cut a
    // clause off mid-thought and drop the half that carries the qualifier.
    if (!inCode && ends && !ABBREVIATION_END.test(buffer)) {
      if (i + 1 >= text.length || /\s/.test(text[i + 1] as string)) {
        out.push(buffer);
        buffer = '';
      }
    }
  }
  if (buffer.trim() !== '') out.push(buffer);
  return out;
}

/**
 * True when a sentence's era marker looks BACKWARD — it corrects the sentences
 * before it rather than adding behaviour after them.
 *
 * The direction decides whether a prefix may be published. "As of v2.1.196, …" and
 * "From v2.1.182, …" append; the prefix stood on its own before that release, so
 * keeping it is right. "Before v2.1.221, …" and "On earlier versions, …" exist to
 * say the prefix was NOT true yet, so keeping the prefix and dropping the marker
 * publishes the later behaviour with the qualifier that revealed it removed.
 *
 * `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` is the live case, reachable because
 * `binary-descriptions.json` holds no `env_var:` key at all, so an env var never has
 * binary text to fall back on. Its docs text ends "To turn this off, unset the
 * variable or set it to `0`. Before v2.1.221, Claude Code ignored `0` …". Truncating
 * at 2.1.200 would publish the first sentence — which the removed one says was false
 * until 2.1.221 — turning a self-refuting description into a quietly wrong one.
 */
const BACKWARD_MARKER_DATED =
  /\b(?:before|prior to|until)\s+v?(\d+\.\d+\.\d+)|\bv?(\d+\.\d+\.\d+)\s+and earlier\b/gi;
const BACKWARD_MARKER_UNDATED = /\bon earlier versions\b|\bin earlier releases\b/i;

/**
 * True when a sentence corrects what came before it AT THIS VERSION.
 *
 * The marker's own version has to be compared, not just matched. "before v2.1.212"
 * read at a 2.1.215 snapshot is settled history that corrects nothing there, and a
 * sentence carrying both directions — "Before v2.1.100 this was opt-in; as of
 * v2.1.230 it also accepts a map" — trips on the FORWARD half at 2.1.150 while its
 * backward half is already in the past.
 */
function correctsThePrefix(sentence: string, version: string): boolean {
  for (const match of sentence.matchAll(BACKWARD_MARKER_DATED)) {
    const named = (match[1] ?? match[2]) as string;
    if (compareVersionsAsc(named, version) > 0) return true;
  }
  // An undated phrase names no boundary to compare, so it is treated as correcting.
  return BACKWARD_MARKER_UNDATED.test(sentence);
}

/**
 * Keep the leading sentences that name nothing later than `version`, and drop the
 * rest — unless the sentence that trips the guard is correcting them, in which case
 * nothing survives. "Nothing later" is the whole of the check — a sentence can still be wrong
 * for its version in a way no rule here can see.
 *
 * These descriptions are an era-correct opening followed by sentences appended as
 * behaviour grew — "Override the API endpoint … As of v2.1.196, …". Discarding the
 * whole string would throw away correct text, so truncation keeps what the version
 * can carry. A record empties when the binary lane has no text to fall back on AND
 * either its FIRST sentence already names the future — `MCP_OAUTH_CALLBACK_PORT`
 * before 2.1.30 — or the sentence that trips the guard is CORRECTING the ones before
 * it, in which case the prefix goes with it.
 *
 * ⚠️ The second case empties records whose opening sentence is perfectly fine.
 * `ENABLE_TOOL_SEARCH` has eight sentences, only the last of which is a "Before
 * v2.1.221" correction, and the whole record empties below that release. That is
 * deliberate but blunt: the correction is known to invalidate SOMETHING earlier, and
 * sentence granularity cannot say which, so the honest answer is to publish none of
 * it. Narrowing this needs sub-sentence attribution, which is a different project.
 */
export function truncateToVersion(
  text: string,
  version: string,
  firstSeenByKey: ReadonlyMap<string, string>,
  releases: ReadonlySet<string>,
  memo?: Map<string, string | null>
): string {
  const kept: string[] = [];
  for (const sentence of sentencesOutsideCode(text)) {
    if (describesFutureState(sentence, version, firstSeenByKey, releases, memo)) {
      // The marker corrects what came before it, so the prefix cannot be published
      // either. Empty is the same answer `MCP_OAUTH_CALLBACK_PORT` already gets.
      if (correctsThePrefix(sentence, version)) return '';
      break;
    }
    kept.push(sentence);
  }
  return kept.join('').trim();
}

export function assembleSnapshots(
  records: SymbolRecord[],
  blocks: ChangelogBlock[],
  binaryDescriptions?: BinaryDescriptions['descriptions'],
  binaryScopes?: ReadonlyMap<string, BinaryScopeWindow>,
  binaryHidden?: ReadonlyMap<string, readonly HiddenEra[]>,
  observedVersions?: readonly string[],
  docScopes?: ReadonlyMap<string, readonly string[]>,
  docsHistory?: DocsHistory['descriptions']
): VersionSnapshot[] {
  const versionsOldestFirst = blocks
    .map((block) => block.version)
    .sort((a, b) => compareVersionsAsc(a, b));

  const liveAt = (record: SymbolRecord, version: string): boolean =>
    compareVersionsAsc(record.first_seen, version) <= 0 &&
    (record.removed_in === null || compareVersionsAsc(version, record.removed_in) < 0);

  // Flip an active symbol to `deprecated` in versions at/after its deprecation
  // (a new object per snapshot, so earlier snapshots keep `active`).
  const statusAt = (record: SymbolRecord, version: string): SymbolRecord =>
    record.deprecated_in !== undefined &&
    record.status === 'active' &&
    compareVersionsAsc(version, record.deprecated_in) >= 0
      ? { ...record, status: 'deprecated' }
      : record;

  /**
   * Attaches curated scopes. Applied here rather than in finalizeRecord because
   * every published record passes through this map regardless of which lane
   * constructed it, and scope is a property of the symbol rather than of the lane
   * that happened to find it.
   */
  const withScopes = (record: SymbolRecord, version: string): SymbolRecord => {
    // A binary scope is evidence from a specific version ONWARD, and applying it
    // to earlier snapshots would claim an invocation that did not exist yet:
    // `--capacity` is remote-control's alone at 2.1.100, because
    // `claude self-hosted-runner` does not ship until 2.1.224. The curated table
    // carries no version and still applies to every snapshot — that point-in-time
    // trade is documented in symbol-scopes.ts — but the binary lane KNOWS when it
    // saw the parser, so discarding that would be throwing away evidence we have.
    const observed = binaryScopes?.get(`${record.type}:${record.symbol}`);
    const live = observed?.scopes.filter(
      (scope) => compareVersionsAsc(version, observed.scopeFrom?.[scope] ?? observed.from) >= 0
    );
    const proved = live && live.length > 0 ? live : undefined;
    const scopes = scopesFor(record.type, record.symbol, proved);
    if (!scopes) {
      // No scopes at this version. A scope_descriptions map cannot be validated
      // against an absent `scopes` (the schema requires scopes when it is present),
      // so drop it rather than emit an orphan.
      if (!record.scope_descriptions) return record;
      const rest = { ...record };
      delete rest.scope_descriptions;
      return rest;
    }
    const next: SymbolRecord = { ...record, scopes };
    if (record.scope_descriptions) {
      // Keep only overrides whose scope is live at THIS version — the same
      // point-in-time discipline the scopes themselves follow above.
      const filtered = Object.fromEntries(
        Object.entries(record.scope_descriptions).filter(([scope]) => scopes.includes(scope))
      );
      if (Object.keys(filtered).length > 0) next.scope_descriptions = filtered;
      else delete next.scope_descriptions;
    }
    return withDocScopeCoverage(next, scopes, docScopes?.get(`${record.type}:${record.symbol}`));
  };

  /** Same record unless the category actually differs — keeps snapshots stable. */
  const withCategory = (record: SymbolRecord, category: string): SymbolRecord =>
    record.category === category ? record : { ...record, category };

  /**
   * Resolves a flag's `cli` / `cli-internal` category for THIS version.
   *
   * Deliberately not folded into describeAt: that function returns early for
   * symbols with no description timeline, and visibility is independent of
   * whether a flag was ever described. Six flags flip between hidden and public
   * across the archive, so a single record-level value would report today's
   * visibility for every historical snapshot.
   */
  const withFlagVisibility = (record: SymbolRecord, version: string): SymbolRecord => {
    if (record.type !== 'cli_flag') return record;
    const eras = binaryHidden?.get(`${record.type}:${record.symbol}`);
    if (!eras) return record;
    // Resolve against the NAME-BASED category, never record.category. The record
    // was created with the last_seen value, so feeding it back in makes "not
    // hidden at this version" return the tip's answer — a flag that only became
    // hidden later would read cli-internal for its whole public life.
    return withCategory(
      record,
      binaryFlagCategory(eras, version, categorize(record.symbol, record.type))
    );
  };

  /**
   * Every release this dataset has evidence of, so a dotted triple in prose can be
   * told apart from another product's version number.
   *
   * The union of both lanes, not the changelog alone. Anthropic ships releases with
   * no changelog heading — more versions have an extracted binary than have a
   * snapshot — and the docs cite them. Gating on snapshots alone left `2.1.182`
   * and `2.1.213` unrecognised, so `data/versions/2.1.181.json` went on publishing
   * "From v2.1.182, named shorthand keys are also accepted": a 2.1.181 snapshot
   * describing 2.1.182, which is the very defect this guard exists to remove.
   */
  const newestSnapshot = versionsOldestFirst[versionsOldestFirst.length - 1];
  const releases = new Set([...versionsOldestFirst, ...(observedVersions ?? [])]);

  /**
   * Every symbol's own `first_seen`, so a description can be tested against it.
   * An ESTIMATED date is excluded: it is an upper bound the schema itself labels
   * unconfirmed, so treating it as proof the symbol did not exist yet is the same
   * guess `describesFutureState` refuses to make for an unknown symbol. `/undo`
   * (2.1.108) carries the flag, and `/rewind`'s description names `/undo`, so
   * trusting it rewrites `/rewind` across its whole history on a guess.
   *
   * ⚠️ Even a NON-estimated date is "first observed, not necessarily first existed"
   * — `schema/symbol.schema.json` says so, and `enrichWithBinary` sets it from the
   * earliest archived bundle that contained the symbol. So this half still reads
   * "not extracted before X" as "absent before X", a weaker form of the guess the
   * release half refuses to make for an unknown dotted triple. It is tolerable only
   * because the direction is safe: it removes text and never asserts a date. Do not
   * reuse this map anywhere that would publish one.
   */
  const firstSeenByKey = new Map(
    records
      .filter((r) => r.first_seen_estimated !== true)
      .map((r) => [`${r.type}:${r.symbol}`, r.first_seen])
  );

  /**
   * Last resort when no era-correct binary text exists: keep the leading sentences
   * that name nothing later than the version. A description that already names
   * nothing later is returned untouched, and each description's analysis is
   * memoised, so a description is scanned once however many snapshots it is live in.
   */
  /** Per-description analysis, reused across every snapshot the record is live in. */
  const namedMemo = new Map<string, string | null>();

  /**
   * The guard's single entry point, so the newest snapshot is left alone by
   * construction rather than by luck.
   *
   * Clamping the EVIDENCE instead — dropping releases and dates above the tip out of
   * the maps — was worse. `check-new-release.yml` triggers off the GitHub Releases
   * feed and the npm registry, not the changelog, so `observedVersions` can hold a version with no
   * `## X.Y.Z` heading yet. Dropping it would publish "From v2.1.232, …" unguarded
   * into every historical snapshot, which is the defect this guard exists to remove.
   * Skip the DECISION at the tip; keep every piece of evidence everywhere else.
   */
  const isAnachronistic = (text: string, version: string): boolean =>
    version !== newestSnapshot &&
    describesFutureState(text, version, firstSeenByKey, releases, namedMemo);

  const deanachronize = (record: SymbolRecord, version: string): SymbolRecord => {
    const text = record.description;
    if (text === '' || !isAnachronistic(text, version)) return record;
    const truncated = truncateToVersion(text, version, firstSeenByKey, releases, namedMemo);
    // `description_source` names where the text came from, and the schema says it
    // is absent when the description is empty. Keeping it on an emptied record
    // would assert "the official docs say this" while saying nothing.
    if (truncated === '') {
      const emptied: SymbolRecord = { ...record, description: '' };
      delete emptied.description_source;
      return emptied;
    }
    return { ...record, description: truncated };
  };

  /**
   * The same point-in-time guard as `deanachronize`, applied to per-scope
   * description overrides. A `scope_descriptions` value is docs-tip text copied
   * into every snapshot the scope is live in, so without this a historical
   * snapshot could publish future wording in the map beside a primary
   * `description` that WAS trimmed. Each surviving override is truncated to the
   * text that names nothing later than the version, and dropped if that empties —
   * the consumer then falls back to the already-guarded primary `description`.
   *
   * Runs as the OUTERMOST pipeline stage (not inside deanachronize) because
   * describeAt returns early on its binary-timeline path without calling
   * deanachronize, and this map has to be guarded on every path.
   */
  const guardScopeDescriptions = (record: SymbolRecord, version: string): SymbolRecord => {
    if (!record.scope_descriptions) return record;
    const guarded: Record<string, string> = {};
    let changed = false;
    for (const [scope, value] of Object.entries(record.scope_descriptions)) {
      const kept = isAnachronistic(value, version)
        ? truncateToVersion(value, version, firstSeenByKey, releases, namedMemo)
        : value;
      if (kept === value) guarded[scope] = value;
      else changed = true;
      if (kept !== value && kept !== '') guarded[scope] = kept;
    }
    if (!changed) return record;
    const next = { ...record };
    if (Object.keys(guarded).length > 0) next.scope_descriptions = guarded;
    else delete next.scope_descriptions;
    return next;
  };

  /**
   * The docs text nearest to the version, from the docs description timeline.
   *
   * Only for a record whose description IS the current docs text, verbatim. That is
   * the case the timeline describes: a record whose primary text another rule
   * rewrote (the scope rule empties it, a changelog bullet replaces it) keeps that
   * rule's answer, because the timeline knows nothing about it.
   *
   * Never at the newest snapshot. A capture is dated by the newest release either
   * lane knows, which can be a release with no changelog heading yet, and the tip
   * would then read the era before it instead of the current docs text.
   */
  const docsTextFor = (record: SymbolRecord, version: string): DocsText | undefined => {
    if (version === newestSnapshot) return undefined;
    if (record.description_source !== 'docs' || record.description === '') return undefined;
    const eras = docsHistory?.[`${record.type}:${record.symbol}`];
    if (eras?.[eras.length - 1]?.description !== record.description) return undefined;
    return docsTextAt(eras, version, (text) =>
      latestVersionNamed(text, firstSeenByKey, releases, namedMemo)
    );
  };

  // Resolve the description from the docs timeline, then the binary timeline: a
  // curated (non-empty) description wins in the current era; a HISTORICAL snapshot
  // takes the docs text of its own time, else the text observed in that version's
  // binary (de-anachronized), and a previously-EMPTY description is filled from the
  // binary at every version.
  /**
   * The record with a docs text from the timeline in place of its own. An empty one
   * drops `description_source`, which the schema says is absent when the
   * description is empty, and which every later path keeps as it finds it.
   */
  const withDocsText = (record: SymbolRecord, text: string): SymbolRecord => {
    const next: SymbolRecord = { ...record, description: text };
    if (text === '') delete next.description_source;
    return next;
  };

  const describeAt = (record: SymbolRecord, version: string): SymbolRecord => {
    const eras = binaryDescriptions?.[`${record.type}:${record.symbol}`];
    // A config key's category is per-version for the same reason its description
    // is: the `@internal` marker lives IN the description and moves. enrichWithBinary
    // can only pick one value for the record, so without resolving it here every
    // historical snapshot would carry the tip's category — publishing a key as
    // ordinary `settings` in the very versions where it was internal.
    const categorize = (r: SymbolRecord): SymbolRecord =>
      r.type === 'config_key' && eras && eras.length > 0
        ? withCategory(r, binaryConfigCategory(eras, version))
        : r;
    const docsText = docsTextFor(record, version);
    // Text the docs carried while this version was the newest release describes this
    // version, so it needs no binary-era proxy, only the guard: the docs can already
    // describe a release that is out but not yet in the dataset. One exception: the
    // binary help text changed after the docs captured this text and no later than
    // this version, so the docs had not caught up with a change this version carries.
    const binaryMovedSince =
      docsText !== undefined &&
      (eras ?? []).some(
        (era) =>
          compareVersionsAsc(era.from, docsText.from) > 0 &&
          compareVersionsAsc(era.from, version) <= 0
      );
    if (docsText?.contemporaneous && !binaryMovedSince) {
      const guarded = deanachronize({ ...record, description: docsText.text }, version);
      if (guarded.description !== '') return categorize(guarded);
    }
    // Every other docs text from the timeline takes the tip text's place, and the
    // checks below apply to it unchanged. Text from before the timeline is the
    // earliest capture on record: later than this version, as the tip text is, but
    // closer to it. A contemporaneous text that the guard emptied stays the candidate
    // too, so the checks can only swap it for this version's binary text. Falling
    // back to the tip text would publish today's answer where the docs of the time
    // show that nothing survives.
    const nearest = docsText && !binaryMovedSince ? withDocsText(record, docsText.text) : record;
    // Runs even with no binary timeline: the anachronism guard below is the only
    // thing standing between a docs-sourced description and every snapshot the
    // symbol is live at, and a record with no binary timeline has nothing else to
    // fall back on — `MCP_OAUTH_CALLBACK_PORT` is that shape.
    if (!eras || eras.length === 0) return deanachronize(nearest, version);
    const categorized = categorize(nearest);
    // `isCurrentDescriptionEra` asks whether the BINARY help text has changed since
    // this version, and was used as a proxy for whether the docs text still
    // applies. It is not a sound one: `/review`'s binary text is unchanged since
    // 2.1.186, while its docs text describes behaviour that began at 2.1.223, so
    // every snapshot from 2.1.186 on published the later text. The proxy still
    // stands for a description that names nothing later than the version — the
    // guard is what it now defers to.
    if (
      categorized.description !== '' &&
      isCurrentDescriptionEra(eras, version) &&
      !isAnachronistic(categorized.description, version)
    )
      return categorized;
    const era = descriptionAt(eras, version);
    return era && era.description !== categorized.description
      ? { ...categorized, description: era.description, description_source: 'binary' }
      : deanachronize(categorized, version);
  };

  return versionsOldestFirst.map((version) => ({
    version,
    symbols: records
      .filter((record) => liveAt(record, version))
      .map((record) =>
        guardScopeDescriptions(
          withScopes(
            withFlagVisibility(describeAt(statusAt(record, version), version), version),
            version
          ),
          version
        )
      )
      .sort(compareSymbolRecords),
  }));
}

/**
 * Changelog-only snapshots (no docs overlay): every symbol keeps its observed
 * first_seen, the bullet as its description, and confidence "high". Kept for the
 * pure changelog contract and its tests; production uses buildEnrichedSnapshots.
 */
export function buildSnapshots(blocks: ChangelogBlock[]): VersionSnapshot[] {
  const records = [...collectChangelogSymbols(blocks).values()].map(
    (collected) => collected.record
  );
  return assembleSnapshots(records, blocks);
}

/**
 * Keeps a docs description as the primary only while the subcommands the docs gave
 * it for cover every scope the flag has at this version. The schema makes the
 * primary `description` the answer for any scope without its own override, so a
 * primary documented for the runner would otherwise also describe, say, the
 * `self-hosted-runner decode-token` `--api-url`, which is a different endpoint. When
 * a scope is uncovered, the text moves to `scope_descriptions` for the scopes it was
 * documented under (an override already there wins), and the primary is emptied.
 *
 * `covered` comes from a docs entry's `doc_scopes`, which only pages that tie their
 * sections to subcommands set. A description that is not the docs text at this
 * version (a binary era, a changelog bullet) is left alone.
 */
export function withDocScopeCoverage(
  record: SymbolRecord,
  scopes: readonly string[],
  covered: readonly string[] | undefined
): SymbolRecord {
  if (!covered || record.description_source !== 'docs' || record.description === '') return record;
  const overridden = new Set(Object.keys(record.scope_descriptions ?? {}));
  if (scopes.every((scope) => covered.includes(scope) || overridden.has(scope))) return record;
  const moved = Object.fromEntries(
    covered.filter((scope) => scopes.includes(scope)).map((scope) => [scope, record.description])
  );
  const scopeDescriptions = { ...moved, ...record.scope_descriptions };
  const next: SymbolRecord = { ...record, description: '' };
  delete next.description_source;
  if (Object.keys(scopeDescriptions).length > 0) {
    next.scope_descriptions = Object.fromEntries(
      Object.entries(scopeDescriptions).sort(([a], [b]) => a.localeCompare(b))
    );
  } else delete next.scope_descriptions;
  return next;
}

/** Canonical key order + omits the optional fields when they don't apply. */
function finalizeRecord(input: SymbolRecord & { first_seen_estimated: boolean }): SymbolRecord {
  return {
    symbol: input.symbol,
    type: input.type,
    first_seen: input.first_seen,
    ...(input.first_seen_estimated ? { first_seen_estimated: true } : {}),
    removed_in: input.removed_in,
    status: input.status,
    provenance: input.provenance,
    confidence: input.confidence,
    description: input.description,
    ...(input.description_source ? { description_source: input.description_source } : {}),
    source_url: input.source_url,
    category: input.category,
    // ⚠️ This function REBUILDS the record field by field, so anything not named here
    // is dropped — silently, since the input is already a SymbolRecord. `direction` is
    // spread on its own because `null` is a MEANING (not observable at this version),
    // not an absence, and `?? {}` on a nullish check would delete it.
    ...(input.family ? { family: input.family } : {}),
    ...(input.direction !== undefined ? { direction: input.direction } : {}),
    ...(input.scope_descriptions ? { scope_descriptions: input.scope_descriptions } : {}),
  };
}

/**
 * Overlays the official docs lane onto the collected changelog symbols and adds
 * docs-only symbols. Description priority: docs -> introducing bullet -> empty.
 * `first_seen`: a docs `min-version` (authoritative) or an introducing bullet
 * anchors it (confidence "high"); an incidental-only mention or a docs page
 * without a min-version leaves it an upper bound (`first_seen_estimated`,
 * confidence "medium") for the binary lane to correct. An estimate is frozen against
 * the prior dataset before and after the binary lane (see freezeEstimatedFirstSeen).
 */
export function enrichSymbols(
  collected: Map<string, CollectedSymbol>,
  docs: DocsIndex,
  latestVersion: string
): SymbolRecord[] {
  const docByKey = new Map(docs.symbols.map((entry) => [`${entry.type}:${entry.symbol}`, entry]));
  const records: SymbolRecord[] = [];

  for (const [key, { record, introducing }] of collected) {
    const doc = docByKey.get(key);
    const observed = record.first_seen;
    let firstSeen = observed;
    let estimated: boolean;
    if (doc?.doc_min_version) {
      // earliest evidence wins if the changelog observed it before the doc's min-version
      firstSeen =
        compareVersionsAsc(doc.doc_min_version, observed) < 0 ? doc.doc_min_version : observed;
      estimated = false;
    } else {
      estimated = !introducing;
    }
    // A docs row with no description (every mod_method row) must not erase the
    // changelog's. No other type has one: the generic parser drops such rows.
    const describes =
      introducing && bulletDescribes(record.description, record.symbol, record.type);
    const description = doc?.description ? doc.description : describes ? record.description : '';
    records.push(
      finalizeRecord({
        symbol: record.symbol,
        type: record.type,
        first_seen: firstSeen,
        first_seen_estimated: estimated,
        removed_in: null,
        status: 'active',
        provenance: 'changelog',
        confidence: estimated ? 'medium' : 'high',
        description,
        description_source: doc?.description ? 'docs' : description ? 'changelog' : undefined,
        source_url: record.source_url,
        category: record.category,
        ...(doc?.scope_descriptions ? { scope_descriptions: doc.scope_descriptions } : {}),
      })
    );
  }

  for (const entry of docs.symbols) {
    if (collected.has(`${entry.type}:${entry.symbol}`)) {
      continue;
    }
    const hasMin = Boolean(entry.doc_min_version);
    records.push(
      finalizeRecord({
        symbol: entry.symbol,
        type: entry.type,
        first_seen: hasMin ? (entry.doc_min_version as string) : latestVersion,
        first_seen_estimated: !hasMin,
        removed_in: null,
        status: 'active',
        provenance: 'docs',
        confidence: hasMin ? 'high' : 'medium',
        description: entry.description,
        description_source: entry.description ? 'docs' : undefined,
        source_url: docUrl(entry.doc_page),
        // A page-declared category wins over the name-based guess. categorize()
        // sees only the symbol name, so it cannot tell a `~/.claude.json`
        // global-config key from a `settings.json` one — they look identical and
        // differ only by which file reads them, which is a fact the page states
        // and the name never carries.
        category: entry.category ?? categorize(entry.symbol, entry.type),
        ...(entry.scope_descriptions ? { scope_descriptions: entry.scope_descriptions } : {}),
      })
    );
  }

  return records;
}

/**
 * Fills an EMPTY description from the maintainer-audited binary table
 * (PROMOTED_BINARY_SYMBOLS), and returns the record untouched otherwise.
 *
 * The audit was reachable only from the binary-only append below, so a symbol
 * another lane also named published with no description at all while its audited
 * `--help` text sat unused. `--kill-session-after-min` and
 * `--use-anthropic-git-proxy` both shipped empty that way, and a 2.1.275 bug-fix
 * bullet naming `--drain-wait-sec` replaced its full description with an empty one.
 *
 * Only an empty description is filled, so a docs page or an introducing bullet
 * still wins — this adds text where the dataset had none and never overwrites a
 * lane. `provenance` is deliberately left alone: it names the lane that
 * establishes the symbol, and a changelog entry naming a flag is the stronger
 * claim (check-auto-merge's PROVENANCE_RANK), so only `description_source`
 * credits the text.
 *
 * A symbol with a per-version description TIMELINE is skipped, because
 * assembleSnapshots resolves those from the archived binaries per version. One
 * audited string would stamp the tip's answer on every snapshot the symbol is live
 * at, which is the anachronism the description guard exists to prevent. (describeAt
 * leaves a version BEFORE the first era empty rather than filling it, so the skip
 * trades a tip-era string for a gap in the oldest snapshots, and that is the trade
 * invariant 4 asks for.) It leaves the audit doing what only it can: the runner
 * flags have no timeline at all, since the `--help` sweep that built the timelines
 * never reached the subcommand.
 *
 * An EMPTY era array counts as no timeline, matching how describeAt reads the same
 * map, so a symbol cannot fall between the two and end up with no description from
 * either.
 */
function describeFromPromotion(
  record: SymbolRecord,
  obs: BinaryObservation,
  binaryDescriptions?: BinaryDescriptions['descriptions']
): SymbolRecord {
  if (record.description !== '') return record;
  const key = `${obs.type}:${obs.symbol}`;
  if (binaryDescriptions?.[key]?.length) return record;
  const promo = promotionFor(obs.type, obs.symbol);
  if (promo === undefined) return record;
  return finalizeRecord({
    ...record,
    first_seen_estimated: record.first_seen_estimated === true,
    description: promo.description,
    description_source: promo.description_source,
  });
}

/** The types SYMBOL_PATTERNS reads from changelog prose that the binary lane also extracts. */
const CORROBORATED_TYPES: ReadonlySet<ExtractedSymbolType> = new Set([
  'cli_flag',
  'command',
  'env_var',
]);

/**
 * `type:symbol` keys the changelog alone may publish, although the binary lane never
 * observed them. Each one is audited: a real Claude Code symbol that the extractor
 * cannot see. Fix the extractor rather than add an entry when the miss is a pattern.
 */
export const CHANGELOG_ONLY_SYMBOLS: ReadonlySet<string> = new Set<string>([]);

/**
 * Returns a test for a changelog symbol that nothing but the changelog supports. A
 * backticked token in a bullet proves only that the bullet names it, and the names are
 * often another tool's (`GIT_SSH`, `SIGTERM`, `/proc`). So a cli_flag, command or
 * env_var publishes from the changelog only when the docs index or the binary lane also
 * has it, or when it is in CHANGELOG_ONLY_SYMBOLS. The binary test is structural: an
 * observation of the same `type:symbol`, never the token appearing somewhere in the
 * bundle, because nearly every token does. A withheld symbol is not lost: it publishes
 * once a binary shows it. check-coverage applies the same test, so the two agree.
 * `audited` defaults to CHANGELOG_ONLY_SYMBOLS. Tests pass their own set, so the
 * audited path stays tested while the list is empty.
 */
export function uncorroboratedBy(
  docs: DocsIndex,
  binary: BinaryObservations,
  audited: ReadonlySet<string> = CHANGELOG_ONLY_SYMBOLS
): (type: string, symbol: string) => boolean {
  const corroborated = new Set([
    ...docs.symbols.map((entry) => `${entry.type}:${entry.symbol}`),
    ...binary.symbols.map((obs) => `${obs.type}:${obs.symbol}`),
    ...audited,
  ]);
  return (type, symbol) =>
    CORROBORATED_TYPES.has(type as ExtractedSymbolType) && !corroborated.has(`${type}:${symbol}`);
}

/**
 * Overlays the binary lane onto the changelog+docs records. Three effects, all
 * grounded in positive extraction evidence (the symbol literally appeared in that
 * version's bundle):
 *
 *  - first_seen correction — when the binary observed a shared symbol EARLIER
 *    than its current first_seen, the earlier version wins and the upper-bound
 *    flag is cleared (confidence -> high). Same "earliest evidence wins" rule the
 *    docs overlay applies to a doc min-version. The one later move: a mod_method
 *    ESTIMATE inside the observation's proved absence (`absent_since`) moves to
 *    the first sighting, because the binary refutes it.
 *  - binary-only additions — a symbol no other lane knows is appended as
 *    provenance:"binary" / status:"needs_review" (null source_url, empty
 *    description, confidence "medium"), carrying the observation's conservative
 *    `removed_in` (null unless it cleanly disappeared pre-cliff, or the raw text of
 *    every later release proves it gone; see computeTextRemoval). A mod_method
 *    lands status:"active" instead: its dispatch-table key is read by AST. Env vars are
 *    gated to first-party ones (isPublishableBinaryEnv); flags proved only by a
 *    subcommand's argv switch publish with their `scopes` when containment
 *    established the owning invocation and are withheld otherwise
 *    (isPublishableBinaryFlag), and the rest are first-party by the extractor's
 *    registration/registry evidence. A symbol
 *    a maintainer has audited (PROMOTED_BINARY_SYMBOLS) is instead published
 *    active/high with a first-party description (still provenance:"binary").
 *  - audited descriptions on a SHARED record — the only effect that reaches a
 *    record the binary lane does not own. A record another lane claimed but left
 *    with an empty description takes the audited text, and nothing else about it
 *    moves (describeFromPromotion).
 *
 * Shared (changelog/docs) records keep their own removed_in — the binary lane
 * only corrects first_seen on them (earlier, or later for a refuted estimate),
 * never their lifecycle end;
 * the changelog stays the sole removal authority for confirmed symbols. The one
 * exception is a mod_method, whose removal only the binary can show: the changelog
 * never retracts a mention (see withModObservations for the documented case).
 */
export function enrichWithBinary(
  records: SymbolRecord[],
  binary: BinaryObservations,
  binaryDescriptions?: BinaryDescriptions['descriptions']
): SymbolRecord[] {
  const observedByKey = new Map(binary.symbols.map((obs) => [`${obs.type}:${obs.symbol}`, obs]));

  const merged = records.map((record) => {
    const obs = observedByKey.get(`${record.type}:${record.symbol}`);
    if (!obs) {
      return record;
    }
    const promoted = describeFromPromotion(record, obs, binaryDescriptions);
    // A mod method's removal comes from the binary: the changelog never retracts a
    // mention, so without this a changelog-named method would outlive the dispatch
    // table that proved it. A documented method never gets here with a removal —
    // see withModObservations. Every AST_TYPES type is the same case.
    const described =
      AST_TYPES.has(obs.type) && obs.removed_in !== null && promoted.removed_in === null
        ? finalizeRecord({
            ...promoted,
            first_seen_estimated: promoted.first_seen_estimated === true,
            removed_in: obs.removed_in,
          })
        : promoted;
    const estimated = described.first_seen_estimated === true;
    const redateTo = binaryRedateVersion(obs, estimated);
    // A sighting at the estimate's own version proves that date too, so it anchors
    // an ESTIMATE as an earlier one does. The estimate is frozen before this lane, so
    // without this a symbol that docs and the binary first show in one release would
    // stay estimated for good. An anchored date is only ever moved earlier.
    if (redateTo === null) return described;
    const order = compareVersionsAsc(redateTo, described.first_seen);
    // A later sighting refutes an ESTIMATE only where the binary proved the symbol
    // absent at the estimate's release. A bare later sighting proves nothing: most
    // lanes cannot show absence, and an estimate is an upper bound, not a guess.
    const refuted =
      estimated &&
      order > 0 &&
      obs.absent_since !== undefined &&
      compareVersionsAsc(obs.absent_since, described.first_seen) <= 0;
    if (!refuted && (order > 0 || (order === 0 && !estimated))) {
      return described;
    }
    // A switch-case-only observation is subcommand-scoped, so it says nothing about
    // when the top-level flag of the same name appeared — it must not re-date an
    // ANCHORED date. This stays gated on the scope caveat itself, NOT on
    // publishability: a scoped flag publishes now, but `--capacity` is still one
    // record spanning both `remote-control` (older, from docs) and
    // `self-hosted-runner` (2.1.224), and the runner's sighting is the wrong answer
    // to "when did --capacity appear?". An ESTIMATE is a different matter — the
    // sighting refutes the bound, so a complete-scope observation may correct it.
    // binaryRedateVersion applies that rule, and the matching one for aliases.
    // Binary saw the symbol earlier than any other lane — earliest evidence wins —
    // or, for a refuted estimate, the first sighting after a proved absence.
    return finalizeRecord({
      ...described,
      first_seen: redateTo,
      first_seen_estimated: false,
      confidence: 'high',
    });
  });

  const known = new Set(records.map((record) => `${record.type}:${record.symbol}`));
  for (const obs of binary.symbols) {
    if (known.has(`${obs.type}:${obs.symbol}`)) {
      continue;
    }
    // A config key's internal-ness lives in its description, which categorize()
    // never sees; every other type it handles from the name alone.
    const baseCategory =
      obs.type === 'config_key'
        ? binaryConfigCategory(binaryDescriptions?.[`${obs.type}:${obs.symbol}`], obs.last_seen)
        : categorize(obs.symbol, obs.type);
    if (obs.type === 'env_var' && !isPublishableBinaryEnv(obs.symbol, baseCategory)) {
      // An external env var Claude Code merely reads — left unpublished by omission.
      continue;
    }
    if (!isPublishableBinaryFlag(obs)) {
      // Claude Code's own flag, proved only by a subcommand's argv switch AND with
      // no scope established for it — publishing it into a flat namespace would
      // claim it works on bare `claude`. Recorded in binary-observations.json.
      continue;
    }
    // A maintainer-audited symbol graduates from the needs_review default to
    // active with a first-party description; everything else stays needs_review.
    const promo = promotionFor(obs.type, obs.symbol);
    // Every AST_TYPES type is read by AST under a floor guard — the standard
    // control_message records meet, not the regex-lane evidence that keeps other
    // binary-only symbols at needs_review.
    const settled = promo !== undefined || AST_TYPES.has(obs.type);
    merged.push(
      finalizeRecord({
        symbol: obs.symbol,
        type: obs.type,
        first_seen: obs.first_seen,
        first_seen_estimated: false,
        removed_in: obs.removed_in,
        status: settled ? 'active' : 'needs_review',
        provenance: 'binary',
        confidence: promo ? 'high' : 'medium',
        description: promo ? promo.description : '',
        description_source: promo ? promo.description_source : undefined,
        source_url: null,
        category:
          obs.type === 'env_var'
            ? binaryEnvCategory(obs.symbol, baseCategory)
            : obs.type === 'cli_flag'
              ? binaryFlagCategory(obs.hidden_eras, obs.last_seen, baseCategory)
              : baseCategory,
      })
    );
  }

  return merged;
}

/**
 * The control_message records a snapshot at `version` should carry.
 *
 * Every value that moves is resolved AT that version rather than taken from the
 * observation's latest state — direction, description and the evidence the grade is
 * built from all change across the archive, and reading the newest value would stamp
 * today's answer on an older snapshot.
 *
 * Availability is presence in the window: the lane observed the subtype at or before
 * this version and had not seen it disappear. `removed_in` is the version it was first
 * absent from, so a snapshot AT that version no longer carries it.
 */
export function controlRecordsFor(
  version: string,
  observations: readonly ControlObservation[]
): SymbolRecord[] {
  const records: SymbolRecord[] = [];
  for (const observation of observations) {
    if (compareVersionsAsc(observation.first_seen, version) > 0) continue;
    if (observation.removed_in !== null && compareVersionsAsc(observation.removed_in, version) <= 0)
      continue;

    const dating = controlRecordDating(observation, version);
    const description = eraValueAt(observation.description_eras, version, '');
    records.push(
      finalizeRecord({
        symbol: observation.symbol,
        type: 'control_message',
        family: observation.family,
        direction: eraValueAt(observation.direction_eras, version, null),
        first_seen: observation.first_seen,
        first_seen_estimated: dating.first_seen_estimated,
        removed_in: observation.removed_in,
        status: 'active',
        provenance: 'binary',
        confidence: dating.confidence,
        description,
        // Omitted rather than set empty when there is no description at this version:
        // `description_source` names the lane that SUPPLIED one, so carrying it beside
        // an empty string would credit a lane for text it did not provide.
        ...(description === '' ? {} : { description_source: 'binary' as const }),
        source_url: null,
        category: 'control-protocol',
      })
    );
  }
  return records;
}

/**
 * Freezes a floating first_seen ESTIMATE against the prior dataset. A docs-only
 * symbol with no date evidence gets `latestVersion` as its upper bound, which
 * would otherwise creep forward to the newest release on every scrape (pure
 * churn). Once a lane anchors a symbol its estimate is cleared, so this only
 * touches records still `first_seen_estimated` — and only pulls first_seen
 * EARLIER, to the version we already recorded it at (our own committed history is
 * the timeline). buildEnrichedSnapshots runs it before the binary lane, so that lane
 * compares its sighting with the frozen date and not with the tip, and again after. A newly-seen estimate has no prior entry
 * and stays at `latestVersion`, freezing there for every subsequent scrape.
 */
export function freezeEstimatedFirstSeen(
  records: SymbolRecord[],
  priorFirstSeen: ReadonlyMap<string, string>
): SymbolRecord[] {
  return records.map((record) => {
    if (!record.first_seen_estimated) return record;
    const prior = priorFirstSeen.get(`${record.type}:${record.symbol}`);
    return prior !== undefined && compareVersionsAsc(prior, record.first_seen) < 0
      ? { ...record, first_seen: prior }
      : record;
  });
}

/**
 * Production snapshots: changelog symbols enriched with the official docs lane,
 * then overlaid with the binary lane when `binary` observations are supplied,
 * then retired per the changelog-removal lane (the curated list plus the
 * announced removals that the binary corroborates). The binary overlay is
 * optional so the changelog+docs contract (and its tests) stays exercisable on
 * its own; production always supplies it. Removals apply last so a confirmed
 * retirement wins over whatever lane last touched the record's `removed_in`.
 */
export function buildEnrichedSnapshots(
  blocks: ChangelogBlock[],
  docs: DocsIndex,
  binary?: BinaryObservations,
  priorFirstSeen?: ReadonlyMap<string, string>,
  binaryDescriptions?: BinaryDescriptions['descriptions'],
  control?: readonly ControlObservation[],
  mods?: readonly ModObservation[],
  modEvents?: readonly ModObservation[],
  modRenderSites?: readonly ModObservation[],
  modElements?: readonly ModObservation[],
  hookEvents?: readonly ModObservation[],
  models?: readonly ModObservation[],
  betaHeaders?: readonly ModObservation[],
  docsHistory?: DocsHistory['descriptions']
): VersionSnapshot[] {
  const collected = collectChangelogSymbols(blocks);
  const latest =
    blocks.map((block) => block.version).sort((a, b) => compareVersionsAsc(b, a))[0] ?? '';
  // `mods` undefined means data/mod-observations.json does not exist yet, and then no
  // lane publishes a mod_method record. The docs and changelog lanes would otherwise
  // publish them through the release bot, dated at the tip, before the data PR that
  // carries their binary dates — see the opt-in in backfill-binary.ts. An empty list
  // closes the gate too: past the floor the distiller cannot produce one. Each other
  // mod_* type, hook_event, model and beta_header has its own file and the same gate.
  const publishMods = mods !== undefined && mods.length > 0;
  const publishModEvents = modEvents !== undefined && modEvents.length > 0;
  const publishModRenderSites = modRenderSites !== undefined && modRenderSites.length > 0;
  const publishModElements = modElements !== undefined && modElements.length > 0;
  const publishHookEvents = hookEvents !== undefined && hookEvents.length > 0;
  const publishModels = models !== undefined && models.length > 0;
  const publishBetaHeaders = betaHeaders !== undefined && betaHeaders.length > 0;
  const enriched = enrichSymbols(collected, docs, latest).filter(
    (record) =>
      (publishMods || record.type !== 'mod_method') &&
      (publishModEvents || record.type !== 'mod_event') &&
      (publishModRenderSites || record.type !== 'mod_render_site') &&
      (publishModElements || record.type !== 'mod_element') &&
      (publishHookEvents || record.type !== 'hook_event') &&
      (publishModels || record.type !== 'model') &&
      (publishBetaHeaders || record.type !== 'beta_header')
  );
  // The changelog-only gate needs the binary lane, so the changelog+docs contract
  // without it publishes as before.
  const uncorroborated = binary ? uncorroboratedBy(docs, binary) : () => false;
  // Freeze BEFORE the binary lane as well as after it. The binary lane re-dates an
  // estimate to any sighting earlier than its first_seen, and an unfrozen estimate
  // still sits at the tip. So a sighting later than the frozen date but earlier
  // than the tip moved the record LATER and cleared the estimate, and the freeze
  // below then skipped it: CLAUDE_PLUGIN_DATA went from 2.1.210 to 2.1.319.
  const freeze = (records: SymbolRecord[]) =>
    priorFirstSeen ? freezeEstimatedFirstSeen(records, priorFirstSeen) : records;
  const corroborated = freeze(
    enriched.filter((record) => !uncorroborated(record.type, record.symbol))
  );
  const withBinary = binary
    ? enrichWithBinary(
        corroborated,
        withTypedModObservations(
          withTypedModObservations(
            withTypedModObservations(
              withTypedModObservations(
                withTypedModObservations(
                  withModEventObservations(
                    withModObservations(binary, mods, modMethodsDocumented(docs)),
                    publishModEvents ? modEvents : undefined,
                    mods,
                    documentedOfType(docs, 'mod_event')
                  ),
                  'mod_render_site',
                  publishModRenderSites ? modRenderSites : undefined,
                  documentedOfType(docs, 'mod_render_site')
                ),
                'mod_element',
                publishModElements ? modElements : undefined,
                documentedOfType(docs, 'mod_element')
              ),
              'hook_event',
              publishHookEvents ? hookEvents : undefined,
              documentedOfType(docs, 'hook_event')
            ),
            'model',
            publishModels ? models : undefined,
            // No docs page lists model ids, so the binary is the removal authority for all.
            new Set()
          ),
          'beta_header',
          publishBetaHeaders ? betaHeaders : undefined,
          // No docs page lists beta headers, so the binary is the removal authority.
          new Set()
        ),
        binaryDescriptions
      )
    : enriched;
  const withRemovals = applyChangelogRemovals(
    withBinary,
    changelogRemovals(
      removalCandidatesFromBlocks(blocks),
      binary,
      blocks.map((block) => block.version)
    )
  );
  const withDeprecations = applyChangelogDeprecations(withRemovals);
  const frozen = freeze(withDeprecations);
  const snapshots = assembleSnapshots(
    frozen,
    blocks,
    binaryDescriptions,
    binaryScopeMap(binary),
    binaryHiddenMap(binary),
    binary?.observedVersions,
    new Map(
      docs.symbols.flatMap((entry) =>
        entry.doc_scopes ? [[`${entry.type}:${entry.symbol}`, entry.doc_scopes] as const] : []
      )
    ),
    docsHistory
  );

  // Control records join at SNAPSHOT level, not in the flat record list the other
  // lanes share. They have to: direction, description and confidence are all resolved
  // per version, so one record cannot stand for every snapshot the way a flag's does.
  if (!control || control.length === 0) return snapshots;
  return snapshots.map((snapshot) => ({
    ...snapshot,
    symbols: [...snapshot.symbols, ...controlRecordsFor(snapshot.version, control)].sort(
      compareSymbolRecords
    ),
  }));
}

/** The symbols of one type that the docs index lists. */
const documentedOfType = (
  docs: DocsIndex,
  type: DocsIndex['symbols'][number]['type']
): ReadonlySet<string> =>
  new Set(docs.symbols.filter((entry) => entry.type === type).map((e) => e.symbol));

/** The mod methods the docs index lists. */
const modMethodsDocumented = (docs: DocsIndex): ReadonlySet<string> =>
  documentedOfType(docs, 'mod_method');

/**
 * The binary observations with each mods event added as a `mod_event` observation.
 *
 * Two sources, both binary. The event list's literals are the event-only names. A
 * DOCUMENTED event that the list does not name literally is a method event: the list
 * spreads the method list in, and the docs say every method is also an event. Such an
 * event takes the window of the method `$.<name>`, because the method's presence is
 * what puts it in the list. `ui.close` is the case: the docs table lists it as an
 * event, and the binary names it only as a method. An undocumented method event gets
 * no record, so the method records are not repeated as events.
 *
 * As for methods, a documented event keeps no binary removal. Neither does an event
 * whose name is a live method: by the same docs rule it is still an event, only now
 * reached through the method spread rather than a literal.
 */
function withModEventObservations(
  binary: BinaryObservations,
  events: readonly ModObservation[] | undefined,
  mods: readonly ModObservation[] | undefined,
  documented: ReadonlySet<string>
): BinaryObservations {
  if (!events || events.length === 0) return binary;
  const literal = new Set(events.map((obs) => obs.symbol));
  const asEvents = (mods ?? []).map((obs) => ({ ...obs, symbol: obs.symbol.slice(2) }));
  const liveMethods = new Set(
    asEvents.filter((obs) => obs.removed_in === null).map((obs) => obs.symbol)
  );
  const methodEvents = asEvents.filter(
    (obs) => documented.has(obs.symbol) && !literal.has(obs.symbol)
  );
  // A literal event whose name is also a method existed as an event from the method's
  // first sighting too, so it keeps the earlier of the two dates.
  const methodFirstSeen = new Map(asEvents.map((obs) => [obs.symbol, obs.first_seen]));
  const literalEvents = events.map((obs) => {
    const method = methodFirstSeen.get(obs.symbol);
    return method !== undefined && compareVersionsAsc(method, obs.first_seen) < 0
      ? { ...obs, first_seen: method }
      : obs;
  });
  return {
    ...binary,
    symbols: [
      ...binary.symbols,
      ...[...literalEvents, ...methodEvents].map((obs) => ({
        symbol: obs.symbol,
        type: 'mod_event' as const,
        first_seen: obs.first_seen,
        last_seen: obs.last_seen,
        removed_in:
          documented.has(obs.symbol) || liveMethods.has(obs.symbol) ? null : obs.removed_in,
      })),
    ],
  };
}

/**
 * The binary observations with each mods render site or element, each hook event, each
 * model, or each beta header added as an observation of `type`. As for methods and events, a documented one keeps
 * no binary removal.
 */
function withTypedModObservations(
  binary: BinaryObservations,
  type: 'mod_render_site' | 'mod_element' | 'hook_event' | 'model' | 'beta_header',
  observations: readonly ModObservation[] | undefined,
  documented: ReadonlySet<string>
): BinaryObservations {
  if (!observations || observations.length === 0) return binary;
  return {
    ...binary,
    symbols: [
      ...binary.symbols,
      ...observations.map((obs) => ({
        symbol: obs.symbol,
        type,
        first_seen: obs.first_seen,
        last_seen: obs.last_seen,
        removed_in: documented.has(obs.symbol) ? null : obs.removed_in,
      })),
    ],
  };
}

/**
 * The binary observations with each mod method added as a `mod_method` observation.
 *
 * A documented method keeps no binary removal. `ui.resolve` left the dispatch table
 * at 2.1.267 and the docs still list it as a method: the docs row is current
 * first-party evidence, and the table is not the only place a method can live.
 */
function withModObservations(
  binary: BinaryObservations,
  mods: readonly ModObservation[] | undefined,
  documented: ReadonlySet<string>
): BinaryObservations {
  if (!mods || mods.length === 0) return binary;
  return {
    ...binary,
    symbols: [
      ...binary.symbols,
      ...mods.map((obs) => ({
        symbol: obs.symbol,
        type: 'mod_method' as const,
        first_seen: obs.first_seen,
        last_seen: obs.last_seen,
        removed_in: documented.has(obs.symbol) ? null : obs.removed_in,
        ...(obs.absent_since === undefined ? {} : { absent_since: obs.absent_since }),
      })),
    ],
  };
}

/**
 * Binary-proved scopes keyed `type:symbol`, for assembleSnapshots to union with
 * the curated table. Only observations that actually carry scopes appear, so a
 * run without the binary lane behaves exactly as before.
 *
 * `from` is the observation's first_seen — the earliest archived binary whose
 * parser proved the scope — and it bounds the claim below. The scope SET is a
 * union over the observation window rather than a per-version timeline, which is
 * exact as long as the set does not change inside that window; at 2.1.224-2.1.226
 * none of the 43 scoped flags changes. Should a flag ever move between
 * subcommands mid-window, this would apply the later scope from `from` onward,
 * and the fix would be scope eras alongside the description ones.
 */
/** Per-flag `--help` visibility timelines, keyed `type:symbol`. */
function binaryHiddenMap(binary?: BinaryObservations): ReadonlyMap<string, readonly HiddenEra[]> {
  const out = new Map<string, readonly HiddenEra[]>();
  for (const obs of binary?.symbols ?? []) {
    if (obs.hidden_eras?.length) out.set(`${obs.type}:${obs.symbol}`, obs.hidden_eras);
  }
  return out;
}

function binaryScopeMap(binary?: BinaryObservations): ReadonlyMap<string, BinaryScopeWindow> {
  const out = new Map<string, BinaryScopeWindow>();
  for (const obs of binary?.symbols ?? []) {
    if (obs.scopes?.length) {
      out.set(`${obs.type}:${obs.symbol}`, {
        from: obs.first_seen,
        scopes: obs.scopes,
        ...(obs.scope_first_seen ? { scopeFrom: obs.scope_first_seen } : {}),
      });
    }
  }
  return out;
}

/**
 * Loads `data/docs.json`, the committed docs lane. ANY failure — a missing
 * file, malformed/truncated JSON, a permission error — throws, so the scrape
 * fails loudly rather than silently regenerating an incomplete dataset (one
 * that drops every docs-only symbol and reverts descriptions to changelog text)
 * that still passes validation. docs.json is committed and produced by
 * `npm run fetch-docs`; its absence during a scrape is an error, not a
 * fall-back.
 */
export async function loadDocsIndex(path: string): Promise<DocsIndex> {
  return JSON.parse(await readFile(path, 'utf-8')) as DocsIndex;
}

/**
 * Guards the normal scrape path against a *valid but empty* docs index — e.g.
 * fetch-docs succeeded but an upstream table-shape change stopped the parser
 * from matching anything, so `symbols` is `[]`. Enriching against that silently
 * drops every docs-only symbol and description while validation still passes,
 * producing valid-but-incomplete data. Throws so the scrape fails loudly.
 */
export function assertNonEmptyDocs(docs: DocsIndex, path: string): void {
  if (docs.symbols.length === 0) {
    throw new Error(
      `Docs index ${path} has 0 symbols — the docs parser likely broke on an upstream ` +
        `table-shape change. Re-run "npm run fetch-docs" and inspect it.`
    );
  }
}

/**
 * Builds the data/index.json shape from a set of version snapshots: the
 * list of tracked versions sorted numerically descending (newest first) and
 * the newest one called out as `latest`.
 */
export function buildIndex(snapshots: VersionSnapshot[]): SymbolIndex {
  const versions = snapshots
    .map((snapshot) => snapshot.version)
    .sort((a, b) => compareVersionsAsc(b, a));

  return {
    schemaVersion: SCHEMA_VERSION,
    latest: versions[0] ?? '',
    versions,
  };
}

interface SnapshotFile {
  claudeCodeVersion: string;
  schemaVersion: string;
  symbols: SymbolRecord[];
}

function toSnapshotFile(snapshot: VersionSnapshot): SnapshotFile {
  return {
    claudeCodeVersion: snapshot.version,
    schemaVersion: SCHEMA_VERSION,
    symbols: snapshot.symbols,
  };
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
}

/** The committed docs lane — the only docs source; not CLI-overridable. */
const DOCS_PATH = 'data/docs.json';
/** The committed binary lane — the distilled binary evidence; not CLI-overridable. */
const BINARY_OBSERVATIONS_PATH = 'data/binary-observations.json';
/**
 * The committed control-request observations; written only by an opt-in backfill.
 *
 * Overridable via `CLAUSTODIAN_CONTROL_OBSERVATIONS_PATH` for tests ONLY. Once the file
 * is committed it is always present, so the regression guard's file-absent and
 * file-empty arms are otherwise unreachable from a test that drives `main()` — the seam
 * lets a test point at a temp path it controls rather than the committed one.
 */
const controlObservationsPath = (): string =>
  process.env.CLAUSTODIAN_CONTROL_OBSERVATIONS_PATH ?? 'data/control-observations.json';
/** The committed mod observations, with the same test seam as the control file. */
const modObservationsPath = (): string =>
  process.env.CLAUSTODIAN_MOD_OBSERVATIONS_PATH ?? 'data/mod-observations.json';
/** The committed mod element observations, with the same test seam. */
const modElementObservationsPath = (): string =>
  process.env.CLAUSTODIAN_MOD_ELEMENT_OBSERVATIONS_PATH ?? 'data/mod-element-observations.json';
/** The committed mod render site observations, with the same test seam. */
const modRenderSiteObservationsPath = (): string =>
  process.env.CLAUSTODIAN_MOD_RENDER_SITE_OBSERVATIONS_PATH ??
  'data/mod-render-site-observations.json';
/** The committed beta header observations, with the same test seam. */
const betaHeaderObservationsPath = (): string =>
  process.env.CLAUSTODIAN_BETA_HEADER_OBSERVATIONS_PATH ?? 'data/beta-header-observations.json';
/** The committed model observations, with the same test seam. */
const modelObservationsPath = (): string =>
  process.env.CLAUSTODIAN_MODEL_OBSERVATIONS_PATH ?? 'data/model-observations.json';
/** The committed hook event observations, with the same test seam. */
const hookEventObservationsPath = (): string =>
  process.env.CLAUSTODIAN_HOOK_EVENT_OBSERVATIONS_PATH ?? 'data/hook-event-observations.json';
/** The committed mod event observations, with the same test seam. */
const modEventObservationsPath = (): string =>
  process.env.CLAUSTODIAN_MOD_EVENT_OBSERVATIONS_PATH ?? 'data/mod-event-observations.json';
/** The committed per-version description timeline; not CLI-overridable. */
const BINARY_DESCRIPTIONS_PATH = 'data/binary-descriptions.json';
/** The committed data directory; regenerating it must use canonical sources. */
const COMMITTED_DATA_DIR = 'data';

/**
 * Reads the `${type}:${symbol}` -> first_seen map used to freeze floating estimates
 * ([[freezeEstimatedFirstSeen]]) from the snapshot already at the output location
 * (the committed `latest.json` in production).
 *
 * ONLY prior records that were themselves `first_seen_estimated` are included, so
 * the freeze can only carry forward a prior ESTIMATE (a first-party-derived
 * upper bound), never adopt an anchored/hand-set date as if it were one — it
 * keeps this a monotonic "an estimate doesn't creep forward" rule, not a channel
 * for generated output to override the first-party lanes. Best-effort: a missing
 * or malformed file (fresh dir, first backfill) yields an empty map, so estimates
 * fall back to `latestVersion` exactly as before — the freeze never fails the scrape.
 */
async function loadPriorFirstSeen(latestPath: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let raw: string;
  try {
    raw = await readFile(latestPath, 'utf-8');
  } catch {
    return map; // no prior snapshot (fresh output dir) — nothing to freeze against
  }
  try {
    const snapshot = JSON.parse(raw) as { symbols?: Array<Partial<SymbolRecord>> };
    for (const s of snapshot.symbols ?? []) {
      if (s.type && s.symbol && s.first_seen && s.first_seen_estimated === true) {
        map.set(`${s.type}:${s.symbol}`, s.first_seen);
      }
    }
  } catch {
    return new Map(); // malformed prior snapshot — degrade to no freeze, don't crash
  }
  return map;
}

/**
 * The reason to refuse a scrape that would drop every record an opt-in observation
 * file publishes, or null.
 *
 * Two shapes of the same regression, and both must be checked. A MISSING observation
 * file is the obvious one. An EMPTY one is the same loss wearing a different shape:
 * `present` is true, `buildEnrichedSnapshots` attaches nothing, and the records
 * disappear with no error at all.
 *
 * The remedy names the opt-in flag. A plain `backfill-binary` does not write a file
 * that is missing — the flag is what writes it the first time.
 */
function observationRegressionRefusal(
  lane: { path: string; type: SymbolRecord['type']; flag: string },
  observations: { present: boolean; observations: readonly unknown[] },
  priorHad: boolean
): string | null {
  if (!priorHad) return null;
  if (observations.present && observations.observations.length > 0) return null;
  return (
    `${lane.path} is ${observations.present ? 'empty' : 'missing'}, but the ` +
    `previous dataset published ${lane.type} records. Regenerating now would drop ` +
    `every one of them, which downstream reads as a mass removal. Re-run ` +
    `"npm run backfill-binary -- ${lane.flag}" (after a re-extract, which is what fills ` +
    `the cache it reads) before scraping.`
  );
}

/** The control_message case of observationRegressionRefusal. */
export function controlRegressionRefusal(
  control: { present: boolean; observations: readonly ControlObservation[] },
  priorHadControl: boolean
): string | null {
  return observationRegressionRefusal(
    { path: controlObservationsPath(), type: 'control_message', flag: '--control' },
    control,
    priorHadControl
  );
}

/** The mod_method case of observationRegressionRefusal. */
export function modRegressionRefusal(
  mods: { present: boolean; observations: readonly ModObservation[] },
  priorHadMods: boolean
): string | null {
  return observationRegressionRefusal(
    { path: modObservationsPath(), type: 'mod_method', flag: '--mods' },
    mods,
    priorHadMods
  );
}

/** The mod_event case of observationRegressionRefusal. */
export function modEventRegressionRefusal(
  events: { present: boolean; observations: readonly ModObservation[] },
  priorHadEvents: boolean
): string | null {
  return observationRegressionRefusal(
    { path: modEventObservationsPath(), type: 'mod_event', flag: '--mod-events' },
    events,
    priorHadEvents
  );
}

/** The mod_render_site case of observationRegressionRefusal. */
export function modRenderSiteRegressionRefusal(
  sites: { present: boolean; observations: readonly ModObservation[] },
  priorHadSites: boolean
): string | null {
  return observationRegressionRefusal(
    {
      path: modRenderSiteObservationsPath(),
      type: 'mod_render_site',
      flag: '--mod-render-sites',
    },
    sites,
    priorHadSites
  );
}

/** The mod_element case of observationRegressionRefusal. */
export function modElementRegressionRefusal(
  elements: { present: boolean; observations: readonly ModObservation[] },
  priorHadElements: boolean
): string | null {
  return observationRegressionRefusal(
    { path: modElementObservationsPath(), type: 'mod_element', flag: '--mod-elements' },
    elements,
    priorHadElements
  );
}

/** The hook_event case of observationRegressionRefusal. */
export function hookEventRegressionRefusal(
  events: { present: boolean; observations: readonly ModObservation[] },
  priorHadEvents: boolean
): string | null {
  return observationRegressionRefusal(
    { path: hookEventObservationsPath(), type: 'hook_event', flag: '--hook-events' },
    events,
    priorHadEvents
  );
}

/** The model case of observationRegressionRefusal. */
export function modelRegressionRefusal(
  models: { present: boolean; observations: readonly ModObservation[] },
  priorHadModels: boolean
): string | null {
  return observationRegressionRefusal(
    { path: modelObservationsPath(), type: 'model', flag: '--models' },
    models,
    priorHadModels
  );
}

/** The beta_header case of observationRegressionRefusal. */
export function betaHeaderRegressionRefusal(
  betaHeaders: { present: boolean; observations: readonly ModObservation[] },
  priorHadBetaHeaders: boolean
): string | null {
  return observationRegressionRefusal(
    { path: betaHeaderObservationsPath(), type: 'beta_header', flag: '--beta-headers' },
    betaHeaders,
    priorHadBetaHeaders
  );
}

/**
 * Did the previous dataset publish any record of `type`?
 *
 * NOT read off `loadPriorFirstSeen`'s map, which keeps only records carrying
 * `first_seen_estimated: true` — a strictly narrower question that answers no once a
 * date is anchored. A missing prior snapshot is a genuine no; a malformed one is not,
 * hence the warning at the catch.
 */
export async function priorDatasetHasRecordsOfType(
  latestPath: string,
  type: SymbolRecord['type']
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(latestPath, 'utf-8');
  } catch {
    return false;
  }
  let snapshot: { symbols?: Array<Partial<SymbolRecord>> };
  try {
    snapshot = JSON.parse(raw) as { symbols?: Array<Partial<SymbolRecord>> };
  } catch {
    // Degrades to "no", matching `loadPriorFirstSeen` — a corrupt prior snapshot must
    // not fail the scrape that would replace it. That does disable the guard, so say
    // so out loud: silent is the property worth removing here, not the tolerance.
    console.warn(
      `${latestPath} is not readable JSON, so the ${type} regression guard ` +
        `cannot consult it. If a re-extract has already run, verify the next dataset ` +
        `still carries ${type} records before publishing it.`
    );
    return false;
  }
  return (snapshot.symbols ?? []).some((s) => s.type === type);
}

/** Did the previous dataset publish any `control_message` record? */
export const priorDatasetHasControlRecords = (latestPath: string): Promise<boolean> =>
  priorDatasetHasRecordsOfType(latestPath, 'control_message');

interface CliOptions {
  changelogPath?: string;
  outDir: string;
  all: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { outDir: 'data', all: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--changelog' || arg === '--out') {
      const value = argv[i + 1];
      // Error rather than silently dropping the flag: a bare `--out` (no path)
      // would otherwise fall through to the default outDir "data" and silently
      // regenerate the committed dataset (assertCanonicalSourcesForCommittedData
      // only guards the --changelog case). Mirrors backfill-binary.ts parseArgs.
      if (value === undefined) {
        throw new Error(`${arg} requires a path argument (e.g. "${arg} <path>").`);
      }
      if (arg === '--changelog') options.changelogPath = value;
      else options.outDir = value;
      i++;
    } else if (arg === '--all') {
      options.all = true;
    }
  }

  return options;
}

/**
 * Provenance guard: the committed dataset must be regenerated only from
 * canonical sources — the official changelog fetch and the committed
 * `data/docs.json`. `--changelog` (a local file, for in-process CLI tests that
 * write to a scratch `--out`) is refused when the target is the committed
 * `data/` directory, so shipped data can't be produced from a local override.
 */
export function assertCanonicalSourcesForCommittedData(
  outDir: string,
  changelogPath: string | undefined
): void {
  // Resolve both paths so equivalent spellings (data, data/, ./data, an absolute
  // path) are all caught, not just the literal string.
  const writesCommittedData = resolve(outDir) === resolve(COMMITTED_DATA_DIR);
  if (writesCommittedData && changelogPath !== undefined) {
    throw new Error(
      `Refusing to regenerate the committed ${COMMITTED_DATA_DIR}/ directory from a local ` +
        `--changelog override; the shipped dataset must come from the official CHANGELOG.md ` +
        `fetch. Use --changelog only with a scratch --out (as the CLI tests do).`
    );
  }
}

export async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  assertCanonicalSourcesForCommittedData(options.outDir, options.changelogPath);
  const md = await loadChangelog(options.changelogPath);

  const blocks = parseChangelog(md);
  const docs = await loadDocsIndex(DOCS_PATH);
  assertNonEmptyDocs(docs, DOCS_PATH);
  // Defense-in-depth integrity check on the committed docs.json.
  assertOfficialDocs(docs);
  const binary = await loadBinaryObservations(BINARY_OBSERVATIONS_PATH);
  assertBinaryObservations(binary, BINARY_OBSERVATIONS_PATH);
  const binaryDescriptions = await loadBinaryDescriptions(BINARY_DESCRIPTIONS_PATH);
  assertBinaryDescriptions(binaryDescriptions, BINARY_DESCRIPTIONS_PATH);
  // Absent until its seed data PR lands; every snapshot then uses the tip docs text.
  const docsHistory = await loadDocsHistory(DOCS_HISTORY_PATH);
  // Freeze floating first_seen estimates against the snapshot already at the
  // output location (the committed latest.json when regenerating data/).
  const priorFirstSeen = await loadPriorFirstSeen(join(options.outDir, 'latest.json'));

  // Absence is legitimate exactly once — before the first re-extract that runs the
  // control lane, `backfill-binary` writes no observation file. After that it is a
  // regression: losing the file would remove every control record from the next
  // dataset, and downstream a vanished symbol reads as a removal. The prior dataset
  // is the only thing that can tell the two apart, so it decides.
  //
  // An emptied file is the same failure wearing a different shape: `present` is true,
  // `buildEnrichedSnapshots` attaches nothing, and every record disappears without an
  // error. Both arms are checked, so neither can pass as the legitimate first run.
  const priorPath = join(options.outDir, 'latest.json');
  const control = await loadControlObservations(controlObservationsPath());
  const controlRefusal = controlRegressionRefusal(
    control,
    await priorDatasetHasControlRecords(priorPath)
  );
  if (controlRefusal) throw new Error(controlRefusal);
  // The same guard for mod_method records, whose observation file is opt-in the same way.
  const mods = await loadModObservations(modObservationsPath());
  const modRefusal = modRegressionRefusal(
    mods,
    await priorDatasetHasRecordsOfType(priorPath, 'mod_method')
  );
  if (modRefusal) throw new Error(modRefusal);
  const modEvents = await loadModObservations(modEventObservationsPath(), '--mod-events');
  const modEventRefusal = modEventRegressionRefusal(
    modEvents,
    await priorDatasetHasRecordsOfType(priorPath, 'mod_event')
  );
  if (modEventRefusal) throw new Error(modEventRefusal);
  const modRenderSites = await loadModObservations(
    modRenderSiteObservationsPath(),
    '--mod-render-sites'
  );
  const modRenderSiteRefusal = modRenderSiteRegressionRefusal(
    modRenderSites,
    await priorDatasetHasRecordsOfType(priorPath, 'mod_render_site')
  );
  if (modRenderSiteRefusal) throw new Error(modRenderSiteRefusal);
  const modElements = await loadModObservations(modElementObservationsPath(), '--mod-elements');
  const modElementRefusal = modElementRegressionRefusal(
    modElements,
    await priorDatasetHasRecordsOfType(priorPath, 'mod_element')
  );
  if (modElementRefusal) throw new Error(modElementRefusal);
  const hookEvents = await loadModObservations(hookEventObservationsPath(), '--hook-events');
  const hookEventRefusal = hookEventRegressionRefusal(
    hookEvents,
    await priorDatasetHasRecordsOfType(priorPath, 'hook_event')
  );
  if (hookEventRefusal) throw new Error(hookEventRefusal);
  const models = await loadModObservations(modelObservationsPath(), '--models');
  const modelRefusal = modelRegressionRefusal(
    models,
    await priorDatasetHasRecordsOfType(priorPath, 'model')
  );
  if (modelRefusal) throw new Error(modelRefusal);
  const betaHeaders = await loadModObservations(betaHeaderObservationsPath(), '--beta-headers');
  const betaHeaderRefusal = betaHeaderRegressionRefusal(
    betaHeaders,
    await priorDatasetHasRecordsOfType(priorPath, 'beta_header')
  );
  if (betaHeaderRefusal) throw new Error(betaHeaderRefusal);

  const snapshots = buildEnrichedSnapshots(
    blocks,
    docs,
    binary,
    priorFirstSeen,
    binaryDescriptions.descriptions,
    control.observations,
    mods.present ? mods.observations : undefined,
    modEvents.present ? modEvents.observations : undefined,
    modRenderSites.present ? modRenderSites.observations : undefined,
    modElements.present ? modElements.observations : undefined,
    hookEvents.present ? hookEvents.observations : undefined,
    models.present ? models.observations : undefined,
    betaHeaders.present ? betaHeaders.observations : undefined,
    docsHistory?.descriptions
  );
  const index = buildIndex(snapshots);

  const sortedByVersion = [...snapshots].sort((a, b) => compareVersionsAsc(a.version, b.version));
  const latestSnapshot = sortedByVersion[sortedByVersion.length - 1];

  await mkdir(options.outDir, { recursive: true });

  if (options.all) {
    const versionsDir = join(options.outDir, 'versions');
    await mkdir(versionsDir, { recursive: true });
    for (const snapshot of snapshots) {
      await writeJson(join(versionsDir, `${snapshot.version}.json`), toSnapshotFile(snapshot));
    }
  }

  await writeJson(join(options.outDir, 'index.json'), index);
  if (latestSnapshot) {
    await writeJson(join(options.outDir, 'latest.json'), toSnapshotFile(latestSnapshot));
  }

  const writtenCount = options.all ? snapshots.length : latestSnapshot ? 1 : 0;
  console.log(
    `Scraped ${blocks.length} changelog version(s); wrote ${writtenCount} snapshot file(s) to ${options.outDir}`
  );

  return 0;
}

// Only run the CLI when this file is executed directly (e.g. via `tsx
// scripts/scrape-changelog.ts` or `npm run scrape`), not when it's imported
// by tests or other modules.
runCli(import.meta.url, 'scraping the changelog', main);
