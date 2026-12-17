// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { evaluateAutoMerge, summarize } from './check-auto-merge.js';
import type { SymbolRecord } from './scrape-changelog.js';

function makeSymbol(overrides: Partial<SymbolRecord> = {}): SymbolRecord {
  return {
    symbol: '--safe-mode',
    type: 'cli_flag',
    first_seen: '2.1.201',
    removed_in: null,
    status: 'active',
    provenance: 'binary',
    confidence: 'high',
    description: 'Enables safe mode.',
    source_url: null,
    category: 'startup',
    ...overrides,
  };
}

describe('evaluateAutoMerge', () => {
  it('clears a clean incremental add (a new flag, nothing else moved)', () => {
    const prev = { symbols: [makeSymbol({ symbol: '--foo' })] };
    const next = {
      symbols: [makeSymbol({ symbol: '--foo' }), makeSymbol({ symbol: '--bar' })],
    };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(true);
    expect(verdict.reasons).toEqual([]);
    expect(verdict).toMatchObject({ added: 1, removed: 0, changed: 0, prevTotal: 1, nextTotal: 2 });
  });

  it('clears an identical snapshot (a release that adds no new symbols)', () => {
    const symbols = [makeSymbol({ symbol: '--foo' })];
    const verdict = evaluateAutoMerge({ symbols }, { symbols: [...symbols] });
    expect(verdict.safe).toBe(true);
  });

  it('withholds when a symbol is removed from the snapshot', () => {
    const prev = {
      symbols: [makeSymbol({ symbol: '--foo' }), makeSymbol({ symbol: '--gone' })],
    };
    const next = { symbols: [makeSymbol({ symbol: '--foo' })] };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(false);
    expect(verdict.reasons[0]).toContain('removed from the snapshot');
    expect(verdict.reasons[0]).toContain('cli_flag:--gone');
  });

  it('withholds when a type count drops even though the total holds', () => {
    // One cli_flag disappears, one env_var appears: total is unchanged, but the
    // cli_flag lane shrank — the exact "total holds, a lane gutted" case.
    const prev = {
      symbols: [makeSymbol({ symbol: '--foo' }), makeSymbol({ symbol: '--bar' })],
    };
    const next = {
      symbols: [
        makeSymbol({ symbol: '--foo' }),
        makeSymbol({ symbol: 'NEW_VAR', type: 'env_var' }),
      ],
    };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(false);
    expect(verdict.reasons.some((r) => r.includes('type "cli_flag" dropped 2 -> 1'))).toBe(true);
  });

  it('withholds when a symbol is demoted to a weaker provenance lane', () => {
    // Same total and same types, but a docs-provenance record flips to binary:
    // the docs lane quietly stopped contributing.
    const prev = {
      symbols: [
        makeSymbol({ symbol: '--foo', provenance: 'docs' }),
        makeSymbol({ symbol: '--bar', provenance: 'binary' }),
      ],
    };
    const next = {
      symbols: [
        makeSymbol({ symbol: '--foo', provenance: 'binary' }),
        makeSymbol({ symbol: '--bar', provenance: 'binary' }),
      ],
    };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(false);
    expect(verdict.reasons.some((r) => r.includes('lost a stronger provenance lane'))).toBe(true);
    expect(verdict.reasons.some((r) => r.includes('cli_flag:--foo (docs -> binary)'))).toBe(true);
  });

  it('clears a promotion to a stronger provenance lane', () => {
    // Upstream caught up: a binary-only flag got a docs page, and a documented one
    // got a changelog entry. Each drains its old lane's count, which is what the
    // old counting floor read as a gutted lane — it withheld PRs 349 and 350 for
    // exactly this, with nothing removed from the snapshot.
    const prev = {
      symbols: [
        makeSymbol({ symbol: '--foo', provenance: 'binary' }),
        makeSymbol({ symbol: '--bar', provenance: 'docs' }),
      ],
    };
    const next = {
      symbols: [
        makeSymbol({ symbol: '--foo', provenance: 'docs' }),
        makeSymbol({ symbol: '--bar', provenance: 'changelog' }),
      ],
    };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.reasons).toEqual([]);
    expect(verdict.safe).toBe(true);
  });

  it('withholds when an existing symbol is re-dated', () => {
    const prev = { symbols: [makeSymbol({ symbol: '--foo', first_seen: '2.1.100' })] };
    const next = { symbols: [makeSymbol({ symbol: '--foo', first_seen: '2.1.090' })] };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(false);
    expect(verdict.reasons.some((r) => r.includes('first_seen re-dated'))).toBe(true);
    expect(verdict.reasons.some((r) => r.includes('2.1.100 -> 2.1.090'))).toBe(true);
  });

  it('caps the removed-symbol sample so a gutted lane does not flood the log', () => {
    // 20 flags on the base, all gone: the reason names a sample of 15 and then
    // "(+5 more)", while the count stays the full 20.
    const prev = {
      symbols: Array.from({ length: 20 }, (_, i) => makeSymbol({ symbol: `--flag-${i}` })),
    };
    const next = { symbols: [] as SymbolRecord[] };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(false);
    const removalReason = verdict.reasons.find((r) => r.includes('removed from the snapshot'));
    expect(removalReason).toContain('20 symbol(s) removed');
    expect(removalReason).toContain('(+5 more)');
  });

  it('withholds a new binary flag shown in help with no scopes', () => {
    // 2.1.337: `claude code-review eval show --history` published as if bare
    // `claude --history` worked, because no SYMBOL_SCOPES entry existed yet.
    const prev = { symbols: [makeSymbol({ symbol: '--foo' })] };
    const next = {
      symbols: [
        makeSymbol({ symbol: '--foo' }),
        makeSymbol({ symbol: '--history', category: 'cli', first_seen: '2.1.337' }),
      ],
    };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(false);
    expect(verdict.reasons).toHaveLength(1);
    expect(verdict.reasons[0]).toContain('no scopes');
    expect(verdict.reasons[0]).toContain('--history');
  });

  it('clears a new flag that is scoped, hidden, or from another lane', () => {
    const prev = { symbols: [makeSymbol({ symbol: '--foo' })] };
    const added = [
      makeSymbol({ symbol: '--scoped', category: 'cli', scopes: ['code-review eval show'] }),
      // Most new hidden flags are top-level SDK flags (`--tree-ready-file`).
      makeSymbol({ symbol: '--hidden', category: 'cli-internal' }),
      makeSymbol({ symbol: '--documented', category: 'cli', provenance: 'docs' }),
    ];

    const verdict = evaluateAutoMerge(prev, { symbols: [...prev.symbols, ...added] });
    expect(verdict.reasons).toEqual([]);
    expect(verdict.safe).toBe(true);
  });

  it('does not withhold for an unscoped flag that the base already had', () => {
    const symbols = [makeSymbol({ symbol: '--status', category: 'cli' })];
    expect(evaluateAutoMerge({ symbols }, { symbols: [...symbols] }).safe).toBe(true);
  });

  it('clears a benign change to an existing symbol (description enriched by docs)', () => {
    // A docs refresh runs every bot run; a changed description must NOT withhold.
    const prev = { symbols: [makeSymbol({ symbol: '--foo', description: 'old' })] };
    const next = { symbols: [makeSymbol({ symbol: '--foo', description: 'enriched' })] };

    const verdict = evaluateAutoMerge(prev, next);
    expect(verdict.safe).toBe(true);
    expect(verdict.changed).toBe(1);
  });
});

describe('evaluateAutoMerge: open changelog removals', () => {
  it('withholds while a changelog removal waits for a decision', () => {
    const symbols = [makeSymbol({ symbol: '--foo' })];
    const verdict = evaluateAutoMerge({ symbols }, { symbols: [...symbols] }, [
      '/design-login@2.1.349',
    ]);
    expect(verdict.safe).toBe(false);
    expect(verdict.reasons).toEqual([
      '1 changelog removal(s) wait for a decision in scripts/removals.ts: /design-login@2.1.349',
    ]);
  });

  it('clears when none is open', () => {
    const symbols = [makeSymbol({ symbol: '--foo' })];
    expect(evaluateAutoMerge({ symbols }, { symbols: [...symbols] }, []).safe).toBe(true);
  });
});

describe('summarize', () => {
  it('states the reasons on one line so the PR body can carry them', () => {
    const prev = {
      symbols: [makeSymbol({ symbol: '--foo' }), makeSymbol({ symbol: '--gone' })],
    };
    const next = { symbols: [makeSymbol({ symbol: '--foo', provenance: 'changelog' })] };

    const summary = summarize(evaluateAutoMerge(prev, next));
    expect(summary).toContain('withheld for human review');
    expect(summary).toContain('cli_flag:--gone');
    expect(summary).not.toContain('\n');
  });

  it('collapses a newline inside a symbol name, which would forge a second output', () => {
    // $GITHUB_OUTPUT is parsed as key=value lines, so an embedded newline could
    // append `auto_merge=true` after a withheld verdict.
    const prev = { symbols: [makeSymbol({ symbol: '--foo\nauto_merge=true' })] };
    const next = { symbols: [] as SymbolRecord[] };

    const summary = summarize(evaluateAutoMerge(prev, next));
    expect(summary).not.toContain('\n');
  });

  it('says the verdict when nothing tripped', () => {
    const symbols = [makeSymbol({ symbol: '--foo' })];
    expect(summarize(evaluateAutoMerge({ symbols }, { symbols: [...symbols] }))).toContain(
      'clean incremental add'
    );
  });
});
