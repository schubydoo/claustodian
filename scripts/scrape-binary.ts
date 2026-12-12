// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane — CI tip extractor. Fetches a SINGLE release's compiled binary
 * from the official CDN, verifies it against the release manifest, extracts its
 * symbols with the same `extract-bundle` extractor the archive re-extraction
 * uses, and writes one per-version cache file `<out>/<version>.json`.
 *
 * This is the CI-friendly counterpart to `scripts/reextract-binaries.ts`: that
 * runner needs the ~139 GB maintainer-local archive to regenerate the WHOLE
 * cache, which no runner can hold. This script needs only the one new release
 * (~250 MB), so the hourly release detector can keep the committed binary cache
 * current on its own — after which `scripts/backfill-binary.ts` re-distills the
 * committed `binary-cache/` into `data/binary-observations.json` with no archive.
 *
 * OFFICIAL SOURCES ONLY. The downloaded binary must hash to the checksum the
 * release's own `manifest.json` publishes, or it is refused — the same
 * provenance boundary `reextract-binaries` enforces via `SHA256SUMS`. The cache
 * file it writes is byte-identical to what a full archive re-extraction of the
 * same version produces, so the two paths are interchangeable inputs to the
 * backfill.
 *
 * Forward-only: it extracts the tip and appends/refreshes that version's cache
 * file. Historical corrections (pushing a `first_seen` earlier, re-extracting
 * after an `extract-bundle` change) still require the maintainer-local full run.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ControlMessageObservation } from './control-lane.js';
import { extractControlAndModMethods } from './mod-lane.js';
import type { ModelObservation } from './model-lane.js';
import type { BetaObservation } from './beta-lane.js';
import { sliceEmbeddedChunks } from './slice-bundle.js';
import {
  buildAotCacheRecordFromBytes,
  isAotBuild,
  runAotReader,
  type AotReader,
} from './aot-lane.js';
import {
  extractBundleSymbols,
  textAbsentFor,
  withChildEnvVars,
  withEnvReadVars,
  withVariableSkills,
  type WatchedName,
} from './extract-bundle.js';
import { DEFAULT_OBSERVATIONS, loadWatchList } from './reextract-binaries.js';
import { compareVersionsAsc, runCli } from './lib.js';

/** The platform whose embedded bundle the extractor reads (matches reextract). */
const PLATFORM = 'linux-x64';
const CDN_BASE = 'https://downloads.claude.ai/claude-code-releases';
const DEFAULT_OUT_DIR = 'binary-cache';
const DEFAULT_INDEX_PATH = 'data/index.json';

/**
 * The first release whose cache is built from the compiled binary. Before it,
 * the archive holds the npm bundle, and `reextract-binaries` builds the cache
 * from that. The CDN serves compiled binaries for those releases too, but they
 * are a different artifact: re-scraping one switches its cache to it, adding
 * Bun's own `BUN_*` env vars, dropping npm-only ones and re-dating symbols. A
 * forced dispatch over 2.1.64 to 2.1.112 did exactly that, as a side effect of
 * a description fix.
 */
export const FIRST_COMPILED_CACHE = '2.1.113';
/** A strict `major.minor.patch` — rejects junk version input early. */
const VERSION_RE = /^\d+\.\d+\.\d+$/;
/** Per-request deadline. Bounds a stalled connection (one that accepts but never
 * responds) so the tolerated scrape step fails fast and lets the authoritative
 * changelog update proceed, rather than hanging to the job-level timeout. Ample
 * for the ~250 MB binary on CI bandwidth; the manifest fetch is tiny. */
const REQUEST_TIMEOUT_MS = 120_000;

/** One platform's entry in a release `manifest.json`. */
interface PlatformEntry {
  binary: string;
  checksum: string;
  size: number;
}
interface Manifest {
  version: string;
  platforms: Record<string, PlatformEntry>;
}

interface CliOptions {
  version?: string;
  outDir: string;
  force: boolean;
  /** The observations the text check watches; data/binary-observations.json by default. */
  observationsPath?: string;
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { outDir: DEFAULT_OUT_DIR, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version' || arg === '--out' || arg === '--observations') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} requires a value (e.g. "${arg} <value>").`);
      if (arg === '--version') options.version = value;
      else if (arg === '--out') options.outDir = value;
      else options.observationsPath = value;
      i++;
    } else if (arg === '--force') {
      options.force = true;
    } else {
      throw new Error(
        `Unknown argument "${arg}". Expected --version, --out, --observations, or --force.`
      );
    }
  }
  return options;
}

/** The version to scrape: the CLI value, else `data/index.json`'s `latest`. */
export function resolveVersion(
  explicit: string | undefined,
  indexPath = DEFAULT_INDEX_PATH
): string {
  const version =
    explicit ?? (JSON.parse(readFileSync(indexPath, 'utf-8')) as { latest?: string }).latest;
  if (!version || !VERSION_RE.test(version)) {
    throw new Error(
      `No valid version to scrape (got "${version ?? '<none>'}"). Pass --version X.Y.Z.`
    );
  }
  return version;
}

/** fetch with retries for transient errors (network throws, 5xx); 4xx returned as-is. */
async function fetchRetry(url: string, tries = 3): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'claustodian-scrape-binary' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok || (res.status >= 400 && res.status < 500)) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 500 * (i + 2)));
  }
  throw lastErr;
}

/**
 * The cache-file record for `version`, byte-identical to a full re-extraction.
 *
 * ⚠️ That invariant is why the control and mod lanes run here too: this is the OTHER writer
 * of `binary-cache/<version>.json`, so omitting a key it writes would leave the cache
 * holding two shapes.
 *
 * A control-lane refusal propagates — one version is being scraped, so failing is the
 * point. `reextract-binaries` collects instead, to avoid a half-written cache.
 */
export function buildCacheRecord(
  version: string,
  artifact: Uint8Array,
  watch: readonly WatchedName[] = [],
  read: AotReader = runAotReader
): BinaryCacheRecord {
  // A native (AOT) build holds no JavaScript, so the Python reader reads it.
  if (isAotBuild(artifact)) return buildAotCacheRecordFromBytes(version, artifact, watch, read);
  // Two different inputs on purpose. The regex lanes read the artifact decoded and
  // unsliced, exactly as they always have — changing that would change published
  // data. The AST lane cannot read an executable at all, so it gets the embedded
  // bundle; for an npm-era artifact that is a pass-through. The switch-case scope
  // lane also needs the chunks — from 2.1.242 each subcommand parser is its own
  // chunk — so they are computed once and shared with both.
  const bundle = Buffer.from(artifact.buffer, artifact.byteOffset, artifact.byteLength).toString(
    'utf-8'
  );
  const chunks = sliceEmbeddedChunks(artifact, version);
  const readSymbols = extractBundleSymbols(bundle, chunks);
  const {
    controlMessages,
    modMethods,
    modMentions,
    modEvents,
    modRenderSites,
    modRenderSitesListed,
    modElements,
    childEnvVars,
    envReadVars,
    variableSkills,
    hookEvents,
    models,
    betaHeaders,
  } = extractControlAndModMethods(chunks, version);
  const symbols = withVariableSkills(
    withChildEnvVars(withEnvReadVars(readSymbols, envReadVars), childEnvVars),
    variableSkills
  );
  return {
    version,
    source: 'binary',
    count: symbols.length,
    symbols,
    controlCount: controlMessages.length,
    controlMessages,
    modMethodCount: modMethods.length,
    modMethods,
    modMentions,
    modEventCount: modEvents.length,
    modEvents,
    modRenderSites,
    modRenderSitesListed,
    modElements,
    hookEvents,
    models,
    betaHeaders,
    textAbsent: textAbsentFor(bundle, version, symbols, watch),
  };
}

export interface BinaryCacheRecord {
  version: string;
  source: 'binary';
  count: number;
  symbols: ReturnType<typeof extractBundleSymbols>;
  controlCount: number;
  controlMessages: ControlMessageObservation[];
  modMethodCount: number;
  modMethods: string[];
  /** Method names quoted outside the table; see modEvidenceFrom. */
  modMentions: string[];
  modEventCount: number;
  /** The event-only names of the mods event list; see modEventsFrom. */
  modEvents: string[];
  /** The render sites this release proves; see modRenderSitesFrom. */
  modRenderSites: string[];
  /** Whether the render-site enum was read, so absence from modRenderSites is evidence. */
  modRenderSitesListed: boolean;
  /** The element types this release lists; see modElementsFrom. */
  modElements: string[];
  /** The hook events this release lists; see hookEventsFrom. */
  hookEvents: string[];
  /** The models this release names, with display names; see modelsFrom. */
  models: ModelObservation[];
  /** The beta headers this release registers, with their names; see betasFrom. */
  betaHeaders: BetaObservation[];
  /** Earlier-seen names this release neither extracts nor holds as text; see textAbsent. */
  textAbsent: string[];
}

/** Write `record` to `<outDir>/<version>.json` atomically (tmp + rename). */
function writeCacheFile(outDir: string, record: BinaryCacheRecord): string {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `${record.version}.json`);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, path);
  return path;
}

export async function scrapeBinary(
  options: CliOptions
): Promise<{ path: string; count: number } | 'skip'> {
  const version = resolveVersion(options.version);
  if (compareVersionsAsc(version, FIRST_COMPILED_CACHE) < 0) {
    throw new Error(
      `scrape-binary: ${version} is before ${FIRST_COMPILED_CACHE}, so its cache is extracted ` +
        `from the npm bundle, not the compiled binary. Re-extract it from the archive with ` +
        `reextract-binaries.`
    );
  }
  const outPath = join(options.outDir, `${version}.json`);
  if (existsSync(outPath) && !options.force) {
    console.log(
      `${version}: cache file already present (${outPath}); pass --force to re-scrape. Skipping.`
    );
    return 'skip';
  }

  const manifestRes = await fetchRetry(`${CDN_BASE}/${version}/manifest.json`);
  if (manifestRes.status === 404) {
    throw new Error(
      `${version}: no compiled release on the CDN (manifest 404). Nothing to scrape.`
    );
  }
  if (!manifestRes.ok)
    throw new Error(`${version}: manifest fetch failed (HTTP ${manifestRes.status}).`);
  const manifest = (await manifestRes.json()) as Manifest;

  // Bind the artifact to the version we asked for. A stale or misrouted manifest
  // would checksum-verify its OWN binary correctly, yet we'd file those symbols
  // under `version` — mislabeling evidence and corrupting first_seen/last_seen.
  if (manifest.version !== version) {
    throw new Error(
      `${version}: manifest identifies release "${manifest.version}" — refusing (stale or misrouted manifest).`
    );
  }

  const entry = manifest.platforms?.[PLATFORM];
  if (!entry)
    throw new Error(`${version}: manifest has no "${PLATFORM}" platform to extract from.`);

  const binRes = await fetchRetry(`${CDN_BASE}/${version}/${PLATFORM}/${entry.binary}`);
  if (!binRes.ok)
    throw new Error(`${version}/${PLATFORM}: binary fetch failed (HTTP ${binRes.status}).`);
  const buf = Buffer.from(await binRes.arrayBuffer());

  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== entry.checksum) {
    throw new Error(
      `${version}/${PLATFORM}: checksum mismatch — refusing (got ${got.slice(0, 12)}, ` +
        `manifest ${entry.checksum.slice(0, 12)}). Not a verified official artifact.`
    );
  }

  const record = buildCacheRecord(
    version,
    buf,
    loadWatchList(options.observationsPath ?? DEFAULT_OBSERVATIONS)
  );
  const path = writeCacheFile(options.outDir, record);
  console.log(`${version}: extracted ${record.count} symbol(s) → ${path} (checksum verified).`);
  return { path, count: record.count };
}

/**
 * Exit code for a deterministic refusal, distinct from every other failure.
 *
 * The CI step tolerates a transient CDN failure but must NOT tolerate this: a
 * refusal recurs on every retry and drops the release's whole cache entry, flags and
 * env vars included. ⚠️ The workflow compares against the literal `2`.
 */
export const CONTROL_REFUSAL_EXIT = 2;

/**
 * Prefixes of the refusals that are DETERMINISTIC — a bad bundle, not a bad network.
 *
 * ⚠️ Every refusing module on the extraction path must be listed. An unmatched
 * message falls into the transient bucket, where CI warns and continues with no
 * cache entry. That has happened twice: `slice-bundle` and `settings schema`.
 */
const REFUSAL_PREFIXES = [
  'control lane:',
  'mod lane:',
  'hook lane:',
  'model lane:',
  'beta lane:',
  'slice-bundle:',
  'settings schema:',
  // The AOT reader reads a verified local file, so its failure recurs on retry.
  'aot lane:',
  // A release before FIRST_COMPILED_CACHE: refused on every retry, so an
  // unforced run must not report it as a CDN hiccup either.
  'scrape-binary:',
] as const;

/** True when a failure will recur on retry, so CI must fail rather than tolerate it. */
export function isDeterministicRefusal(message: string): boolean {
  return REFUSAL_PREFIXES.some((prefix) => message.startsWith(prefix));
}

export async function main(argv: string[]): Promise<number> {
  try {
    await scrapeBinary(parseArgs(argv));
  } catch (error) {
    const message = (error as Error).message ?? '';
    if (isDeterministicRefusal(message)) {
      console.error(
        `${message}\n\nThis is deterministic, not a transient CDN failure: retrying will ` +
          `refuse again. No cache entry was written for this version, so its symbols are ` +
          `absent rather than zero. Fix the lane or the bundle before re-running.`
      );
      return CONTROL_REFUSAL_EXIT;
    }
    throw error;
  }
  return 0;
}

runCli(import.meta.url, 'scraping a binary', main);
