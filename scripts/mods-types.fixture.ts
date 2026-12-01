// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/** Type declarations in the shape of the real file, for tests. */
export function modsTypes({
  methods = 'ui: { toast: (text: string) => void };',
  events = "/** A tool is about to run. */\n'tool.call': X;",
  methodEvents = '',
  elements = 'Box: X;',
}: {
  methods?: string;
  events?: string;
  methodEvents?: string;
  elements?: string;
} = {}): string {
  return `declare module 'claude-code' {
  type X = unknown;
  export interface CoreEngineInterface { ${methods} }
  export type EngineEventOf = { ${events} };
  export type OpEventOf = { ${methodEvents} };
  export interface Elements { terminal: { ${elements} } }
}
declare module 'claude-code/testing' { export interface Elements { not: { Read: string } } }
`;
}
