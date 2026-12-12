// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Binary lane for the native (AOT) builds, 2.1.339 and later.
 *
 * These builds hold no JavaScript source, so the regex and AST lanes cannot read
 * them. The Python reader in `aot/` reads every family and writes its facts as
 * JSON. This module runs it and builds the same cache record that
 * `buildCacheRecord` builds for a JavaScript build: the same evidence tags, the
 * same fields, and the same order between the env rules.
 *
 * Policy stays here, as in the JavaScript lane: categories, the denylist, and the
 * accessor-map evidence gate.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BetaObservation } from './beta-lane.js';
import { isAccessorEvidenceEnv } from './binary-lane.js';
import type { ControlMessageObservation } from './control-lane.js';
import type { BundleSymbol, WatchedName } from './extract-bundle.js';
import { compareVersionsAsc } from './lib.js';
import type { ModelObservation } from './model-lane.js';
import { categorize, SYMBOL_DENYLIST } from './scrape-changelog.js';
import type { BinaryCacheRecord } from './scrape-binary.js';

/** The header that opens a page of an AOT build's string tables. */
const AOT_MAGIC = Buffer.from('BUNAOT01', 'latin1');
const PAGE = 0x1000;

/** True when `bytes` holds the AOT header at the start of a page, as the reader requires. */
export function isAotBuild(bytes: Uint8Array): boolean {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = buf.indexOf(AOT_MAGIC); at !== -1; at = buf.indexOf(AOT_MAGIC, at + 1)) {
    if (at % PAGE === 0) return true;
  }
  return false;
}

/** The facts that `python -m claustodian_aot.facts` writes. */
export interface AotFacts {
  flags: BundleSymbol[];
  argv: BundleSymbol[];
  commands: Omit<BundleSymbol, 'category'>[];
  settings: BundleSymbol[];
  hookEvents: string[];
  models: ModelObservation[];
  betaHeaders: BetaObservation[];
  modMethods: string[];
  modMentions: string[];
  modEvents: string[];
  modRenderSites: string[];
  modElements: string[];
  controlMessages: ControlMessageObservation[];
  envRegistry: Record<string, string>;
  processEnv: string[];
  processEnvIndirect: string[];
  accessorMap: string[];
  childEnv: string[];
  textAbsent: string[];
}

/** Runs the reader on the build at a path, with the text-check candidates. */
export type AotReader = (binaryPath: string, candidates: [string, string][]) => AotFacts;

/** The Python that runs the reader: CLAUSTODIAN_AOT_PYTHON, or the venv in `aot/`. */
function aotPython(): string {
  return process.env.CLAUSTODIAN_AOT_PYTHON ?? resolve('aot', '.venv', 'bin', 'python');
}

/** How long one build may take. A read takes about ten minutes. */
export const AOT_READER_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * A reader that runs `python -m claustodian_aot.facts` from `aot/`, stopped after
 * `timeoutMs`. The reader throws on any layout it does not know, and that failure
 * recurs on every retry, so it is reported as an `aot lane:` refusal. So is a read
 * that runs over: the same build takes the same work again.
 */
export function makeAotReader(timeoutMs: number): AotReader {
  return (binaryPath, candidates) => {
    const dir = mkdtempSync(join(tmpdir(), 'claustodian-aot-'));
    try {
      const out = join(dir, 'facts.json');
      const cand = join(dir, 'candidates.json');
      writeFileSync(cand, JSON.stringify(candidates));
      try {
        execFileSync(aotPython(), ['-m', 'claustodian_aot.facts', resolve(binaryPath), out, cand], {
          cwd: resolve('aot'),
          stdio: ['ignore', 'ignore', 'pipe'],
          maxBuffer: 64 * 1024 * 1024,
          timeout: timeoutMs,
        });
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ETIMEDOUT') {
          throw new Error(
            `aot lane: the reader ran over ${timeoutMs / 1000} seconds on ${binaryPath}`,
            { cause: error }
          );
        }
        const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
        const last = stderr.split('\n').at(-1) ?? '';
        throw new Error(
          `aot lane: the reader failed on ${binaryPath}: ${last || (error as Error).message}`,
          { cause: error }
        );
      }
      return JSON.parse(readFileSync(out, 'utf-8')) as AotFacts;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** The reader that the cache writers use. */
export const runAotReader: AotReader = makeAotReader(AOT_READER_TIMEOUT_MS);

/**
 * The symbols of an AOT build, in the order and with the precedence of
 * `extractBundleSymbols` plus `withEnvReadVars` and `withChildEnvVars`:
 *
 * 1. A direct process.env read (process-env).
 * 2. The env registry (env-registry, with its declared type).
 * 3. Accessor-map getters that pass isAccessorEvidenceEnv (accessor-map).
 * 4. A read through a parameter or a name reader (process-env).
 * 5. Child-env names (child-env).
 *
 * Then the flags (a registration outranks an argv compare), the commands, and the
 * settings keys.
 */
export function aotSymbols(facts: AotFacts): BundleSymbol[] {
  const symbols: BundleSymbol[] = [];
  const env = new Set<string>();
  const addEnv = (symbol: string, evidence: BundleSymbol['evidence'], extra = {}) => {
    if (env.has(symbol) || SYMBOL_DENYLIST.has(symbol)) return;
    env.add(symbol);
    symbols.push({
      symbol,
      type: 'env_var',
      category: categorize(symbol, 'env_var'),
      evidence,
      ...extra,
    });
  };
  const indirect = new Set(facts.processEnvIndirect);
  for (const name of facts.processEnv) if (!indirect.has(name)) addEnv(name, 'process-env');
  for (const [name, declaredType] of Object.entries(facts.envRegistry)) {
    addEnv(name, 'env-registry', { declaredType });
  }
  for (const name of facts.accessorMap) {
    if (isAccessorEvidenceEnv(name, categorize(name, 'env_var'))) addEnv(name, 'accessor-map');
  }
  for (const name of facts.processEnvIndirect) addEnv(name, 'process-env');
  for (const name of facts.childEnv) addEnv(name, 'child-env');

  const flags = new Set<string>();
  for (const record of [...facts.flags, ...facts.argv]) {
    if (flags.has(record.symbol)) continue;
    flags.add(record.symbol);
    symbols.push({ ...record, category: categorize(record.symbol, 'cli_flag') });
  }
  for (const record of facts.commands) {
    symbols.push({ ...record, category: categorize(record.symbol, 'command') } as BundleSymbol);
  }
  symbols.push(...facts.settings);
  return symbols;
}

/**
 * The cache record of the AOT build at `binaryPath`. The text check reads every
 * watched name first seen before `version`, and the record keeps those that this
 * release does not extract, as `textAbsentFor` does.
 */
export function buildAotCacheRecord(
  version: string,
  binaryPath: string,
  watch: readonly WatchedName[] = [],
  read: AotReader = runAotReader
): BinaryCacheRecord {
  const earlier = watch.filter((w) => compareVersionsAsc(w.first_seen, version) < 0);
  const facts = read(
    binaryPath,
    earlier.map((w) => [w.type, w.symbol])
  );
  const symbols = aotSymbols(facts);
  const found = new Set(symbols.map((s) => `${s.type}:${s.symbol}`));
  return {
    version,
    source: 'binary',
    count: symbols.length,
    symbols,
    controlCount: facts.controlMessages.length,
    controlMessages: facts.controlMessages,
    modMethodCount: facts.modMethods.length,
    modMethods: facts.modMethods,
    modMentions: facts.modMentions,
    modEventCount: facts.modEvents.length,
    modEvents: facts.modEvents,
    modRenderSites: facts.modRenderSites,
    // The reader reads the render-site registry as a whole list, or throws.
    modRenderSitesListed: true,
    modElements: facts.modElements,
    hookEvents: facts.hookEvents,
    models: facts.models,
    betaHeaders: facts.betaHeaders,
    textAbsent: facts.textAbsent.filter((key) => !found.has(key)),
  };
}

/** `buildAotCacheRecord` for a build held in memory: the reader needs a file. */
export function buildAotCacheRecordFromBytes(
  version: string,
  bytes: Uint8Array,
  watch: readonly WatchedName[] = [],
  read: AotReader = runAotReader
): BinaryCacheRecord {
  const dir = mkdtempSync(join(tmpdir(), 'claustodian-aot-build-'));
  try {
    const path = join(dir, 'claude');
    writeFileSync(path, bytes);
    return buildAotCacheRecord(version, path, watch, read);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
