// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Maintainer tool — the "propose" half of the changelog removal lane
 * ([[scripts/removals.ts]]). Reads the changelog (fetched, or `--changelog
 * <file>`), runs the tight-grammar candidate extractor, and prints the retirement
 * bullets that (a) name a symbol the dataset already knows and (b) aren't already
 * confirmed in `CONFIRMED_REMOVALS` or declined in `DECLINED_REMOVALS`. A removal
 * that the binary corroborates is already gone from the dataset, so it is not
 * listed. Confirm or decline each listed one in `scripts/removals.ts`. It only
 * reports — it never writes data.
 *
 * `--names` prints the open removal candidates on one line instead (`symbol@version`,
 * space-separated, empty when none). The release bot withholds auto-merge on a
 * non-empty line (see check-auto-merge.ts).
 *
 * Usage: tsx scripts/find-removals.ts [--changelog <file>] [--dataset <latest.json>] [--names]
 */
import { readFile } from 'node:fs/promises';

import { runCli, loadChangelog } from './lib.js';
import { parseChangelog } from './scrape-changelog.js';
import {
  CONFIRMED_DEPRECATIONS,
  CONFIRMED_REMOVALS,
  isDeclinedRemoval,
  removalCandidatesFromBlocks,
} from './removals.js';

const DEFAULT_DATASET = 'data/latest.json';

interface Options {
  changelogPath?: string;
  datasetPath: string;
  names: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { datasetPath: DEFAULT_DATASET, names: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--names') {
      options.names = true;
    } else if (arg === '--changelog' || arg === '--dataset') {
      // Require an explicit value: a bare flag must not silently fall back to the
      // default (a typo would scan the wrong inputs and still report "up to date").
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a path`);
      if (arg === '--changelog') options.changelogPath = value;
      else options.datasetPath = value;
    } else {
      // Reject unknown args rather than ignoring them: a mistyped `--changelog`
      // would otherwise be dropped and the tool would scan the default sources
      // and still report "up to date". Mirrors reextract-binaries.ts parseArgs.
      throw new Error(`Unknown argument "${arg}". Expected --changelog, --dataset or --names.`);
    }
  }
  return options;
}

export async function main(argv: string[]): Promise<number> {
  const options = parseArgs(argv);
  const markdown = await loadChangelog(options.changelogPath);
  const dataset = JSON.parse(await readFile(options.datasetPath, 'utf-8')) as {
    symbols: Array<{ symbol: string }>;
  };

  const known = new Set(dataset.symbols.map((s) => s.symbol));
  // Confirm per verb, not across both lists: a symbol already in
  // CONFIRMED_DEPRECATIONS must still surface if the changelog LATER *removes* it
  // (that removal isn't in CONFIRMED_REMOVALS yet), and vice-versa.
  const confirmedRemovals = new Set(CONFIRMED_REMOVALS.map((r) => r.symbol));
  const confirmedDeprecations = new Set(CONFIRMED_DEPRECATIONS.map((d) => d.symbol));
  // The scrape's own parser, so this lists exactly the candidates the scrape sees.
  const candidates = removalCandidatesFromBlocks(parseChangelog(markdown)).filter(
    (c) =>
      known.has(c.symbol) &&
      !(c.verb === 'Removed' ? confirmedRemovals : confirmedDeprecations).has(c.symbol) &&
      !(c.verb === 'Removed' && isDeclinedRemoval(c))
  );

  if (options.names) {
    // Removals only: a deprecation has no decline list, so a "no" would block the
    // bot for good, and a missed deprecation leaves the record present anyway.
    const open = candidates.filter((c) => c.verb === 'Removed');
    console.log(open.map((c) => `${c.symbol}@${c.version}`).join(' '));
    return 0;
  }

  if (candidates.length === 0) {
    console.log('No new removal candidates — CONFIRMED_REMOVALS is up to date.');
    return 0;
  }
  console.log(
    `${candidates.length} removal candidate(s) to review — confirm real retirements in scripts/removals.ts:\n`
  );
  for (const c of candidates) {
    console.log(`[${c.version}] ${c.verb} ${c.symbol}`);
    console.log(`    ${c.text}`);
  }
  return 0;
}

runCli(import.meta.url, 'finding removals', main);
