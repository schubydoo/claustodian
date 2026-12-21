// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  applyChangelogDeprecations,
  applyChangelogRemovals,
  CONFIRMED_DEPRECATIONS,
  CONFIRMED_REMOVALS,
  changelogRemovals,
  corroboratedRemovals,
  DECLINED_REMOVALS,
  extractRemovalCandidates,
  removalCandidatesFromBlocks,
  type RemovalCandidate,
} from './removals.js';

type Rec = { type: string; symbol: string; removed_in: string | null };
const rec = (over: Partial<Rec> = {}): Rec => ({
  type: 'command',
  symbol: '/vim',
  removed_in: null,
  ...over,
});

describe('CONFIRMED_REMOVALS', () => {
  it('every entry is a well-formed, unique retirement', () => {
    const keys = new Set<string>();
    for (const r of CONFIRMED_REMOVALS) {
      expect(r.removed_in).toMatch(/^\d+\.\d+\.\d+$/);
      expect([
        'cli_flag',
        'env_var',
        'command',
        'config_key',
        'internal_config_flag',
        'control_message',
        'mod_method',
        'mod_event',
        'mod_render_site',
        'mod_element',
        'hook_event',
        'model',
        'beta_header',
      ]).toContain(r.type);
      const key = `${r.type}:${r.symbol}`;
      expect(keys.has(key)).toBe(false);
      keys.add(key);
    }
  });
});

describe('applyChangelogRemovals', () => {
  it('sets removed_in on a confirmed retirement', () => {
    const out = applyChangelogRemovals([rec({ symbol: '/vim' })]);
    expect(out[0]?.removed_in).toBe('2.1.92');
  });

  it('matches on type+symbol, not symbol alone', () => {
    // A hypothetical --vim flag is not the /vim command retirement.
    const out = applyChangelogRemovals([rec({ type: 'cli_flag', symbol: '--vim' })]);
    expect(out[0]?.removed_in).toBeNull();
  });

  it('leaves un-retired records untouched (same reference)', () => {
    const input = rec({ symbol: '/keeps' });
    const out = applyChangelogRemovals([input]);
    expect(out[0]).toBe(input);
  });

  it('keeps an already-earlier removed_in (earliest removal wins)', () => {
    const out = applyChangelogRemovals([rec({ symbol: '/vim', removed_in: '2.1.50' })]);
    expect(out[0]?.removed_in).toBe('2.1.50');
  });

  it('overrides a later removed_in with the confirmed earlier one', () => {
    const out = applyChangelogRemovals([rec({ symbol: '/vim', removed_in: '2.1.200' })]);
    expect(out[0]?.removed_in).toBe('2.1.92');
  });
});

type DepRec = { type: string; symbol: string; deprecated_in?: string };
const depRec = (over: Partial<DepRec> = {}): DepRec => ({
  type: 'command',
  symbol: '/output-style',
  ...over,
});

describe('CONFIRMED_DEPRECATIONS', () => {
  it('every entry is a well-formed, unique deprecation', () => {
    const keys = new Set<string>();
    for (const d of CONFIRMED_DEPRECATIONS) {
      expect(d.deprecated_in).toMatch(/^\d+\.\d+\.\d+$/);
      expect([
        'cli_flag',
        'env_var',
        'command',
        'config_key',
        'internal_config_flag',
        'control_message',
        'mod_method',
        'mod_event',
        'mod_render_site',
        'mod_element',
        'hook_event',
        'model',
        'beta_header',
      ]).toContain(d.type);
      const key = `${d.type}:${d.symbol}`;
      expect(keys.has(key)).toBe(false);
      keys.add(key);
    }
  });
});

describe('applyChangelogDeprecations', () => {
  it('sets deprecated_in on a confirmed deprecation', () => {
    const out = applyChangelogDeprecations([depRec({ symbol: '/output-style' })]);
    expect(out[0]?.deprecated_in).toBe('2.1.73');
  });

  it('matches on type+symbol and leaves others untouched', () => {
    const input = depRec({ type: 'cli_flag', symbol: '--output-style' });
    const out = applyChangelogDeprecations([input]);
    expect(out[0]).toBe(input);
    expect(out[0]?.deprecated_in).toBeUndefined();
  });

  it('keeps an already-earlier deprecated_in (earliest wins)', () => {
    const out = applyChangelogDeprecations([
      depRec({ symbol: '/output-style', deprecated_in: '2.1.50' }),
    ]);
    expect(out[0]?.deprecated_in).toBe('2.1.50');
  });
});

const FIXTURE = `# Changelog

## 2.1.92

- Removed \`/vim\` command (toggle vim mode via \`/config\` → Editor mode)
- Removed \`/tag\`

## 2.1.90

- Removed the startup "setup issues" warning — run \`/doctor\` to see it instead
- Fixed \`--json-schema\` so the model can no longer re-call it indefinitely

## 2.1.73

- Deprecated \`/output-style\` in favor of output styles in settings
`;

describe('extractRemovalCandidates', () => {
  const cands = extractRemovalCandidates(FIXTURE);

  it('proposes symbols that are the object of Removed/Deprecated, with the version', () => {
    const byName = new Map(cands.map((c) => [c.symbol, c]));
    expect(byName.get('/vim')).toMatchObject({ version: '2.1.92', verb: 'Removed' });
    expect(byName.get('/tag')).toMatchObject({ version: '2.1.92', verb: 'Removed' });
    expect(byName.get('/output-style')).toMatchObject({ version: '2.1.73', verb: 'Deprecated' });
  });

  it('rejects a symbol merely referenced later in the sentence', () => {
    // "Removed the startup warning — run `/doctor`" must not propose /doctor.
    expect(cands.some((c) => c.symbol === '/doctor')).toBe(false);
  });

  it('rejects a bullet that does not begin with Removed/Deprecated', () => {
    expect(cands.some((c) => c.symbol === '--json-schema')).toBe(false);
  });

  it('reaches the object across bounded connective filler', () => {
    const wide = extractRemovalCandidates(
      [
        '## 2.1.5',
        '- Removed support for `--legacy-flag`',
        '- Removed the deprecated `/old-cmd`',
        '- Deprecated use of `LEGACY_ENV`',
      ].join('\n')
    );
    const names = wide.map((c) => c.symbol);
    expect(names).toContain('--legacy-flag');
    expect(names).toContain('/old-cmd');
    expect(names).toContain('LEGACY_ENV');
  });

  it('reaches the object across "experimental", and the binary then proves the removal', () => {
    // The 2.1.352 bullet. The names in parentheses are not objects of "Removed", so
    // CONFIRMED_REMOVALS holds them.
    const found = extractRemovalCandidates(
      '## 2.1.352\n- Removed the experimental `CLAUDE_CODE_ENABLE_XAA` sign-in for MCP servers (`claude mcp xaa`, `--xaa`, `oauth.xaa`, `xaaIdp`); these servers now use normal OAuth sign-in in `/mcp`\n'
    );
    expect(found.map((c) => c.symbol)).toEqual(['CLAUDE_CODE_ENABLE_XAA']);
    const binary = {
      observedVersions: ['2.1.351', '2.1.352'],
      symbols: [{ type: 'env_var', symbol: 'CLAUDE_CODE_ENABLE_XAA', last_seen: '2.1.351' }],
    };
    expect(corroboratedRemovals(found, binary)).toEqual([
      { type: 'env_var', symbol: 'CLAUDE_CODE_ENABLE_XAA', removed_in: '2.1.352' },
    ]);
  });

  it('still rejects a symbol past a clause break, not the object', () => {
    const wide = extractRemovalCandidates(
      '## 2.1.5\n- Removed the confusing banner — run `/status` to see it\n'
    );
    expect(wide.some((c) => c.symbol === '/status')).toBe(false);
  });
});

describe('extractRemovalCandidates: lists of objects', () => {
  it('takes every object joined by a comma or "and"', () => {
    const names = extractRemovalCandidates(
      [
        '## 2.1.349',
        '- Removed `/design-login`, `/design consent` and `/design revoke`, now that it closed',
        '## 2.1.300',
        '- Removed the `--sandbox` and `--no-sandbox` flags from `claude remote-control`',
      ].join('\n')
    ).map((c) => `${c.version} ${c.symbol}`);
    expect(names).toEqual([
      '2.1.349 /design-login',
      '2.1.349 /design consent',
      '2.1.349 /design revoke',
      '2.1.300 --sandbox',
      '2.1.300 --no-sandbox',
    ]);
  });

  it('stops at any other word between two backticked names', () => {
    const names = extractRemovalCandidates(
      '## 2.1.5\n- Removed `/old` — use `/new` instead\n- Removed `/a` from `/b`\n'
    ).map((c) => c.symbol);
    expect(names).toEqual(['/old', '/a']);
  });

  it('reads parsed blocks the same way as markdown', () => {
    const blocks = [{ version: '2.1.5', bullets: ['- Removed `/a` and `/b`', '- Fixed `/c`'] }];
    expect(removalCandidatesFromBlocks(blocks).map((c) => c.symbol)).toEqual(['/a', '/b']);
  });
});

describe('corroboratedRemovals', () => {
  const cand = (symbol: string, version: string, verb: RemovalCandidate['verb'] = 'Removed') => ({
    symbol,
    version,
    verb,
    text: `- ${verb} \`${symbol}\``,
  });
  const binary = {
    observedVersions: ['2.1.351', '2.1.347', '2.1.348', '2.1.349', '2.1.350'],
    symbols: [
      { type: 'command', symbol: '/design-login', last_seen: '2.1.348' },
      { type: 'command', symbol: '/still-here', last_seen: '2.1.351' },
      { type: 'command', symbol: '/left-early', last_seen: '2.1.347' },
    ],
  };

  it('removes a name whose last sighting is the release before the announcement', () => {
    expect(corroboratedRemovals([cand('/design-login', '2.1.349')], binary)).toEqual([
      { type: 'command', symbol: '/design-login', removed_in: '2.1.349' },
    ]);
  });

  it('does not remove a name the binary still carries', () => {
    expect(corroboratedRemovals([cand('/still-here', '2.1.349')], binary)).toEqual([]);
  });

  it('does not remove a name whose dates disagree with the changelog', () => {
    expect(corroboratedRemovals([cand('/left-early', '2.1.349')], binary)).toEqual([]);
  });

  it('does not remove when the changelog names a release the binary did not read', () => {
    // 2.1.348 failed to download: the binary read 2.1.347 and 2.1.349 only, so
    // nothing shows the name was still in 2.1.348.
    const gap = {
      observedVersions: ['2.1.347', '2.1.349'],
      symbols: [{ type: 'command', symbol: '/design-login', last_seen: '2.1.347' }],
    };
    const releases = ['2.1.347', '2.1.348', '2.1.349'];
    expect(corroboratedRemovals([cand('/design-login', '2.1.349')], gap, releases)).toEqual([]);
    // Control: with no changelog heading for 2.1.348, the two dates are adjacent.
    expect(corroboratedRemovals([cand('/design-login', '2.1.349')], gap, [])).toEqual([
      { type: 'command', symbol: '/design-login', removed_in: '2.1.349' },
    ]);
  });

  it('lists a name once when the changelog announces it twice', () => {
    expect(
      corroboratedRemovals(
        [cand('/design-login', '2.1.349'), cand('/design-login', '2.1.349')],
        binary
      )
    ).toEqual([{ type: 'command', symbol: '/design-login', removed_in: '2.1.349' }]);
  });

  it('does not remove across a release missing from the observations', () => {
    const gap = { ...binary, observedVersions: ['2.1.348', '2.1.350'] };
    expect(corroboratedRemovals([cand('/design-login', '2.1.349')], gap)).toEqual([]);
  });

  it('ignores deprecations, unknown names and declined removals', () => {
    const declined = DECLINED_REMOVALS[0];
    if (!declined) throw new Error('DECLINED_REMOVALS is empty');
    const withDeclined = {
      observedVersions: ['2.1.1', declined.version],
      symbols: [{ type: 'env_var', symbol: declined.symbol, last_seen: '2.1.1' }],
    };
    expect(corroboratedRemovals([cand(declined.symbol, declined.version)], withDeclined)).toEqual(
      []
    );
    expect(
      corroboratedRemovals(
        [cand('/design-login', '2.1.349', 'Deprecated'), cand('/nobody', '2.1.349')],
        binary
      )
    ).toEqual([]);
  });

  it('changelogRemovals adds the corroborated ones to the confirmed list', () => {
    expect(changelogRemovals([cand('/design-login', '2.1.349')], undefined)).toEqual([
      ...CONFIRMED_REMOVALS,
    ]);
    expect(changelogRemovals([cand('/design-login', '2.1.349')], binary)).toEqual([
      ...CONFIRMED_REMOVALS,
      { type: 'command', symbol: '/design-login', removed_in: '2.1.349' },
    ]);
  });

  it('applyChangelogRemovals keeps the earliest entry in either order', () => {
    const out = applyChangelogRemovals(
      [rec({ symbol: '/x' })],
      [
        { type: 'command', symbol: '/x', removed_in: '2.1.5' },
        { type: 'command', symbol: '/x', removed_in: '2.1.9' },
      ]
    );
    expect(out[0]?.removed_in).toBe('2.1.5');
  });

  it('applyChangelogRemovals applies a given list, earliest entry first', () => {
    const out = applyChangelogRemovals(
      [rec({ symbol: '/x' })],
      [
        { type: 'command', symbol: '/x', removed_in: '2.1.9' },
        { type: 'command', symbol: '/x', removed_in: '2.1.5' },
      ]
    );
    expect(out[0]?.removed_in).toBe('2.1.5');
  });
});

describe('DECLINED_REMOVALS', () => {
  it('every entry is unique, dated and gives a reason', () => {
    const keys = new Set<string>();
    for (const d of DECLINED_REMOVALS) {
      expect(d.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(d.reason.length).toBeGreaterThan(0);
      const key = `${d.symbol}@${d.version}`;
      expect(keys.has(key)).toBe(false);
      keys.add(key);
    }
  });
});
