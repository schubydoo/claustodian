// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Changelog lifecycle lane — policy + the curated retirement/deprecation lists.
 *
 * The changelog scraper is introduce-only: once a symbol is seen it carries
 * forward into every later snapshot, because a lifecycle end is unsafe to infer
 * from prose. The obvious grammar has a ~75% false-positive rate — "Removed the
 * startup warning — see `/doctor`" MENTIONS /doctor, it does not remove it;
 * dozens of "... no longer ..." bullets are behavior changes, not retirements.
 *
 * So this is a hybrid: `extractRemovalCandidates` proposes with a tight grammar
 * (the symbol must be the grammatical object of Removed/Deprecated), and a human
 * confirms each real event into `CONFIRMED_REMOVALS` / `CONFIRMED_DEPRECATIONS`
 * with the version that announced it. The two events differ in how they read:
 *
 *  - REMOVAL — `applyChangelogRemovals` sets `removed_in`, so the symbol vanishes
 *    from every snapshot at/after that version (the same version-accurate mechanic
 *    the binary lane uses; absence, not a status flip, is how a removal reads).
 *    The symbol stays present/active in earlier snapshots.
 *  - DEPRECATION — `applyChangelogDeprecations` sets `deprecated_in`; the symbol
 *    STILL EXISTS (discouraged, not gone), so it stays present and its `status`
 *    flips to `deprecated` at/after that version (per-snapshot, in assembleSnapshots).
 *    A later removal composes: active → deprecated → absent.
 */
import { compareVersionsAsc, type ExtractedSymbolType } from './lib.js';

/** A maintainer-confirmed changelog retirement: this symbol is gone as of `removed_in`. */
export interface ConfirmedRemoval {
  type: ExtractedSymbolType;
  symbol: string;
  /** The version whose changelog announced the removal (the first version without it). */
  removed_in: string;
}

/**
 * The audited retirements (see scratch/needs-review-audit.md workflow). A symbol
 * belongs here when the changelog explicitly retires it, or when the binary lane
 * proves an unannounced rename: the old name leaves every release from `removed_in`
 * on, and the new name appears in that same release. `/vim` and `/tag` are
 * announced and corroborated by the binary lane (last observed 2.1.91, i.e. gone at
 * 2.1.92). `/less-permission-prompts` is a rename: 2.1.111 and 2.1.112 register it,
 * and 2.1.113 registers `/fewer-permission-prompts` with the same description.
 * `--sandbox` and `--no-sandbox` are announced at 2.1.300 ("Removed the `--sandbox`
 * and `--no-sandbox` flags from `claude remote-control`"). Their only scope is
 * `remote-control`, and from 2.1.300 passing either one exits with an error. The
 * binary lane cannot corroborate them: a hand-written argv loop parses them, and
 * the extractor does not read that loop. An announced removal that the binary DOES
 * corroborate needs no entry here (see corroboratedRemovals).
 * `CLAUDE_CODE_OPUS_4_6_FAST_MODE_OVERRIDE` is announced at 2.1.160 ("Removed …; the
 * environment variable is now a no-op"). The binary read it up to 2.1.211, so the two
 * dates do not agree and the binary cannot corroborate it. As with `--sandbox`, the
 * announcing release is the date. `--xaa` and `xaaIdp` are announced at 2.1.352
 * ("Removed the experimental `CLAUDE_CODE_ENABLE_XAA` sign-in for MCP servers (…)"),
 * and the binary last registers them and the `xaaIdp` subkeys in 2.1.351. The bullet
 * names them in parentheses or not at all, so the grammar does not propose them; it does
 * propose the env var, which the binary corroborates. Announced removals that are not
 * applied are in DECLINED_REMOVALS.
 */
export const CONFIRMED_REMOVALS: readonly ConfirmedRemoval[] = [
  { type: 'command', symbol: '/vim', removed_in: '2.1.92' },
  { type: 'command', symbol: '/tag', removed_in: '2.1.92' },
  { type: 'command', symbol: '/less-permission-prompts', removed_in: '2.1.113' },
  { type: 'cli_flag', symbol: '--sandbox', removed_in: '2.1.300' },
  { type: 'cli_flag', symbol: '--no-sandbox', removed_in: '2.1.300' },
  { type: 'env_var', symbol: 'CLAUDE_CODE_OPUS_4_6_FAST_MODE_OVERRIDE', removed_in: '2.1.160' },
  { type: 'cli_flag', symbol: '--xaa', removed_in: '2.1.352' },
  { type: 'config_key', symbol: 'xaaIdp', removed_in: '2.1.352' },
  { type: 'config_key', symbol: 'xaaIdp.callbackPort', removed_in: '2.1.352' },
  { type: 'config_key', symbol: 'xaaIdp.clientId', removed_in: '2.1.352' },
  { type: 'config_key', symbol: 'xaaIdp.issuer', removed_in: '2.1.352' },
];

/** A changelog "Removed" bullet that a maintainer decided not to apply, and why. */
export interface DeclinedRemoval {
  symbol: string;
  /** The version whose changelog bullet proposes the removal. */
  version: string;
  reason: string;
}

/**
 * Removal candidates that stay unapplied, so that the bot does not hold back every
 * update on them. Each one is a judgment call: the changelog says "Removed", but the
 * binary still carries the name and something still reads it.
 */
export const DECLINED_REMOVALS: readonly DeclinedRemoval[] = [
  {
    symbol: '/agents',
    version: '2.1.198',
    reason: 'only the wizard was removed; the command is still in the binary',
  },
  {
    symbol: 'subagentStatusLine',
    version: '2.1.323',
    reason: 'settings files that hold the key still load, and the binary still reads it',
  },
];

/** True when `candidate` is a removal that a maintainer declined. */
export function isDeclinedRemoval(candidate: { symbol: string; version: string }): boolean {
  return DECLINED_REMOVALS.some(
    (d) => d.symbol === candidate.symbol && d.version === candidate.version
  );
}

/** The part of the binary observations that corroboratedRemovals reads. */
export interface RemovalEvidence {
  observedVersions: readonly string[];
  symbols: ReadonlyArray<{ type: string; symbol: string; last_seen: string }>;
}

/**
 * The announced removals that the binary lane proves on its own, with no list entry.
 * A "Removed" candidate counts when the binary's last sighting of the name is the
 * release just before the announcing one, and the binary read the announcing release.
 * Two sources then agree on the event and its date.
 *
 * "Just before" is taken over every release that either source knows: the observed
 * versions plus `releases` (the changelog headings). So a release that the changelog
 * names but the binary lane did not read, such as a download that failed, sits between
 * the two dates and breaks the agreement. The candidate then stays for a human.
 *
 * The binary's own text rule cannot do this for a changelog or docs record: the
 * changelog is the removal authority for those (see enrichWithBinary), and a dead
 * command's name often lives on in other messages (2.1.349 still prints "run
 * /design-login" after removing the command).
 */
export function corroboratedRemovals(
  candidates: readonly RemovalCandidate[],
  binary: RemovalEvidence,
  releases: readonly string[] = []
): ConfirmedRemoval[] {
  const observed = new Set(binary.observedVersions);
  const known = [...new Set([...binary.observedVersions, ...releases])].sort(compareVersionsAsc);
  const before = (version: string) => known[known.indexOf(version) - 1];
  const out = new Map<string, ConfirmedRemoval>();
  for (const candidate of candidates) {
    if (candidate.verb !== 'Removed' || isDeclinedRemoval(candidate)) continue;
    if (!observed.has(candidate.version)) continue;
    const previous = before(candidate.version);
    if (previous === undefined || !observed.has(previous)) continue;
    for (const obs of binary.symbols) {
      if (obs.symbol !== candidate.symbol || obs.last_seen !== previous) continue;
      const key = `${obs.type}:${obs.symbol}`;
      // Every accepted candidate for a key has the same date (the one after
      // last_seen), so the first one is as good as any.
      if (!out.has(key)) {
        out.set(key, {
          type: obs.type as ExtractedSymbolType,
          symbol: obs.symbol,
          removed_in: candidate.version,
        });
      }
    }
  }
  return [...out.values()];
}

/**
 * Every removal to apply: the confirmed list plus the corroborated candidates. The
 * scrape and the coverage gate both call this with candidates and release versions
 * from parseChangelog, so they agree on what was removed.
 */
export function changelogRemovals(
  candidates: readonly RemovalCandidate[],
  binary: RemovalEvidence | undefined,
  releases: readonly string[] = []
): ConfirmedRemoval[] {
  return binary
    ? [...CONFIRMED_REMOVALS, ...corroboratedRemovals(candidates, binary, releases)]
    : [...CONFIRMED_REMOVALS];
}

/**
 * Overlays the retirements (by default the confirmed list) onto the finalized
 * records: a matching
 * symbol gets `removed_in` set (earliest removal wins if another lane already set
 * one), which drops it from snapshots at/after that version. Everything else is
 * returned untouched. Never changes `status` — a removed symbol simply stops
 * appearing; in the snapshots where it IS present it was genuinely live.
 */
export function applyChangelogRemovals<
  T extends { type: string; symbol: string; removed_in: string | null },
>(records: readonly T[], removals: readonly ConfirmedRemoval[] = CONFIRMED_REMOVALS): T[] {
  const byKey = new Map<string, ConfirmedRemoval>();
  for (const r of removals) {
    const key = `${r.type}:${r.symbol}`;
    const prior = byKey.get(key);
    if (!prior || compareVersionsAsc(r.removed_in, prior.removed_in) < 0) byKey.set(key, r);
  }
  return records.map((record) => {
    const removal = byKey.get(`${record.type}:${record.symbol}`);
    if (!removal) return record;
    const removed_in =
      record.removed_in !== null && compareVersionsAsc(record.removed_in, removal.removed_in) < 0
        ? record.removed_in
        : removal.removed_in;
    return removed_in === record.removed_in ? record : { ...record, removed_in };
  });
}

/** A maintainer-confirmed changelog deprecation: this symbol is discouraged as of `deprecated_in`. */
export interface ConfirmedDeprecation {
  type: ExtractedSymbolType;
  symbol: string;
  /** The version whose changelog announced the deprecation. */
  deprecated_in: string;
}

/**
 * The audited deprecations. Unlike a removal, a deprecated symbol STILL EXISTS —
 * it is discouraged, not gone — so it stays present in snapshots and its `status`
 * flips to `deprecated` at/after `deprecated_in` (handled per-version in
 * assembleSnapshots; see applyChangelogDeprecations). Both current entries are
 * verbatim "Deprecated `X`" changelog bullets. A later removal composes with the
 * deprecation (active → deprecated → absent): `CLAUDE_CODE_OPUS_4_6_FAST_MODE_OVERRIDE`
 * is removed at 2.1.160 (CONFIRMED_REMOVALS). Whether `/output-style` (gone from the
 * binary ~2.1.91) was later removed is a separate, parked call
 * (scratch/removal-judgment-calls.md).
 */
export const CONFIRMED_DEPRECATIONS: readonly ConfirmedDeprecation[] = [
  { type: 'command', symbol: '/output-style', deprecated_in: '2.1.73' },
  { type: 'env_var', symbol: 'CLAUDE_CODE_OPUS_4_6_FAST_MODE_OVERRIDE', deprecated_in: '2.1.154' },
];

/**
 * Overlays the confirmed deprecations: a matching symbol gets `deprecated_in` set
 * (earliest deprecation wins). This is metadata only — the per-version `status`
 * flip to `deprecated` happens in assembleSnapshots, so the symbol reads `active`
 * in snapshots before `deprecated_in` and `deprecated` at/after (while still
 * present). Everything else is returned untouched.
 */
export function applyChangelogDeprecations<
  T extends { type: string; symbol: string; deprecated_in?: string },
>(records: readonly T[]): T[] {
  const byKey = new Map(CONFIRMED_DEPRECATIONS.map((d) => [`${d.type}:${d.symbol}`, d]));
  return records.map((record) => {
    const deprecation = byKey.get(`${record.type}:${record.symbol}`);
    if (!deprecation) return record;
    const deprecated_in =
      record.deprecated_in !== undefined &&
      compareVersionsAsc(record.deprecated_in, deprecation.deprecated_in) < 0
        ? record.deprecated_in
        : deprecation.deprecated_in;
    return deprecated_in === record.deprecated_in ? record : { ...record, deprecated_in };
  });
}

/** A removal/deprecation bullet the tight grammar proposes for maintainer review. */
export interface RemovalCandidate {
  version: string;
  verb: 'Removed' | 'Deprecated';
  symbol: string;
  text: string;
}

/** The opening of a retirement bullet: the verb, filler words, then the first object. */
const REMOVAL_BULLET =
  /^[-*]\s+(Removed|Deprecated)(?:\s+(?:the|a|an|old|new|stale|legacy|unused|deprecated|experimental|support|for|use|of|to))*\s+`([^`]+)`/;

/**
 * A further object in the same list: "Removed `/a`, `/b` and `/c`", "Removed the
 * `--x` and `--y` flags". Only a comma or "and" may sit between two objects, so a
 * symbol after any other word ("Removed `/a` — use `/b`") is not taken.
 */
const NEXT_OBJECT = /^(?:\s*,\s*(?:and\s+)?|\s+and\s+)`([^`]+)`/;

/** The candidates of one bullet, in order. A bullet that does not match gives none. */
export function removalCandidatesInBullet(version: string, line: string): RemovalCandidate[] {
  const text = line.trim();
  const match = text.match(REMOVAL_BULLET);
  if (!match) return [];
  const verb = match[1] as RemovalCandidate['verb'];
  const out: RemovalCandidate[] = [{ version, verb, symbol: match[2] as string, text }];
  let rest = text.slice(match[0].length);
  for (let next = rest.match(NEXT_OBJECT); next; next = rest.match(NEXT_OBJECT)) {
    out.push({ version, verb, symbol: next[1] as string, text });
    rest = rest.slice(next[0].length);
  }
  return out;
}

/**
 * Tight-grammar candidate extractor (the "propose" half of the hybrid). Matches a
 * changelog bullet that BEGINS with Removed/Deprecated and whose first backticked
 * token is the object — reachable only across a bounded whitelist of connective
 * filler words ("the", "support for", "deprecated", "use of", …), so both
 * "Removed `/vim`" and "Removed support for `--foo`" match, while the symbol being
 * merely referenced later past a clause break stays rejected ("Removed the startup
 * warning — see `/doctor`" — "warning" is not in the whitelist, so the run stops
 * before the backtick). Further objects joined by a comma or "and" are candidates
 * too (see NEXT_OBJECT). It does not decide truth; a maintainer confirms real
 * retirements into CONFIRMED_REMOVALS, or the binary corroborates them
 * (corroboratedRemovals). Callers typically filter to symbols the dataset knows and
 * drop already-confirmed ones.
 */
export function extractRemovalCandidates(markdown: string): RemovalCandidate[] {
  const out: RemovalCandidate[] = [];
  let version: string | null = null;
  for (const line of markdown.split('\n')) {
    const header = line.match(/^##\s+([0-9]+\.[0-9]+\.[0-9]+)/);
    if (header) {
      version = header[1] as string;
      continue;
    }
    if (version) out.push(...removalCandidatesInBullet(version, line));
  }
  return out;
}

/** extractRemovalCandidates over parsed changelog blocks. */
export function removalCandidatesFromBlocks(
  blocks: ReadonlyArray<{ version: string; bullets: readonly string[] }>
): RemovalCandidate[] {
  return blocks.flatMap((block) =>
    block.bullets.flatMap((bullet) => removalCandidatesInBullet(block.version, bullet))
  );
}
