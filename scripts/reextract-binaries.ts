// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane — archive re-extraction (step 2 of the binary pipeline). Runs
 * `extract-bundle` over every archived Claude Code binary and writes one
 * per-version cache file `<out>/<version>.json` for `scripts/backfill-binary.ts`
 * to distill into `data/binary-observations.json`.
 *
 * Run this after an `extract-bundle.ts` change to regenerate the cache with the
 * new extractor before backfilling — that is what turns an extractor fix into
 * actual coverage (earlier first_seen, cleared false-removals, new symbols).
 *
 * OFFICIAL SOURCES ONLY. A version is extracted only when its bundle hashes to
 * the release's committed `SHA256SUMS`:
 *   - npm packages (≤2.1.112): `<version>/bundle.tgz` → `package/cli.js` / `cli.mjs`;
 *   - compiled releases (≥2.1.113): `<version>/linux-x64/claude` (embedded bundle).
 * A patched, copied, or otherwise non-release bundle fails the checksum and is
 * refused, so nothing outside the provenance boundary can be cached as
 * `source:"binary"`. A locally-installed binary is likewise never a source.
 *
 * Each run regenerates the WHOLE cache atomically, but only inside a dedicated
 * cache directory (empty, or holding only `<version>.json` + `_`-sidecars): it
 * removes every file the backfill loader reads (all non-`_`-prefixed `*.json`,
 * matching `loadCacheFiles`), then writes fresh — so a stray file or old-extractor
 * output can never mix, and a mistyped `--out` cannot delete unrelated files.
 * The ~139 GB archive is a maintainer-local artifact; see scratch/backfill-notes.md.
 */
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sliceEmbeddedChunks } from './slice-bundle.js';
import { buildAotCacheRecord, isAotBuild, runAotReader, type AotReader } from './aot-lane.js';
import {
  extractBundleSymbols,
  textAbsentFor,
  withChildEnvVars,
  withEnvReadVars,
  withVariableSkills,
  type WatchedName,
} from './extract-bundle.js';
import { compareVersionsAsc, runCli } from './lib.js';
import type { ControlMessageObservation } from './control-lane.js';
import { extractControlAndModMethods } from './mod-lane.js';
import type { ModelObservation } from './model-lane.js';
import type { BetaObservation } from './beta-lane.js';
import type { VariableSkill } from './skill-lane.js';

const DEFAULT_ARCHIVE_DIR = 'scratch/binaries';
const DEFAULT_OUT_DIR = 'binary-cache';
/** The committed observations: the names whose absence each release's text is checked for. */
export const DEFAULT_OBSERVATIONS = 'data/binary-observations.json';
/** cli.js can be large; allow up to 1 GiB when streaming it out of the tarball. */
const TAR_MAX_BUFFER = 1 << 30;
/** A strict `major.minor.patch` — rejects junk version input early. */
const VERSION_RE = /^\d+\.\d+\.\d+$/;

/** Resolving one archived version's source: extractable, absent, or not official. */
/**
 * A dirty flag on the cache directory: present means "this cache is NOT known to be
 * complete", absent means a run finished and wrote every version it considered.
 *
 * ⚠️ Raised BEFORE `clearCache`, lowered only on a clean finish. Written at the end
 * instead, it would miss anything that kills the process mid-run — the cache is
 * already incomplete by then.
 *
 * `_`-prefixed so `clearCache` preserves it and `loadCacheFiles` skips it.
 */
export const CACHE_INCOMPLETE_MARKER = '_cache-incomplete.json';

/** Writes the marker. One writer, so every state records the same shape. */
function writeMarker(outDir: string, payload: Record<string, unknown> & { status: string }): void {
  writeFileSync(join(outDir, CACHE_INCOMPLETE_MARKER), JSON.stringify(payload, null, 2));
}

export type BundleResult =
  | {
      kind: 'ok';
      /** What the regex lanes read: the artifact decoded, unchanged and unsliced. */
      src: string;
      /**
       * The undecoded artifact, present ONLY for the compiled era. A parser cannot
       * read `src` there — it is a whole executable — so the AST lane slices this
       * instead. Absent for npm tarballs, where `src` is already `package/cli.js`.
       */
      bytes?: Buffer;
    }
  | { kind: 'missing' }
  | { kind: 'unverified'; file: string };

/** The official SHA-256 for `relPath` from a version dir's `SHA256SUMS`, if any. */
function officialSha(versionDir: string, relPath: string): string | undefined {
  const sums = join(versionDir, 'SHA256SUMS');
  if (!existsSync(sums)) return undefined;
  for (const line of readFileSync(sums, 'utf-8').split('\n')) {
    const m = line.match(/^([0-9a-f]{64})\s+(.+)$/);
    if (m && m[2]?.trim() === relPath) return m[1];
  }
  return undefined;
}

/** True when `file`'s SHA-256 matches the release's committed checksum. */
function isOfficial(file: string, versionDir: string, relPath: string): boolean {
  const want = officialSha(versionDir, relPath);
  if (!want) return false; // no committed checksum → not a verifiable official artifact
  return createHash('sha256').update(readFileSync(file)).digest('hex') === want;
}

/**
 * Resolves one archived version's bundle source, ONLY from a checksum-verified
 * official artifact. Returns `unverified` (with the offending file) when a bundle
 * exists but does not match `SHA256SUMS`, and `missing` when no bundle is present.
 */
export function readBundleSource(archiveDir: string, version: string): BundleResult {
  if (!VERSION_RE.test(version)) return { kind: 'missing' }; // reject junk version input
  const dir = join(archiveDir, version);

  const tarball = join(dir, 'bundle.tgz');
  if (existsSync(tarball)) {
    if (!isOfficial(tarball, dir, 'bundle.tgz')) return { kind: 'unverified', file: tarball };
    for (const entry of ['package/cli.js', 'package/cli.mjs']) {
      try {
        // execFileSync (no shell) — archiveDir may contain spaces or metacharacters
        // utf-8: the bundle text is UTF-8; latin1 mangled non-ASCII in extracted
        // descriptions (e.g. "·"→"Â·", "–"→"â") — see the description timeline.
        const src = execFileSync('tar', ['xzOf', tarball, entry], {
          maxBuffer: TAR_MAX_BUFFER,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        return { kind: 'ok', src };
      } catch {
        // entry not in this tarball — try the next candidate
      }
    }
    return { kind: 'missing' }; // official tarball but no cli entry
  }

  const compiled = join(dir, 'linux-x64', 'claude');
  if (existsSync(compiled)) {
    if (!isOfficial(compiled, dir, 'linux-x64/claude'))
      return { kind: 'unverified', file: compiled };
    // Read once as bytes and decode from that, rather than reading twice: `src`
    // must stay byte-for-byte what the regex lanes have always seen.
    const bytes = readFileSync(compiled);
    return { kind: 'ok', src: bytes.toString('utf-8'), bytes };
  }

  return { kind: 'missing' };
}

interface CliOptions {
  archiveDir: string;
  outDir: string;
  /** Versions extracted at once, each in its own process. 1 runs in this process. */
  jobs: number;
  /** The observations whose names each release's text is checked for (textAbsent). */
  observationsPath: string;
}

/**
 * The default number of jobs: one per core, leaving one for the system, at most 8.
 * Each job holds one bundle and its parse, about 3 GB at the tip, so the cap keeps
 * a full run inside an ordinary maintainer machine's memory.
 */
export const DEFAULT_JOBS = Math.max(1, Math.min(8, availableParallelism() - 1));

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    archiveDir: DEFAULT_ARCHIVE_DIR,
    outDir: DEFAULT_OUT_DIR,
    jobs: DEFAULT_JOBS,
    observationsPath: DEFAULT_OBSERVATIONS,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--archive' || arg === '--out' || arg === '--jobs' || arg === '--observations') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} requires a value (e.g. "${arg} <value>").`);
      if (arg === '--archive') options.archiveDir = value;
      else if (arg === '--out') options.outDir = value;
      else if (arg === '--observations') options.observationsPath = value;
      else {
        if (!/^[1-9]\d*$/.test(value))
          throw new Error(`--jobs must be a positive integer, got "${value}".`);
        options.jobs = Number(value);
      }
      i++;
    } else {
      throw new Error(
        `Unknown argument "${arg}". Expected --archive, --out, --jobs or --observations.`
      );
    }
  }
  return options;
}

/** Archived version dirs, oldest-first. */
export function selectVersions(archiveDir: string): string[] {
  return readdirSync(archiveDir)
    .filter((name) => VERSION_RE.test(name))
    .sort(compareVersionsAsc);
}

/**
 * True when `outDir` is a dedicated binary cache safe to clear: empty, or holding
 * only `<version>.json` cache files and `_`-prefixed sidecars. Any other content
 * (e.g. a mistyped `--out data`) makes this false so `clearCache` refuses.
 */
export function isDedicatedCache(outDir: string): boolean {
  for (const name of readdirSync(outDir)) {
    if (name.startsWith('_')) continue;
    if (name.endsWith('.json') && VERSION_RE.test(name.slice(0, -'.json'.length))) continue;
    return false;
  }
  return true;
}

/** Removes every file the backfill loader reads (all non-`_`-prefixed `*.json`). */
function clearCache(outDir: string): void {
  for (const name of readdirSync(outDir)) {
    if (name.endsWith('.json') && !name.startsWith('_')) rmSync(join(outDir, name));
  }
}

/** What happened to one archived version. */
export type VersionOutcome =
  | { kind: 'written' }
  | { kind: 'missing' }
  | { kind: 'unverified' }
  | { kind: 'failed'; reason: string };

/**
 * Extracts one archived version into `<outDir>/<version>.json`. A control- or
 * mod-lane refusal is an outcome, not a throw, so one bad bundle never stops the
 * run; anything else that throws ends it, and the cache stays marked incomplete.
 */
export function extractVersion(
  archiveDir: string,
  outDir: string,
  version: string,
  watch: readonly WatchedName[] = [],
  read: AotReader = runAotReader
): VersionOutcome {
  const result = readBundleSource(archiveDir, version);
  if (result.kind === 'missing' || result.kind === 'unverified') return { kind: result.kind };
  // A native (AOT) build holds no JavaScript, so the Python reader reads the archived file.
  if (result.bytes && isAotBuild(result.bytes)) {
    let record;
    try {
      record = buildAotCacheRecord(
        version,
        join(archiveDir, version, 'linux-x64', 'claude'),
        watch,
        read
      );
    } catch (error) {
      return { kind: 'failed', reason: (error as Error).message };
    }
    writeFileSync(join(outDir, `${version}.json`), JSON.stringify(record));
    return { kind: 'written' };
  }
  // The compiled era hands us an executable, which no parser can read. Slice the
  // embedded bundle into its chunks for the AST lane AND the switch-case scope
  // lane, both of which need the code-split's per-parser chunks from 2.1.242 on;
  // the npm era is already source (one chunk), and the flat `src` is what the
  // other regex lanes keep seeing either way. A slice refusal is fatal to the
  // control lane exactly as before, so it is a `failed` outcome.
  let chunks: readonly string[];
  try {
    chunks = result.bytes ? sliceEmbeddedChunks(result.bytes, version) : [result.src];
  } catch (error) {
    return { kind: 'failed', reason: (error as Error).message };
  }
  const readSymbols = extractBundleSymbols(result.src, chunks);
  // Deliberately uninitialised: the catch returns, so an initial value would
  // never be read, and a default of `[]` here is exactly the silent-zero this lane
  // exists to refuse.
  let controlMessages: ControlMessageObservation[];
  let modMethods: string[];
  let modMentions: string[];
  let modEvents: string[];
  let modRenderSites: string[];
  let modRenderSitesListed: boolean;
  let modElements: string[];
  let childEnvVars: string[];
  let envReadVars: string[];
  let variableSkills: VariableSkill[];
  let hookEvents: string[];
  let models: ModelObservation[];
  let betaHeaders: BetaObservation[];
  try {
    ({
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
    } = extractControlAndModMethods(chunks, version));
  } catch (error) {
    return { kind: 'failed', reason: (error as Error).message };
  }
  const symbols = withVariableSkills(
    withChildEnvVars(withEnvReadVars(readSymbols, envReadVars), childEnvVars),
    variableSkills
  );
  writeFileSync(
    join(outDir, `${version}.json`),
    JSON.stringify({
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
      textAbsent: textAbsentFor(result.src, version, symbols, watch),
    })
  );
  return { kind: 'written' };
}

const watchLists = new Map<string, readonly WatchedName[]>();

/**
 * The watched names in the observations at `path`, read once per process. A missing
 * file throws: an empty watch list would write `textAbsent: []` everywhere, and the
 * next backfill would drop every text-proven removal while the run looked fine.
 */
export function loadWatchList(path: string): readonly WatchedName[] {
  let list = watchLists.get(path);
  if (!list) {
    if (!existsSync(path)) {
      throw new Error(
        `No observations at ${path}: the text check needs them to know which names to look ` +
          `for. Run from the repo root, or pass --observations <path>.`
      );
    }
    list = (JSON.parse(readFileSync(path, 'utf-8')) as { symbols: WatchedName[] }).symbols.map(
      ({ type, symbol, first_seen }) => ({ type, symbol, first_seen })
    );
    watchLists.set(path, list);
  }
  return list;
}

/** One version for a job to extract, and what the job reports back. */
export interface WorkerTask {
  archiveDir: string;
  outDir: string;
  version: string;
  observationsPath: string;
  index: number;
}
export type WorkerReply =
  { index: number; outcome: VersionOutcome } | { index: number; error: string };

/** A job's whole work for one task (see scripts/reextract-worker.ts). */
export function runTask(task: WorkerTask): WorkerReply {
  try {
    return {
      index: task.index,
      outcome: extractVersion(
        task.archiveDir,
        task.outDir,
        task.version,
        loadWatchList(task.observationsPath)
      ),
    };
  } catch (error) {
    return { index: task.index, error: (error as Error).message };
  }
}

/**
 * Runs extractVersion for every version in a pool of `jobs` child processes, each
 * taking the next version when it finishes one. Resolves with the outcomes in
 * `versions` order. Rejects when a child dies or reports an unexpected error,
 * like the in-process loop when extractVersion throws.
 */
export function extractInWorkers(
  archiveDir: string,
  outDir: string,
  versions: readonly string[],
  jobs: number,
  observationsPath = DEFAULT_OBSERVATIONS
): Promise<VersionOutcome[]> {
  const worker = fileURLToPath(new URL('./reextract-worker.ts', import.meta.url));
  const outcomes: VersionOutcome[] = new Array(versions.length);
  let next = 0;
  let done = 0;
  return new Promise((resolve, reject) => {
    const children = Array.from({ length: Math.min(jobs, versions.length) }, () =>
      fork(worker, [], { execArgv: ['--import', 'tsx'], stdio: 'inherit' })
    );
    // A promise settles once, and killing a finished child does nothing, so a
    // second failure needs no guard.
    const fail = (error: Error) => {
      for (const child of children) child.kill();
      reject(error);
    };
    const feed = (child: (typeof children)[number]) => {
      if (next >= versions.length) {
        child.disconnect();
        return;
      }
      const index = next++;
      child.send({
        archiveDir,
        outDir,
        version: versions[index] as string,
        observationsPath,
        index,
      } satisfies WorkerTask);
    };
    for (const child of children) {
      child.on('message', (message: WorkerReply) => {
        if ('error' in message) {
          fail(new Error(`re-extracting ${versions[message.index]}: ${message.error}`));
          return;
        }
        outcomes[message.index] = message.outcome;
        if (++done === versions.length) resolve(outcomes);
        feed(child);
      });
      child.on('exit', (code) => {
        if (done < versions.length && code !== 0)
          fail(new Error(`a re-extract job exited with code ${code}`));
      });
      child.on('error', fail);
      feed(child);
    }
  });
}

export async function main(argv: string[]): Promise<number> {
  const options = parseArgs(argv);
  mkdirSync(options.outDir, { recursive: true });
  const versions = selectVersions(options.archiveDir);
  if (versions.length === 0) {
    throw new Error(
      `No archived versions in ${options.archiveDir}. ` +
        `The binary archive is a maintainer-local artifact (see scratch/backfill-notes.md).`
    );
  }
  if (!isDedicatedCache(options.outDir)) {
    throw new Error(
      `Refusing to regenerate the cache in ${options.outDir}: it holds non-cache files. ` +
        `Point --out at an empty directory or a prior reextract-binaries cache.`
    );
  }
  writeMarker(options.outDir, {
    status: 'in-progress',
    note:
      'reextract-binaries cleared this cache and has not finished repopulating it. ' +
      'Do not backfill from it. Removed automatically by a run that writes every ' +
      'version it selects and has no outstanding losses.',
    versionsConsidered: versions.length,
  });

  clearCache(options.outDir);

  const outcomes =
    options.jobs > 1 && versions.length > 1
      ? await extractInWorkers(
          options.archiveDir,
          options.outDir,
          versions,
          options.jobs,
          options.observationsPath
        )
      : versions.map((version) =>
          extractVersion(
            options.archiveDir,
            options.outDir,
            version,
            loadWatchList(options.observationsPath)
          )
        );
  // Collected rather than thrown: one bad bundle must not abort a 470-version loop,
  // and the run reports every failure at the end instead of only the first. The
  // outcomes are in version order, whichever job finished first.
  let extracted = 0;
  const missing: string[] = [];
  const unverified: string[] = [];
  const controlFailures: Array<{ version: string; reason: string }> = [];
  outcomes.forEach((outcome, i) => {
    const version = versions[i] as string;
    if (outcome.kind === 'written') extracted++;
    else if (outcome.kind === 'missing') missing.push(version);
    else if (outcome.kind === 'unverified') unverified.push(version);
    else controlFailures.push({ version, reason: outcome.reason });
  });

  const notes: string[] = [];
  if (missing.length)
    notes.push(`${missing.length} without a readable binary: ${missing.join(', ')}`);
  if (unverified.length) {
    notes.push(
      `${unverified.length} refused (checksum mismatch or missing SHA256SUMS): ${unverified.join(', ')}`
    );
  }
  console.log(
    `Re-extracted ${extracted}/${versions.length} version(s) into ${options.outDir}` +
      (notes.length ? `; ${notes.join('; ')}` : '.')
  );

  // A non-zero exit, and every failure named. A control-lane refusal means that
  // version's control symbols are ABSENT from the cache, and absence downstream
  // reads as a removal — so this cannot be a warning the caller might miss.
  if (controlFailures.length > 0) {
    // Replaces the in-progress note with why the flag is staying. `return 1` alone
    // is not enough: the next runbook step is a separate command, and a partly-written
    // cache looks plausible to `loadCacheFiles`, which only refuses an empty one.
    writeMarker(options.outDir, {
      status: 'refused',
      note:
        'These versions have no cache entry. Backfilling would report their symbols ' +
        'as removed. Fix the refusals and re-run reextract-binaries.',
      versionsConsidered: versions.length,
      refused: controlFailures.length,
      failures: controlFailures,
    });
    console.error(
      `\nan AST lane (control or mod) refused ${controlFailures.length} version(s); their entries were ` +
        `NOT written, so the cache is incomplete and must not be backfilled from:\n` +
        controlFailures.map((f) => `  ${f.version}: ${f.reason}`).join('\n')
    );
    return 1;
  }

  // Lowered only when nothing was skipped — `missing` (no readable bundle) or
  // `unverified` (checksum mismatch, refused). Either way the cache entry was
  // cleared and never rewritten; the
  // flag stops a backfill distilling that absence as a removal. Exit code unchanged.
  //
  // ⚠️ NOT covered: a version in the cache but absent from the archive is never
  // selected, so this cannot see it. `scripts/check-version-sets.sh` catches that
  // before step 1 and the runbook requires it.
  const skipped = missing.length + unverified.length;
  if (skipped > 0) {
    writeMarker(options.outDir, {
      status: 'skipped',
      note:
        'These versions were selected from the archive but not written — `missing` has ' +
        'no readable bundle, `unverified` failed its checksum. Their prior cache ' +
        'entries were cleared and not rewritten. Restore each artifact, with its ' +
        'SHA256SUMS entry, under ' +
        'scratch/binaries/<version>/ and re-run. `scrape-binary --force` does not help: ' +
        'it writes binary-cache/, which step 1 clears before re-reading the archive.',
      versionsConsidered: versions.length,
      missing,
      unverified,
    });
    console.error(
      `\n${skipped} version(s) are missing from the cache; ` +
        `${CACHE_INCOMPLETE_MARKER} is left in place and backfill will refuse until a run ` +
        `writes every version.`
    );
    return 0;
  }

  // Only here: every version considered was written, so the cache is complete.
  rmSync(join(options.outDir, CACHE_INCOMPLETE_MARKER), { force: true });
  return 0;
}

runCli(import.meta.url, 're-extracting binaries', main);
