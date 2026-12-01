// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared helpers for `scripts/*.ts`: the upstream changelog URL, the
 * changelog loader (local file or remote fetch), and the "run only when
 * invoked directly" guard used by each script's CLI entry point.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

/** The symbol kinds the lanes extract. Lives here — a dependency-free leaf — so
 * lane modules share it without importing one another. The changelog lane
 * produces flags, commands, env vars and mod methods — its SYMBOL_PATTERNS classify
 * backticked tokens as those four and nothing else. The docs lane adds `config_key`
 * from the settings tables, the `mod_*` types from the mods reference and the type declarations it names (the changelog
 * lane produces only `mod_method` of those) and `hook_event` from the hooks reference,
 * and the binary lane alone produces `model` and `beta_header`. The binary
 * lane also reads settings keys out of the embedded zod schema. This is the SCHEMA's
 * `type` enum minus `control_message`, and it is narrower than `SymbolRecord`'s
 * union, which carries `control_message` because `controlRecordsFor` assembles
 * those records. They are dated and shaped by
 * the binary lane rather than extracted from changelog or docs TEXT, which is what
 * this type describes — so no value of this type is ever `control_message`.
 * Membership is not "what a lane produces" — nothing emits `internal_config_flag`
 * either, and it stays because it is a published contract; see settingsKeyCategory in
 * settings-schema.ts. */
export type ExtractedSymbolType =
  | 'cli_flag'
  | 'command'
  | 'env_var'
  | 'config_key'
  | 'internal_config_flag'
  | 'mod_method'
  | 'mod_event'
  | 'mod_render_site'
  | 'mod_element'
  | 'hook_event'
  | 'model'
  | 'beta_header';

export const CHANGELOG_URL =
  'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md';

/** Reads the changelog from `changelogPath` if given, else fetches `CHANGELOG_URL`. */
export async function loadChangelog(changelogPath: string | undefined): Promise<string> {
  if (changelogPath) {
    return readFile(changelogPath, 'utf-8');
  }

  const response = await fetch(CHANGELOG_URL);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch changelog from ${CHANGELOG_URL}: ${response.status} ${response.statusText}`
    );
  }
  return response.text();
}

/** True when the file at `importMetaUrl` is the one Node was invoked with directly. */
export function isMain(importMetaUrl: string): boolean {
  return importMetaUrl === pathToFileURL(process.argv[1] ?? '').href;
}

/**
 * Standard CLI entry: run `main` when (and only when) this module is the file
 * Node was invoked with, so a test import never triggers it. Records the
 * resolved code (void counts as success) and reports a rejection under
 * "Unexpected error while <label>".
 */
export function runCli(
  importMetaUrl: string,
  label: string,
  run: (argv: string[]) => Promise<number | void>
): void {
  if (!isMain(importMetaUrl)) return;
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((error: unknown) => {
      console.error(`Unexpected error while ${label}:`, error);
      process.exitCode = 1;
    });
}

function parseVersionParts(version: string): [number, number, number] {
  const parts = version.split('.').map((part) => Number(part));
  return [
    /* v8 ignore start -- split never returns an empty array, so the first element exists; its ?? satisfies noUncheckedIndexedAccess */
    parts[0] ?? 0,
    /* v8 ignore stop */
    parts[1] ?? 0,
    parts[2] ?? 0,
  ];
}

/** Numeric semver comparison (2.1.9 < 2.1.10), ascending. */
export function compareVersionsAsc(a: string, b: string): number {
  const [a1, a2, a3] = parseVersionParts(a);
  const [b1, b2, b3] = parseVersionParts(b);
  if (a1 !== b1) return a1 - b1;
  if (a2 !== b2) return a2 - b2;
  return a3 - b3;
}
