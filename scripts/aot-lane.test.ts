// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  aotSymbols,
  buildAotCacheRecord,
  buildAotCacheRecordFromBytes,
  isAotBuild,
  makeAotReader,
  runAotReader,
  type AotFacts,
} from './aot-lane.js';
import { extractVersion } from './reextract-binaries.js';
import { buildCacheRecord, isDeterministicRefusal } from './scrape-binary.js';

/** A build whose second page opens with the AOT header. */
function aotBytes(): Uint8Array {
  const bytes = new Uint8Array(0x2000);
  bytes.set(new TextEncoder().encode('BUNAOT01'), 0x1000);
  return bytes;
}

function facts(over: Partial<AotFacts> = {}): AotFacts {
  return {
    flags: [],
    argv: [],
    commands: [],
    settings: [],
    hookEvents: ['SessionStart'],
    models: [{ id: 'claude-x', name: 'X' }] as AotFacts['models'],
    betaHeaders: [],
    modMethods: ['$.ui.toast'],
    modMentions: [],
    modEvents: ['tool.call'],
    modRenderSites: ['Welcome'],
    modElements: ['Box'],
    controlMessages: [],
    envRegistry: {},
    processEnv: [],
    processEnvIndirect: [],
    accessorMap: [],
    childEnv: [],
    textAbsent: [],
    ...over,
  };
}

describe('isAotBuild', () => {
  it('finds the header only at the start of a page', () => {
    expect(isAotBuild(aotBytes())).toBe(true);
    const shifted = new Uint8Array(0x2000);
    shifted.set(new TextEncoder().encode('BUNAOT01'), 0x10);
    shifted.set(new TextEncoder().encode('BUNAOT01'), 0x1001);
    expect(isAotBuild(shifted)).toBe(false);
    expect(isAotBuild(new TextEncoder().encode('var a=1;'))).toBe(false);
  });
});

describe('aotSymbols', () => {
  it('ranks the env rules as the JavaScript lane does', () => {
    const symbols = aotSymbols(
      facts({
        processEnv: ['CLAUDE_DIRECT', 'CLAUDE_INDIRECT', 'CLAUDE_PARAM_ONLY', 'EACCES'],
        processEnvIndirect: ['CLAUDE_INDIRECT', 'CLAUDE_PARAM_ONLY'],
        envRegistry: { CLAUDE_DIRECT: 'str', CLAUDE_INDIRECT: 'int', CLAUDE_REGISTERED: 'bool' },
        accessorMap: ['CLAUDE_REGISTERED', 'CLAUDE_ACCESSOR', 'NOT_FIRST_PARTY'],
        childEnv: ['CLAUDE_PARAM_ONLY', 'GIT_CHILD', 'CLAUDE_DIRECT'],
      })
    );
    const env = Object.fromEntries(
      symbols.map((s) => [s.symbol, [s.evidence, s.declaredType ?? null]])
    );
    expect(env).toEqual({
      CLAUDE_DIRECT: ['process-env', null],
      CLAUDE_INDIRECT: ['env-registry', 'int'],
      CLAUDE_REGISTERED: ['env-registry', 'bool'],
      CLAUDE_ACCESSOR: ['accessor-map', null],
      CLAUDE_PARAM_ONLY: ['process-env', null],
      GIT_CHILD: ['child-env', null],
    });
    expect(symbols.every((s) => s.category.length > 0)).toBe(true);
  });

  it('keeps a registered flag over an argv compare and categorizes every record', () => {
    const symbols = aotSymbols(
      facts({
        flags: [{ symbol: '--print', type: 'cli_flag', category: 'x', evidence: 'registration' }],
        argv: [
          { symbol: '--print', type: 'cli_flag', category: 'x', evidence: 'argv' },
          { symbol: '--verify', type: 'cli_flag', category: 'x', evidence: 'argv-switch' },
        ],
        commands: [{ symbol: '/compact', type: 'command', evidence: 'command-registry' }],
        settings: [
          {
            symbol: 'model',
            type: 'config_key',
            category: 'settings',
            evidence: 'settings-schema',
          },
        ],
      })
    );
    expect(symbols.map((s) => [s.symbol, s.evidence, s.category])).toEqual([
      ['--print', 'registration', 'cli'],
      ['--verify', 'argv-switch', 'cli'],
      ['/compact', 'command-registry', 'command'],
      ['model', 'settings-schema', 'settings'],
    ]);
  });
});

describe('buildAotCacheRecord', () => {
  it('asks for earlier names and keeps the ones this release does not extract', () => {
    const read = vi.fn(() =>
      facts({
        processEnv: ['CLAUDE_KEPT'],
        textAbsent: ['env_var:CLAUDE_GONE', 'env_var:CLAUDE_KEPT'],
      })
    );
    const watch = [
      { type: 'env_var', symbol: 'CLAUDE_KEPT', first_seen: '2.1.300' },
      { type: 'env_var', symbol: 'CLAUDE_GONE', first_seen: '2.1.300' },
      { type: 'env_var', symbol: 'CLAUDE_LATER', first_seen: '2.1.339' },
    ];
    const record = buildAotCacheRecord('2.1.339', 'claude', watch, read);
    expect(read).toHaveBeenCalledWith('claude', [
      ['env_var', 'CLAUDE_KEPT'],
      ['env_var', 'CLAUDE_GONE'],
    ]);
    expect(record.textAbsent).toEqual(['env_var:CLAUDE_GONE']);
    expect(Object.keys(record)).toEqual([
      'version',
      'source',
      'count',
      'symbols',
      'controlCount',
      'controlMessages',
      'modMethodCount',
      'modMethods',
      'modMentions',
      'modEventCount',
      'modEvents',
      'modRenderSites',
      'modRenderSitesListed',
      'modElements',
      'hookEvents',
      'models',
      'betaHeaders',
      'textAbsent',
    ]);
    expect(record).toMatchObject({
      version: '2.1.339',
      count: 1,
      modMethodCount: 1,
      modEventCount: 1,
      controlCount: 0,
      modRenderSitesListed: true,
    });
  });

  it('gives the reader a file that holds the build, and removes it after', () => {
    let seen = '';
    const record = buildAotCacheRecordFromBytes('2.1.339', aotBytes(), [], (path) => {
      seen = path;
      expect(isAotBuild(readFileSync(path))).toBe(true);
      return facts();
    });
    expect(record.version).toBe('2.1.339');
    expect(existsSync(seen)).toBe(false);
  });
});

describe('runAotReader', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in for Python: a shell script that gets the same arguments. */
  function fakePython(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'claustodian-fake-python-'));
    dirs.push(dir);
    const path = join(dir, 'python');
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    vi.stubEnv('CLAUSTODIAN_AOT_PYTHON', path);
    return dir;
  }

  it('passes the module, the build, the output and the candidates', () => {
    const dir = fakePython(
      `[ "$1 $2" = "-m claustodian_aot.facts" ] || exit 9\ncp "$5" "${'$'}{4}.cand"\nprintf '{"processEnv":["A"]}' > "$4"`
    );
    const got = runAotReader(join(dir, 'claude'), [['env_var', 'A']]);
    expect(got).toEqual({ processEnv: ['A'] });
  });

  it('reports a reader failure as a deterministic refusal', () => {
    fakePython('echo "Traceback" >&2\necho "AotFormatError: no BUNAOT01 header" >&2\nexit 1');
    let message = '';
    try {
      runAotReader('claude', []);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      'aot lane: the reader failed on claude: AotFormatError: no BUNAOT01 header'
    );
    expect(isDeterministicRefusal(message)).toBe(true);
  });

  it('runs the venv in aot/ when no Python is named', () => {
    vi.stubEnv('CLAUSTODIAN_AOT_PYTHON', undefined);
    expect(() => runAotReader(join(tmpdir(), 'no-such-build'), [])).toThrow(/^aot lane: /);
  });

  it('stops a read that runs over its time', () => {
    fakePython('sleep 5');
    expect(() => makeAotReader(200)('claude', [])).toThrow(
      'aot lane: the reader ran over 0.2 seconds on claude'
    );
  });

  it('falls back to the error message when the reader prints nothing', () => {
    fakePython('exit 3');
    expect(() => runAotReader('claude', [])).toThrow(/^aot lane: the reader failed on claude: /);
  });
});

describe('both cache writers', () => {
  it('send an AOT build to the reader and write the same record', async () => {
    const root = mkdtempSync(join(tmpdir(), 'claustodian-aot-writers-'));
    try {
      const bytes = aotBytes();
      const archive = join(root, 'archive');
      await mkdir(join(archive, '2.1.339', 'linux-x64'), { recursive: true });
      writeFileSync(join(archive, '2.1.339', 'linux-x64', 'claude'), bytes);
      writeFileSync(
        join(archive, '2.1.339', 'SHA256SUMS'),
        `${createHash('sha256').update(bytes).digest('hex')}  linux-x64/claude\n`
      );
      const read = () => facts({ processEnv: ['CLAUDE_KEPT'] });
      const out = join(root, 'out');
      await mkdir(out);
      expect(extractVersion(archive, out, '2.1.339', [], read)).toEqual({ kind: 'written' });
      const fromReextract = readFileSync(join(out, '2.1.339.json'), 'utf-8');
      const fromScrape = JSON.stringify(buildCacheRecord('2.1.339', bytes, [], read));
      expect(fromReextract).toBe(fromScrape);
      const refuse = () => {
        throw new Error('aot lane: bad build');
      };
      expect(extractVersion(archive, out, '2.1.339', [], refuse)).toEqual({
        kind: 'failed',
        reason: 'aot lane: bad build',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
