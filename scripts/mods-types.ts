// Copyright 2026 Schuby
// SPDX-License-Identifier: Apache-2.0

/**
 * Docs lane: the mods type declarations, `mods/types/claude-code.d.ts` in the
 * anthropics/claude-code repository.
 *
 * The mods reference page once held a table each for the API methods, the events and
 * the elements. It now names this file for all three ("Find the type declarations that
 * list every mod event, method, and prop"), so the file is the official list. The page
 * keeps only its "Render sites" table; see parseModsRenderSiteTable.
 *
 * Four declarations in `declare module 'claude-code'` are read:
 *
 *   CoreEngineInterface   { <namespace>: { <method>: … } }   the `$` argument
 *   EngineEventOf         { '<ns.event>': … }                 the event-only names
 *   OpEventOf             { '<ns.method>': … }                a method raised as an event
 *   Elements              { <app>: { <Element>: … } }         the per-app element tables
 *
 * Every method is also an event, so OpEventOf is not published whole. METHOD_EVENTS
 * names the ones the docs listed as events in their own right.
 *
 * An event's description is the first sentence of the comment above it. A method and an
 * element get none, as before. No declaration states a version, so the binary lane and
 * the changelog date every record.
 *
 * Any member these rules cannot read stops the run: a skipped one would leave the docs
 * lane and read downstream as undocumented.
 */
import { parseSync } from 'oxc-parser';
import type { DocEntry } from './fetch-docs.js';
import { isNode, type Node } from './control-lane.js';

/** The page slug of the declarations: their path in the repository. */
export const MODS_TYPES_PAGE = 'mods/types/claude-code.d.ts';

/** Where the file is read from, and the source a record cites. */
export const MODS_TYPES_URL = `https://raw.githubusercontent.com/anthropics/claude-code/main/${MODS_TYPES_PAGE}`;

/**
 * Methods the docs listed as events too, before the tables moved here: `ui.close` fires
 * for the person and for an unload, and `settings.read` for Claude Code's own reads.
 */
const METHOD_EVENTS: readonly string[] = ['settings.read', 'ui.close'];

const NAMESPACE = /^[a-z][a-zA-Z0-9]*$/;
const DOTTED = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/;
const ELEMENT = /^[A-Za-z]+$/;

interface Comment {
  type: string;
  value: string;
  end: number;
}

const refuse = (what: string): never => {
  throw new Error(
    `Mods type declarations: ${what}. Read ${MODS_TYPES_URL} and fix scripts/mods-types.ts.`
  );
};

/** The first sentence of a JSDoc comment, on one line. */
function firstSentence(comment: string): string {
  const text = comment
    .split('\n')
    .map((line) => line.replace(/^\s*\*+ ?/, ''))
    .join('\n')
    .trim();
  const paragraph = (text.split(/\n\s*\n/)[0] as string).replace(/\s+/g, ' ');
  return /^.*?\.(?=\s|$)/.exec(paragraph)?.[0] ?? paragraph;
}

/** The methods, events and elements the declarations list. */
export function parseModsTypes(source: string): DocEntry[] {
  const parsed = parseSync('claude-code.d.ts', source, { sourceType: 'module' }) as unknown as {
    errors: unknown[];
    program: Node;
    comments: Comment[];
  };
  if (parsed.errors.length > 0) refuse('the file does not parse');
  const modules = (parsed.program.body as Node[]).filter(
    (node) => node.type === 'TSModuleDeclaration' && (node.id as Node).value === 'claude-code'
  );
  const [module] = modules;
  if (modules.length !== 1 || !isNode(module?.body)) {
    return refuse("there is not one declare module 'claude-code'");
  }
  const declared = ((module.body as Node).body as Node[]).map((node) =>
    node.type === 'ExportNamedDeclaration' && isNode(node.declaration) ? node.declaration : node
  );

  /** A member's name, when the member is a plain named property or method. */
  const named = (member: Node, where: string, grammar: RegExp): string => {
    const key = member.key as Node | undefined;
    const name = key?.type === 'Identifier' ? key.name : key?.value;
    if (member.computed === true || typeof name !== 'string' || !grammar.test(name)) {
      return refuse(`${where} holds a ${member.type} that is not a readable name`);
    }
    return name;
  };
  /** The members of the one declaration called `name`. */
  const membersOf = (name: string): Node[] => {
    const found = declared.filter((node) => isNode(node.id) && node.id.name === name);
    const [only] = found;
    const body = only?.type === 'TSInterfaceDeclaration' ? only.body : only?.typeAnnotation;
    if (found.length !== 1 || !isNode(body)) return refuse(`there is not one ${name}`);
    // An interface that extends another, like an intersection, has members not listed here.
    const extended = ((only?.extends ?? []) as unknown[]).length > 0;
    if (extended) return refuse(`${name} extends another declaration`);
    if (body.type === 'TSInterfaceBody') return body.body as Node[];
    return body.type === 'TSTypeLiteral'
      ? (body.members as Node[])
      : refuse(`${name} is a ${body.type}`);
  };
  /** The members of each `{ outer: { … } }` of a declaration. */
  const nested = (name: string): Array<{ outer: string; members: Node[] }> =>
    membersOf(name).map((member) => {
      const outer = named(member, name, NAMESPACE);
      const type = (member.typeAnnotation as Node | null)?.typeAnnotation as Node | undefined;
      return type?.type === 'TSTypeLiteral'
        ? { outer, members: type.members as Node[] }
        : refuse(`${name}.${outer} is a ${String(type?.type)}`);
    });

  const entry = (type: DocEntry['type'], symbol: string, description = ''): DocEntry => ({
    symbol,
    type,
    description,
    doc_min_version: null,
    doc_page: MODS_TYPES_PAGE,
  });
  const commentEnds = new Map(parsed.comments.map((comment) => [comment.end, comment]));
  const event = (member: Node, where: string): DocEntry => {
    const symbol = named(member, where, DOTTED);
    const above = commentEnds.get(source.slice(0, member.start as number).trimEnd().length);
    const text = above?.type === 'Block' && above.value.startsWith('*') ? above.value.slice(1) : '';
    const description = firstSentence(text);
    if (description.length < 3) return refuse(`${where} ${symbol} has no comment above it`);
    return entry('mod_event', symbol, description);
  };

  const events = membersOf('EngineEventOf').map((member) => event(member, 'EngineEventOf'));
  const listed = new Set(events.map((e) => e.symbol));
  const methodEvents = membersOf('OpEventOf').filter((member) =>
    METHOD_EVENTS.includes(named(member, 'OpEventOf', DOTTED))
  );
  const elements = new Set(
    nested('Elements').flatMap(({ outer, members }) =>
      members.map((member) => named(member, `Elements.${outer}`, ELEMENT))
    )
  );
  return [
    ...nested('CoreEngineInterface').flatMap(({ outer, members }) =>
      members.map((member) =>
        entry('mod_method', `$.${outer}.${named(member, `$.${outer}`, NAMESPACE)}`)
      )
    ),
    ...events,
    ...methodEvents
      .map((member) => event(member, 'OpEventOf'))
      .filter((e) => !listed.has(e.symbol)),
    ...[...elements].map((name) => entry('mod_element', name)),
  ];
}
