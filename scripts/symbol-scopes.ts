// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Symbol scoping — which subcommands a flag is accepted under.
 *
 * The dataset is a flat namespace, so a flag valid only under `claude plugin` has
 * been indistinguishable from one valid on bare `claude`. A consumer asking "does
 * 2.1.224 accept `--sandbox`?" gets yes, and then `claude --sandbox` fails,
 * because the flag belongs to `claude remote-control`.
 *
 * SEMANTICS. `scopes` is the COMPLETE set of subcommands a flag is accepted
 * under. Present and non-empty therefore also means "not accepted on bare
 * `claude`". Absent means no scope information — NOT "top-level", since most of
 * the dataset has never been audited for this.
 *
 * Completeness is what makes the field safe, and it is why this is a curated map
 * rather than a per-page rule in the docs lane. Deriving scope from the doc page a
 * symbol happened to be parsed from produces partial and sometimes plainly wrong
 * answers: `--help` was attributed to `plugins-reference` purely because no earlier
 * page claimed it, and scoping by page would publish "`--help` only works under
 * `claude plugin`" — worse than the flat namespace it replaces. `--all`, `--json`,
 * `--config` and `--yes` are each accepted under two or more different
 * subcommands, so a single page also cannot describe them.
 *
 * SOURCE. An exhaustive sweep of `claude <path> --help` at 2.1.226, the same
 * first-party `help` evidence PROMOTED_BINARY_SYMBOLS already uses for
 * descriptions, reading the `Options:` block of every invocation the help output
 * itself names. The walk now recurses to whatever depth the binary goes rather
 * than stopping at a fixed one; at 2.1.226 that bottoms out at depth three —
 * `plugin eval init` and `plugin marketplace {add,list,remove,update}`, the only
 * five, with no depth four. Anything the bare `claude --help` accepts (65 flags)
 * is excluded, since a flag valid top-level must stay unscoped: a non-empty list
 * asserts the opposite.
 *
 * The first capture stopped at depth two and so missed all five, which cost four
 * entries: `--interactive` (`plugin eval init`), `--json`
 * (`plugin marketplace list`) and `--scope` (`plugin marketplace add`,
 * `plugin marketplace remove`) each published an INCOMPLETE list — a false "no"
 * on a real invocation, since completeness is the whole contract — and `--sparse`
 * was absent. Depth is therefore a property to re-derive, not to assume: run
 * `claude <path> --help` down to exhaustion and stop when a level names no
 * further commands.
 *
 * ⚠️ A HIDDEN flag defeats the exclusion rule, and silently. The rule reads
 * "accepted by bare `claude --help`", but a flag registered with `.hideHelp()`
 * never appears there, so it is never excluded — and if some subcommand also
 * accepts a flag of that name, it acquires that subcommand as its COMPLETE scope
 * and the record then asserts it is invalid on bare `claude`. `--remote` was
 * exactly this: hidden top-level since 1.0.68 as a deprecated alias for `--cloud`
 * (the 2.1.226 bundle tests `t==="--cloud"||…||t==="--remote"` in top-level
 * argv), documented that way on the official `cli-reference` page, yet published
 * as `['plugin tag']` from `claude plugin tag --remote <name>`. It carries no
 * scope now. A help sweep CANNOT find this class — the flag is invisible to it by
 * construction — so cross-check the table against the top-level flags the docs
 * lane parses and against `hidden_eras` in data/binary-observations.json.
 * `--interview` is the same hidden shape without the harm: `.hideHelp()` on the
 * `plugin eval init` handler, so the sweep missed it but nothing false shipped.
 *
 * Five entries the sweep cannot reach are carried over from the 2.1.202 capture.
 * The four `remote-control` ones come from the official docs page —
 * `claude remote-control --help` refuses to print its flags unless signed in with
 * an eligible account — and `--base-dir` from `self-hosted-runner`, which is
 * argv-dispatched and hidden from `claude --help` so it is never enumerated. The
 * binary lane reaches that surface instead (scripts/argv-scopes.ts) and its
 * scopes UNION with this table, because either half can hold a path the other
 * cannot reach. `--capacity` is the case that proves it: this table has
 * `remote-control` alone, from the docs page named above, while the binary lane
 * proves `self-hosted-runner` and never sees a commander registration. They can
 * also simply agree — both record `--base-dir` as `self-hosted-runner`.
 *
 * POINT IN TIME. Like the help-sourced descriptions, this is a capture, not
 * something CI re-derives, and it is applied to every version. Scope changes
 * rarely, but a flag that moved between subcommands would be described by its
 * current home across its whole history. That trade is deliberate: a stale scope
 * is far less misleading than no scope at all, which reads as "top-level". Note
 * the binary lane does NOT make this trade — it records when it saw each parser
 * and bounds its scopes to those versions.
 */

/**
 * Curated `cli_flag` scopes. Keyed by flag; values are sorted and complete.
 *
 * Values are FULL INVOCATION PATHS after `claude` — `plugin eval`, `mcp add`,
 * not `plugin` or `mcp`. The first capture recorded the top-level subcommand
 * only, which turned out to be a false claim rather than a coarse one: commander
 * rejects a sub-subcommand's flag at the parent, so `claude plugin --scaffold`
 * answers `error: unknown option '--scaffold'` while the dataset said
 * `['plugin']`. That is the same error `scopes` exists to prevent, one level
 * down, and it also matches how the binary lane states runner scopes
 * (`self-hosted-runner orchestrator`), so the field now has one granularity
 * throughout.
 *
 * Re-deriving also fixed INCOMPLETENESS, which coarseness had hidden: `--scope`
 * is accepted under ten invocations across `mcp` and `plugin`, `--json` under
 * five including `auth status`, and `--all` under `project purge` — none of
 * which a single `plugin` entry could express. Twelve flags the first sweep
 * missed entirely (`--client-secret`, `--callback-port`, `--sso`, …) are here
 * because sub-subcommand help was never read.
 *
 * REFRESHED against a full `claude <path> --help` walk at 2.1.251, ~25 releases on
 * from the 2.1.226 capture: `--eval-dir` (`plugin eval` + `plugin eval init`),
 * `--mocks` (`plugin eval`), `--post` / `--no-post` (`ultrareview`) were added, and
 * `--yes` gained `plugin install` / `plugin update`. `--remote` was DELIBERATELY not
 * added despite appearing under `plugin tag --help`: it is a `.hideHelp()` top-level
 * flag (`hidden_eras` from 1.0.68, a deprecated `--cloud` alias), so scoping it would
 * falsely assert it is rejected on bare `claude` — the hidden-top-level trap this
 * doc warns of. The `remote-control` and `self-hosted-runner` entries stay: their
 * help is auth-gated or argv-dispatched, so a walk cannot reach them.
 *
 * REFRESHED again at 2.1.325. `--json` had gained most of the `plugin` subcommands,
 * so its old list gave a false "no" for `claude plugin install --json`. The walk
 * also added `--claudeai` under `plugin marketplace add` and scoped flags that
 * were new since 2.1.251. Three kinds of entry come from somewhere else:
 *
 * - `worktree-hook` is a hidden command (Claude Desktop runs it), so `claude
 *   --help` never names it and the walk never visits it. Its own
 *   `claude worktree-hook --help` lists `--event`, `--path`, `--trusted-folder`,
 *   `--json` and `--name`. `--name` is a top-level flag too, so it stays unscoped.
 * - `claude project purge` became `claude purge`. This table applies one scope to
 *   every version, so both names are listed: a release before the rename accepts
 *   one and a release after it accepts the other. Dropping either would give a
 *   false "no" for every release on that side.
 * - `respawn` prints its own usage text, not commander's `Options:` block, so the
 *   walk cannot see that it takes `--all`. The entry stays, from the background
 *   parser, as the comment on `--all` says.
 *
 * A walk at 2.1.334 added `--check` under `gateway`. The rest of its diff with this
 * table was the entries above that a walk cannot reach, and `--remote`.
 *
 * A walk at 2.1.337 added `--web` under `mcp add`. Its `hidden_eras` come from a
 * conditional `.hideHelp()` on that option, and the bundle registers it nowhere
 * else, so it is not a hidden top-level flag. The release also added a hidden
 * command, `code-review eval`, with six subcommands. Like `worktree-hook`, the walk
 * never visits it, so its entries come from each subcommand's own `--help`:
 * `init`, `run`, `show`, `label`, `export` and `find`. A search of the bundle for
 * each flag's registrations found no other home for the new names.
 *
 * A sweep at 2.1.337 checked every live, unscoped flag that bare `claude --help`
 * does not show. A walk cannot see these: they are hidden options, options of a
 * hidden command, or options behind a feature gate. Two tests found their homes:
 *
 * - Bare `claude <flag>` answers "unknown option" for a subcommand-only flag and
 *   anything else for a top-level one. `--history` and `--model` are the controls.
 * - `claude <path> <flag>` then must not answer "unknown option". Commander reports
 *   an unknown option before a missing argument, so "missing required argument"
 *   means the path accepts the flag (control: `plugin install --history`).
 *
 * Those gave `--cowork` (a hidden option on 15 `plugin` paths, not on `plugin`,
 * `init`, `eval`, `marketplace`, `tag` or `test`), `--from-link`, `--resolve-only`,
 * `--gateway-json`, `--organization-gateway`, `--locked-off`, `--replace`, `--xaa`,
 * the hidden `ultrareview` options `--list`, `--output` and `--review-md`, and the
 * hidden commands `design-login` (`--status`) and `workspace-trust` (`--trust-only`).
 * Two homes are gated, so neither test reaches them, and the registration is the
 * evidence. `mcp serve` adds `--transport`, `--port`, `--result-format` and
 * `--session-tunnel` only when its gate is on. `mcp xaa` is a gated command. Its
 * `setup` takes `--issuer`, `--client-id`, `--client-secret` and `--callback-port`,
 * and its `login` takes `--force` and `--id-token`, the same from 2.1.84 to 2.1.337.
 *
 * `--port` has two owners. 2.1.64 and 2.1.69 ship a `claude server` command ("Start
 * a Claude Code session server") that takes `--port`, `--host`, `--auth-token`,
 * `--unix`, `--workspace`, `--idle-timeout` and `--max-sessions`. `claude server
 * --help` lists all seven in both releases, and bare `claude <flag>` answers
 * "unknown option" for each. No other release registers the command. Later text
 * with these names belongs to other tools (`sudo --host`, `npm --workspace`).
 *
 * Three more came from the same sweep. `--registry` is a `plugin install` option
 * from 2.1.275 to 2.1.322, per that command's `--help` in both. `--any` is read only
 * in the `stop` branch of the hand-rolled `claude daemon` parser, in every release
 * from 2.1.205 to 2.1.337, and the docs row is `claude daemon stop --any`. That
 * command can stop a live supervisor, so the bundle is the evidence, not a probe.
 *
 * 2.1.345 added `--branch` to `code-review eval find` and `--prs` to
 * `code-review eval run` and `show`, per each subcommand's `--help` in 2.1.345 and
 * 2.1.346. Bare `claude` answers "unknown option" for both. No earlier cache file
 * has either name, so no other release gives them another owner.
 */
export const SYMBOL_SCOPES: ReadonlyMap<string, readonly string[]> = new Map([
  ['--ablation', ['plugin eval']],
  ['--accept-command', ['plugin install', 'plugin update']],
  ['--add-cases', ['code-review eval init']],
  // `respawn` is from the background-subcommand parser, not the 2.1.226 help
  // sweep: `claude respawn <id>|--all` accepts `--all`, proved by
  // `extractBgSubcommandScopes` (scripts/argv-scopes.ts). It is curated here rather
  // than published from the binary lane because `--all` is a commander
  // registration elsewhere, and backfill-binary withholds binary scopes from a
  // strong-evidence flag; curation UNIONS, which is the only safe direction.
  ['--all', ['agents', 'plugin disable', 'project purge', 'purge', 'respawn']],
  ['--allow-real-servers', ['plugin eval']],
  ['--allow-tools', ['plugin eval']],
  ['--any', ['daemon stop']],
  ['--auth-token', ['server']],
  ['--author', ['plugin init']],
  ['--author-email', ['plugin init']],
  ['--available', ['plugin list']],
  ['--base-dir', ['self-hosted-runner']],
  ['--branch', ['code-review eval find']],
  ['--callback-port', ['mcp add', 'mcp xaa setup']],
  ['--capacity', ['remote-control']],
  ['--case', ['plugin eval']],
  // `claude gateway --help` lists it, and bare `claude --check` answers
  // "error: unknown option '--check'" (2.1.334).
  ['--check', ['gateway']],
  ['--claudeai', ['auth login', 'plugin marketplace add']],
  ['--client-id', ['mcp add', 'mcp xaa setup']],
  ['--client-secret', ['mcp add', 'mcp add-json', 'mcp xaa setup']],
  ['--compare', ['code-review eval show']],
  ['--concurrency', ['plugin eval']],
  ['--config', ['gateway', 'plugin install']],
  ['--console', ['auth login']],
  ['--controls-for', ['code-review eval find']],
  [
    '--cowork',
    [
      'plugin configure',
      'plugin details',
      'plugin disable',
      'plugin enable',
      'plugin install',
      'plugin list',
      'plugin marketplace add',
      'plugin marketplace list',
      'plugin marketplace remove',
      'plugin marketplace update',
      'plugin prune',
      'plugin restore-set-aside',
      'plugin uninstall',
      'plugin update',
      'plugin validate',
    ],
  ],
  ['--cwd', ['agents']],
  ['--data-size', ['plugin list']],
  ['--description', ['plugin init']],
  ['--disallow-tools', ['plugin eval']],
  ['--discard', ['plugin restore-set-aside']],
  ['--dry-run', ['import', 'plugin prune', 'plugin tag', 'project purge', 'purge']],
  ['--email', ['auth login']],
  ['--env', ['mcp add']],
  [
    '--eval-dir',
    [
      'code-review eval export',
      'code-review eval find',
      'code-review eval init',
      'code-review eval label',
      'code-review eval run',
      'code-review eval show',
      'plugin eval',
      'plugin eval init',
    ],
  ],
  ['--event', ['worktree-hook']],
  ['--extras', ['code-review eval show']],
  ['--force', ['install', 'mcp xaa login', 'plugin init', 'plugin tag']],
  ['--from-link', ['plugin marketplace add']],
  ['--gateway-json', ['auth login']],
  ['--header', ['mcp add']],
  ['--history', ['code-review eval show']],
  ['--host', ['server']],
  ['--id-token', ['mcp xaa login']],
  ['--idle-timeout', ['server']],
  ['--interactive', ['plugin eval init', 'project purge', 'purge']],
  ['--interview', ['plugin eval init']],
  ['--issuer', ['mcp xaa setup']],
  [
    '--json',
    [
      'agents',
      'auth status',
      'code-review eval show',
      'plugin configure',
      'plugin disable',
      'plugin enable',
      'plugin eval',
      'plugin install',
      'plugin list',
      'plugin marketplace add',
      'plugin marketplace list',
      'plugin marketplace remove',
      'plugin marketplace update',
      'plugin uninstall',
      'plugin update',
      'plugin validate',
      'ultrareview',
      'worktree-hook',
    ],
  ],
  ['--judge-model', ['plugin eval']],
  ['--keep-data', ['plugin uninstall']],
  ['--keep-temp', ['plugin eval']],
  ['--label', ['auto-mode defaults']],
  ['--limit', ['code-review eval find', 'code-review eval show']],
  ['--list', ['ultrareview']],
  ['--locked-off', ['plugin list']],
  ['--marketplace', ['plugin install']],
  // `ultrareview` has hidden it since 2.1.318, so no help walk sees it there. The
  // 2.1.336 and 2.1.337 bundles register it with `.hideHelp()` on that command.
  ['--max-cost', ['code-review eval run', 'ultrareview']],
  ['--max-cost-usd', ['plugin eval']],
  ['--max-sessions', ['server']],
  ['--message', ['plugin tag']],
  ['--mocks', ['plugin eval']],
  ['--no-browser', ['mcp login']],
  ['--no-post', ['ultrareview']],
  ['--no-publish', ['plugin eval']],
  ['--no-sandbox', ['remote-control']],
  ['--no-scaffold', ['plugin eval']],
  ['--organization-gateway', ['auth login']],
  ['--output', ['ultrareview']],
  ['--output-dir', ['plugin eval']],
  ['--path', ['code-review eval find', 'worktree-hook']],
  ['--port', ['mcp serve', 'server']],
  ['--post', ['ultrareview']],
  ['--profile', ['plugin validate']],
  ['--prs', ['code-review eval run', 'code-review eval show']],
  ['--prune', ['plugin uninstall']],
  ['--publish-report', ['plugin eval']],
  ['--push', ['plugin tag']],
  ['--registry', ['plugin install']],
  ['--replace', ['plugin install']],
  ['--report', ['plugin eval']],
  ['--resolve', ['code-review eval find']],
  ['--resolve-only', ['plugin marketplace add']],
  ['--result-format', ['mcp serve']],
  ['--review-md', ['ultrareview']],
  ['--run', ['code-review eval show']],
  ['--runs', ['plugin eval']],
  ['--sample', ['code-review eval run']],
  ['--sandbox', ['remote-control']],
  ['--scaffold', ['plugin eval']],
  [
    '--scope',
    [
      'mcp add',
      'mcp add-from-claude-desktop',
      'mcp add-json',
      'mcp remove',
      'plugin disable',
      'plugin enable',
      'plugin install',
      'plugin marketplace add',
      'plugin marketplace remove',
      'plugin prune',
      'plugin uninstall',
      'plugin update',
    ],
  ],
  ['--session-tunnel', ['mcp serve']],
  ['--sparse', ['plugin marketplace add']],
  ['--spawn', ['remote-control']],
  ['--sso', ['auth login']],
  ['--status', ['design-login']],
  ['--strict', ['plugin validate']],
  ['--tag', ['plugin eval']],
  ['--text', ['auth status']],
  ['--threshold', ['plugin eval']],
  ['--timeout', ['ultrareview']],
  ['--trace', ['code-review eval find']],
  ['--transport', ['mcp add', 'mcp serve']],
  ['--trust-only', ['workspace-trust']],
  ['--trust-plugin', ['plugin eval']],
  ['--trust-workspace', ['ultrareview']],
  ['--trusted-folder', ['worktree-hook']],
  ['--unix', ['server']],
  ['--values-stdin', ['plugin configure']],
  ['--web', ['mcp add']],
  ['--with', ['plugin init']],
  ['--workspace', ['server']],
  ['--xaa', ['mcp add']],
  [
    '--yes',
    [
      'auto-mode reset',
      'import',
      'plugin install',
      'plugin prune',
      'plugin uninstall',
      'plugin update',
      'project purge',
      'purge',
    ],
  ],
]);

/**
 * The scopes for a symbol, or undefined when it has none recorded.
 *
 * Only `cli_flag` is scoped. Commands are their own surface, env vars are read
 * from the environment regardless of subcommand, and settings keys live in a
 * file — none of them have a subcommand to be valid under.
 *
 * `binaryScopes` are the paths scripts/argv-scopes.ts proved from a bundle's own
 * usage banners. They UNION with the curated table rather than replacing it,
 * because each source sees a surface the other cannot: the `claude --help` sweep
 * cannot reach `self-hosted-runner` (argv-dispatched and hidden from help), and
 * the binary lane only sees hand-rolled argv switches, never a commander
 * registration. Where they overlap they agree — `--base-dir` is
 * `['self-hosted-runner']` from both — and where they do not, the union is the
 * more complete answer: the sweep recorded `--capacity` as `remote-control` only
 * because the runner's copy was invisible to it, and completeness is precisely
 * what this field asserts.
 */
export function scopesFor(
  type: string,
  symbol: string,
  binaryScopes?: readonly string[]
): readonly string[] | undefined {
  if (type !== 'cli_flag') return undefined;
  const curated = SYMBOL_SCOPES.get(symbol);
  if (!binaryScopes?.length) return curated;
  if (!curated) return [...binaryScopes].sort();
  return [...new Set([...curated, ...binaryScopes])].sort();
}
