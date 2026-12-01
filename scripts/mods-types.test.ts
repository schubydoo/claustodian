// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { docUrl, parseDocPage } from './fetch-docs.js';
import { MODS_TYPES_PAGE, MODS_TYPES_URL, parseModsTypes } from './mods-types.js';
import { modsTypes } from './mods-types.fixture.js';

const symbols = (source: string, type: string) =>
  parseModsTypes(source)
    .filter((e) => e.type === type)
    .map((e) => e.symbol);

describe('parseModsTypes', () => {
  it('reads each member of each namespace as a method, in every form the file uses', () => {
    const source = modsTypes({
      methods:
        'plugin: { name: string }; ui: { toast: (t: string) => void; place(t: string): void; ' +
        "resolve: <E>(e: E) => void; isolate: EventCalls['vcs']['isolate']; every: TimerCall }; " +
        'fs: { write: { (p: string): void; (p: string, o: X): void } };',
    });
    expect(symbols(source, 'mod_method')).toEqual([
      '$.plugin.name',
      '$.ui.toast',
      '$.ui.place',
      '$.ui.resolve',
      '$.ui.isolate',
      '$.ui.every',
      '$.fs.write',
    ]);
  });

  it('describes an event with the first sentence of its comment', () => {
    const source = modsTypes({
      events: `
      /**
       * Fires when the engine draws a component: once per \`$.ui.invalidate("ui.render")\`
       * call. Each \`next(e)\` runs on.
       *
       * More.
       */
      'ui.render': X;
      // A note between the events, which is no description.
      /** No full stop here */
      'tool.call': X;`,
    });
    expect(parseModsTypes(source).filter((e) => e.type === 'mod_event')).toEqual([
      {
        symbol: 'ui.render',
        type: 'mod_event',
        description:
          'Fires when the engine draws a component: once per `$.ui.invalidate("ui.render")` call.',
        doc_min_version: null,
        doc_page: MODS_TYPES_PAGE,
      },
      expect.objectContaining({ symbol: 'tool.call', description: 'No full stop here' }),
    ]);
  });

  it('reads only the method events the docs listed as events, and each event once', () => {
    const methodEvents = `
      /** The argument of close. */
      'ui.close': X;
      'fs.read': X;`;
    expect(symbols(modsTypes({ methodEvents }), 'mod_event')).toEqual(['tool.call', 'ui.close']);
    const both = modsTypes({ methodEvents, events: "/** Fires on close. */\n'ui.close': X;" });
    expect(symbols(both, 'mod_event')).toEqual(['ui.close']);
  });

  it('reads the union of the per-app elements', () => {
    const source = modsTypes({ elements: 'Box: X; Text: X } ; desktop: { Box: X; Svg: X' });
    expect(symbols(source, 'mod_element')).toEqual(['Box', 'Text', 'Svg']);
  });

  it('refuses what it cannot read', () => {
    const base = modsTypes();
    for (const [source, reason] of [
      ['declare module {', /does not parse/],
      [base.replace("'claude-code' {", "'other' {"), /not one declare module/],
      [base + base, /not one declare module/],
      [base.replace('EngineEventOf', 'Renamed'), /not one EngineEventOf/],
      [base.replace('type OpEventOf', 'type Elements = X; type OpEventOf'), /not one Elements/],
      [base.replace('CoreEngineInterface {', 'CoreEngineInterface extends Y {'), /extends another/],
      [base.replace('type EngineEventOf = {', 'type EngineEventOf = X & {'), /TSIntersectionType/],
      [modsTypes({ methods: 'ui: Ui;' }), /CoreEngineInterface\.ui is a TSTypeReference/],
      [modsTypes({ methods: 'ui: { [name: string]: X };' }), /TSIndexSignature/],
      [modsTypes({ methods: 'ui: { [toast]: X };' }), /not a readable name/],
      [modsTypes({ methods: "ui: { 'a b': X };" }), /not a readable name/],
      [modsTypes({ events: "/** One. */ 'toolcall': X;" }), /not a readable name/],
      [modsTypes({ events: "'tool.call': X;" }), /tool\.call has no comment/],
      [modsTypes({ events: "/* Plain. */ 'tool.call': X;" }), /tool\.call has no comment/],
      [modsTypes({ elements: "'x-y': X;" }), /not a readable name/],
    ] as const) {
      expect(() => parseModsTypes(source), source).toThrow(reason);
    }
  });

  it('is read by its page name, from the official repository', () => {
    expect(parseDocPage(MODS_TYPES_PAGE, modsTypes())).toEqual(parseModsTypes(modsTypes()));
    expect(docUrl(MODS_TYPES_PAGE)).toBe(MODS_TYPES_URL);
    expect(docUrl('mcp')).toBe('https://code.claude.com/docs/en/mcp.md');
  });
});
