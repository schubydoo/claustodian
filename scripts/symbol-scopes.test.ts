// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { SYMBOL_SCOPES, scopesFor } from './symbol-scopes.js';

describe('scopesFor', () => {
  it('returns the scopes for a subcommand-only flag', () => {
    expect(scopesFor('cli_flag', '--sandbox')).toEqual(['remote-control']);
  });

  it('returns every invocation a flag is accepted under, not just one', () => {
    // The case a single-valued `scope` cannot describe.
    expect(scopesFor('cli_flag', '--json')).toEqual([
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
    ]);
    expect(scopesFor('cli_flag', '--all')).toEqual([
      'agents',
      'plugin disable',
      'project purge',
      'purge',
      'respawn',
    ]);
    expect(scopesFor('cli_flag', '--config')).toEqual(['gateway', 'plugin install']);
  });

  it('carries the background-subcommand scope proved by extractBgSubcommandScopes', () => {
    // `claude respawn <id>|--all` accepts `--all`. It is curated (not published from
    // the binary lane) because `--all` is a commander registration elsewhere and
    // backfill withholds binary scopes from strong-evidence flags. The scope must be
    // a UNION with its commander invocations, never a replacement.
    expect(scopesFor('cli_flag', '--all')).toContain('respawn');
    expect(scopesFor('cli_flag', '--all')).toContain('agents');
  });

  it('records the sub-subcommand that owns a flag, not its parent', () => {
    // commander rejects a sub-subcommand's flag at the parent, so the coarse
    // `['plugin']` these once carried was a false claim, not merely a vague one:
    //   claude plugin --scaffold  -> error: unknown option '--scaffold'
    //   claude plugin --strict    -> error: unknown option '--strict'
    //   claude mcp --header x     -> error: unknown option '--header'
    expect(scopesFor('cli_flag', '--scaffold')).toEqual(['plugin eval']);
    expect(scopesFor('cli_flag', '--strict')).toEqual(['plugin validate']);
    expect(scopesFor('cli_flag', '--header')).toEqual(['mcp add']);
  });

  it('spans commands when one flag is shared across them', () => {
    // `--scope` is the widest: coarse scoping recorded it as `['plugin']` alone,
    // hiding both its real depth and the whole `mcp` half of its surface.
    expect(scopesFor('cli_flag', '--scope')).toEqual([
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
    ]);
  });

  it('reaches depth three, where the first capture stopped at two', () => {
    // `plugin eval init` and `plugin marketplace {add,list,remove,update}` are the
    // only depth-three invocations at 2.1.226, and a depth-two sweep saw none of
    // them. Three flags therefore shipped an INCOMPLETE list, which under this
    // field's completeness contract is a false "no" on a real invocation:
    //   claude plugin eval init --interactive
    //   claude plugin marketplace list --json
    //   claude plugin marketplace add --scope
    expect(scopesFor('cli_flag', '--interactive')).toContain('plugin eval init');
    expect(scopesFor('cli_flag', '--json')).toContain('plugin marketplace list');
    expect(scopesFor('cli_flag', '--scope')).toContain('plugin marketplace add');
    expect(scopesFor('cli_flag', '--scope')).toContain('plugin marketplace remove');
    // `--sparse` was missed entirely rather than recorded incompletely.
    expect(scopesFor('cli_flag', '--sparse')).toEqual(['plugin marketplace add']);
  });

  it('carries the commander-flag scopes a 2.1.251 --help walk added after 2.1.226', () => {
    // The table was captured at 2.1.226; a full walk ~25 releases on found commander
    // flags whose scope only `claude <path> --help` can resolve, each a false "no"
    // until now: `claude ultrareview --post`, `claude plugin eval --mocks`, etc.
    expect(scopesFor('cli_flag', '--eval-dir')).toContain('plugin eval');
    expect(scopesFor('cli_flag', '--eval-dir')).toContain('plugin eval init');
    expect(scopesFor('cli_flag', '--mocks')).toEqual(['plugin eval']);
    expect(scopesFor('cli_flag', '--post')).toEqual(['ultrareview']);
    expect(scopesFor('cli_flag', '--no-post')).toEqual(['ultrareview']);
    // `--yes` was present but INCOMPLETE — the walk added `plugin install` / `update`.
    expect(scopesFor('cli_flag', '--yes')).toContain('plugin install');
    expect(scopesFor('cli_flag', '--yes')).toContain('plugin update');
  });

  it('carries the 2.1.325 walk, the hidden worktree-hook and the purge rename', () => {
    // `--json` had gained most `plugin` subcommands since 2.1.251, so the old list
    // was a false "no" for `claude plugin install --json`.
    expect(scopesFor('cli_flag', '--json')).toContain('plugin install');
    expect(scopesFor('cli_flag', '--claudeai')).toEqual(['auth login', 'plugin marketplace add']);
    // `worktree-hook` is hidden from `claude --help`, so no walk reaches it. Its
    // own help lists these flags. `--name` is also top-level, so it stays unscoped.
    for (const flag of ['--event', '--trusted-folder']) {
      expect(scopesFor('cli_flag', flag)).toEqual(['worktree-hook']);
    }
    expect(scopesFor('cli_flag', '--path')).toContain('worktree-hook');
    expect(scopesFor('cli_flag', '--json')).toContain('worktree-hook');
    expect(scopesFor('cli_flag', '--name')).toBeUndefined();
    // `claude project purge` became `claude purge`. One scope covers every
    // version, so both names stay: dropping either is a false "no" on its side.
    for (const flag of ['--all', '--dry-run', '--interactive', '--yes']) {
      expect(scopesFor('cli_flag', flag)).toContain('project purge');
      expect(scopesFor('cli_flag', flag)).toContain('purge');
    }
  });

  it('scopes --check to gateway, from the 2.1.334 walk', () => {
    // `claude gateway --help` lists it; bare `claude --check` is an unknown option.
    expect(scopesFor('cli_flag', '--check')).toEqual(['gateway']);
  });

  it('scopes the hidden and gated subcommand flags from the 2.1.337 sweep', () => {
    // Each answers "unknown option" on bare `claude`, so leaving it unscoped
    // claimed a top-level flag that does not exist.
    const only: Record<string, string[]> = {
      '--from-link': ['plugin marketplace add'],
      '--resolve-only': ['plugin marketplace add'],
      '--gateway-json': ['auth login'],
      '--organization-gateway': ['auth login'],
      '--locked-off': ['plugin list'],
      '--replace': ['plugin install'],
      '--xaa': ['mcp add'],
      '--list': ['ultrareview'],
      '--output': ['ultrareview'],
      '--review-md': ['ultrareview'],
      '--status': ['design-login'],
      '--trust-only': ['workspace-trust'],
      // Gated homes: the registration is the evidence.
      '--id-token': ['mcp xaa login'],
      '--result-format': ['mcp serve'],
      '--session-tunnel': ['mcp serve'],
      '--transport': ['mcp add', 'mcp serve'],
    };
    for (const [flag, scopes] of Object.entries(only)) {
      expect(scopesFor('cli_flag', flag)).toEqual(scopes);
    }
    // `--cowork` is on most `plugin` paths, but `plugin` itself rejects it.
    const cowork = scopesFor('cli_flag', '--cowork');
    expect(cowork).toHaveLength(15);
    expect(cowork).toContain('plugin marketplace update');
    for (const path of ['plugin', 'plugin eval', 'plugin init', 'plugin tag']) {
      expect(cowork).not.toContain(path);
    }
  });

  it('scopes the flags of retired commands and of the hand-rolled daemon parser', () => {
    // `claude server` shipped only in 2.1.64 and 2.1.69. Each answer below is a
    // complete list, so it must name every owner in every era.
    const only: Record<string, string[]> = {
      '--auth-token': ['server'],
      '--host': ['server'],
      '--idle-timeout': ['server'],
      '--max-sessions': ['server'],
      '--unix': ['server'],
      '--workspace': ['server'],
      // `mcp serve` (2.1.295+) reuses the name, so both owners appear.
      '--port': ['mcp serve', 'server'],
      '--registry': ['plugin install'],
      '--any': ['daemon stop'],
    };
    for (const [flag, scopes] of Object.entries(only)) {
      expect(scopesFor('cli_flag', flag)).toEqual(scopes);
    }
  });

  it('carries the 2.1.337 walk and the hidden code-review eval command', () => {
    // `claude mcp add --help` lists `--web`, and the bundle registers it nowhere else.
    expect(scopesFor('cli_flag', '--web')).toEqual(['mcp add']);
    // `code-review` is hidden, so no walk reaches it. Each subcommand's own help
    // lists these, and a bundle search found no other registration of them.
    const only: Record<string, string[]> = {
      '--add-cases': ['code-review eval init'],
      '--sample': ['code-review eval run'],
      '--compare': ['code-review eval show'],
      '--extras': ['code-review eval show'],
      '--history': ['code-review eval show'],
      '--run': ['code-review eval show'],
      '--limit': ['code-review eval find', 'code-review eval show'],
      '--controls-for': ['code-review eval find'],
      '--resolve': ['code-review eval find'],
      '--trace': ['code-review eval find'],
      // Added in 2.1.345.
      '--branch': ['code-review eval find'],
      '--prs': ['code-review eval run', 'code-review eval show'],
      // Hidden on `ultrareview` since 2.1.318, shown on `code-review eval run`.
      '--max-cost': ['code-review eval run', 'ultrareview'],
      '--path': ['code-review eval find', 'worktree-hook'],
    };
    for (const [flag, scopes] of Object.entries(only)) {
      expect(scopesFor('cli_flag', flag)).toEqual(scopes);
    }
    // Shared flags gain the new paths, or their lists give a false "no".
    expect(scopesFor('cli_flag', '--eval-dir')).toEqual([
      'code-review eval export',
      'code-review eval find',
      'code-review eval init',
      'code-review eval label',
      'code-review eval run',
      'code-review eval show',
      'plugin eval',
      'plugin eval init',
    ]);
    expect(scopesFor('cli_flag', '--json')).toContain('code-review eval show');
    // `--continue` is also a top-level flag, so `code-review eval run` leaves it unscoped.
    expect(scopesFor('cli_flag', '--continue')).toBeUndefined();
  });

  it('leaves a HIDDEN top-level flag unscoped, however a subcommand reuses the name', () => {
    // The sweep excludes what bare `claude --help` accepts, but a `.hideHelp()`
    // flag never appears there and so is never excluded. `--remote` is hidden
    // top-level since 1.0.68 as a deprecated alias for `--cloud`, yet
    // `claude plugin tag --remote <name>` exists — so it was published as
    // `['plugin tag']`, asserting `claude --remote` is invalid. It is not:
    // 2.1.226 tests `t === '--cloud' || … || t === '--remote'` in top-level argv.
    expect(scopesFor('cli_flag', '--remote')).toBeUndefined();
    // `--interview` is the same hidden shape without the harm — hidden ON the
    // subcommand it belongs to, so its scope is real.
    expect(scopesFor('cli_flag', '--interview')).toEqual(['plugin eval init']);
  });

  it('scopes the one runner flag the changelog publishes', () => {
    // `claude self-hosted-runner` is argv-dispatched and hidden from
    // `claude --help`, so it was not in the sweep. But 2.1.225's changelog names
    // `--base-dir`, which publishes it through the changelog lane — leaving a
    // runner-only flag in the dataset with no scope at all.
    expect(scopesFor('cli_flag', '--base-dir')).toEqual(['self-hosted-runner']);
  });

  it('leaves a flag accepted on bare claude unscoped', () => {
    // `--help` was attributed to plugins-reference in docs.json purely because no
    // earlier page claimed it. Scoping by page would publish "--help only works
    // under claude plugin", which is worse than saying nothing.
    expect(scopesFor('cli_flag', '--help')).toBeUndefined();
    expect(scopesFor('cli_flag', '--verbose')).toBeUndefined();
    expect(scopesFor('cli_flag', '--model')).toBeUndefined();
  });

  it('scopes only flags — commands, env vars and settings have no subcommand', () => {
    expect(scopesFor('command', '/plugin')).toBeUndefined();
    expect(scopesFor('env_var', 'CLAUDE_CODE_SCOPE')).toBeUndefined();
    expect(scopesFor('config_key', 'model')).toBeUndefined();
    // Even for a name that IS a scoped flag, a non-flag type gets nothing.
    expect(scopesFor('env_var', '--sandbox')).toBeUndefined();
  });

  it('returns undefined for an unknown flag rather than an empty list', () => {
    // Absent means "no scope information", which is distinct from "top-level".
    expect(scopesFor('cli_flag', '--not-a-real-flag')).toBeUndefined();
  });
});

describe('SYMBOL_SCOPES table', () => {
  it('never records an empty scope list', () => {
    // A non-empty list is what carries "not accepted on bare claude"; an empty
    // one would silently assert nothing while looking like it asserts something.
    for (const [flag, scopes] of SYMBOL_SCOPES) {
      expect(scopes.length, `${flag} has an empty scope list`).toBeGreaterThan(0);
    }
  });

  it('keeps every scope list sorted and free of duplicates', () => {
    for (const [flag, scopes] of SYMBOL_SCOPES) {
      expect([...scopes], `${flag} is not sorted`).toEqual([...scopes].sort());
      expect(new Set(scopes).size, `${flag} has duplicates`).toBe(scopes.length);
    }
  });

  it('never lists a path together with a strict prefix of it, unless both are evidenced', () => {
    // Catches a half-applied refinement: recording `['plugin', 'plugin eval']`
    // when only the child was re-derived leaves the parent asserting a scope
    // `claude plugin --scaffold` rejects.
    //
    // ⚠️ A parent and its child TOGETHER is not self-contradictory in general, and
    // the earlier wording here said it was. `--hooks-dir` publishes
    // `["daemon", "self-hosted-runner", "self-hosted-runner orchestrator"]` — the
    // binary lane proved each of those parsers accepts it (scripts/argv-scopes.ts),
    // and listing fewer would be the false claim. It has no entry in THIS map, which
    // is why this test never saw it.
    //
    // So the rule is a curation guard, not a truth about scopes. When a curated
    // flag is genuinely accepted at both a path and its child — an ordinary
    // commander shape for a parent command with its own action — add it here with
    // the evidence rather than deleting a true scope to get green.
    // Keyed by `flag|parent|child`, not by flag: exempting a whole flag would also
    // wave through a second, unrelated prefix pair on it.
    const EVIDENCED_PARENT_AND_CHILD = new Set<string>([
      // `--eval-dir` is registered on BOTH `plugin eval` (the directory of eval
      // cases to RUN, "below the plugin") and `plugin eval init` (the directory to
      // WRITE cases into, "below the current directory") — same name, different
      // command and description, both accepted. Verified against 2.1.251
      // `plugin eval --help` and `plugin eval init --help`.
      '--eval-dir|plugin eval|plugin eval init',
    ]);
    for (const [flag, scopes] of SYMBOL_SCOPES) {
      for (const a of scopes) {
        for (const b of scopes) {
          if (a !== b && b.startsWith(`${a} `)) {
            if (EVIDENCED_PARENT_AND_CHILD.has(`${flag}|${a}|${b}`)) continue;
            throw new Error(
              `${flag}: "${a}" is a strict prefix of "${b}". Usually the parent is a ` +
                `stale coarse path left by a half-applied refinement — drop it. If BOTH ` +
                `are real, add "${flag}|${a}|${b}" to EVIDENCED_PARENT_AND_CHILD. ` +
                `Note \`--help\` cannot settle a hidden or argv-dispatched surface: ` +
                `read the registration in the bundle, as scripts/argv-scopes.ts does.`
            );
          }
        }
      }
    }
  });

  it('publishes a parent and its child together when both are evidenced', () => {
    // The counterexample the invariant above must not be read as forbidding.
    //
    // This is the REAL one: `--hooks-dir` has no curated entry, so `scopesFor`
    // returns the binary scopes sorted, without reaching the union, and
    // `data/binary-observations.json` records exactly these three — a path and two
    // descendants. It is what `data/latest.json` publishes.
    expect(
      scopesFor('cli_flag', '--hooks-dir', [
        'daemon',
        'self-hosted-runner',
        'self-hosted-runner orchestrator',
      ])
    ).toEqual(['daemon', 'self-hosted-runner', 'self-hosted-runner orchestrator']);

    // And the union can produce the same shape from two halves. Synthetic on
    // purpose: no flag today unions into a prefix pair — the curated table and the
    // binary lane happen to agree on `--base-dir` (`self-hosted-runner` from both).
    // The invariant must still not forbid it if a future capture splits that way.
    expect(scopesFor('cli_flag', '--base-dir', ['self-hosted-runner orchestrator'])).toEqual([
      'self-hosted-runner',
      'self-hosted-runner orchestrator',
    ]);
  });

  it('only holds long flags', () => {
    for (const flag of SYMBOL_SCOPES.keys()) expect(flag).toMatch(/^--[a-z][a-z0-9-]+$/);
  });
});

describe('scopesFor with binary-proved scopes', () => {
  it('unions curated and binary scopes rather than letting one win', () => {
    // The `claude --help` sweep could not reach `self-hosted-runner` (hidden from
    // help), so it recorded `--capacity` as remote-control's alone. The binary
    // lane sees the runner's parser but never a commander registration. Neither
    // source is complete by itself; the union is.
    expect(scopesFor('cli_flag', '--capacity', ['self-hosted-runner'])).toEqual([
      'remote-control',
      'self-hosted-runner',
    ]);
  });

  it('agrees with itself when both sources say the same thing', () => {
    expect(scopesFor('cli_flag', '--base-dir', ['self-hosted-runner'])).toEqual([
      'self-hosted-runner',
    ]);
  });

  it('returns binary scopes for a flag the curated table never saw', () => {
    expect(scopesFor('cli_flag', '--min-idle', ['self-hosted-runner orchestrator'])).toEqual([
      'self-hosted-runner orchestrator',
    ]);
  });

  it('falls back to the curated table when binary scopes are absent or empty', () => {
    expect(scopesFor('cli_flag', '--sandbox', [])).toEqual(['remote-control']);
    expect(scopesFor('cli_flag', '--sandbox', undefined)).toEqual(['remote-control']);
  });

  it('still scopes nothing but flags, whatever the binary reports', () => {
    expect(scopesFor('command', '/plugin', ['self-hosted-runner'])).toBeUndefined();
    expect(scopesFor('env_var', 'CLAUDE_CODE_X', ['self-hosted-runner'])).toBeUndefined();
  });

  it('leaves an unscoped flag unscoped when the binary proves nothing', () => {
    expect(scopesFor('cli_flag', '--help', undefined)).toBeUndefined();
  });
});
