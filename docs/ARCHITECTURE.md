# Architecture

How Claustodian turns three public Anthropic sources into one per-version snapshot
per release. Read this before changing an extractor; read
[the regeneration runbook](runbooks/regenerating-the-dataset.md) before running one.

## The question the design answers

> Does symbol X exist in Claude Code version Y, and what did it do at that version?

Everything below follows from wanting that answer to be **checkable**. A record is
only ever asserted because something official showed it, and every record carries the
lane that proved it.

## The three lanes

| Lane          | Source                                | Authoritative for                                                             |
| ------------- | ------------------------------------- | ----------------------------------------------------------------------------- |
| **changelog** | `anthropics/claude-code CHANGELOG.md` | existence, and the release a symbol was announced in                          |
| **docs**      | `code.claude.com/docs` pages          | descriptions, and an anchored `first_seen` when a page states a `min-version` |
| **binary**    | published release binaries            | undocumented symbols, earlier `first_seen`, cliff-aware removals              |

Binary flag, env-var, command and settings-key finds land as `status: needs_review`
until a first-party description confirms them. That is a curation state, not a doubt about existence — the binary proved the
symbol is there.

The changelog alone does not establish a flag, command or env var. A backticked token
in a bullet proves only that the bullet names it. Many bullets name another tool's
primitives, such as `GIT_SSH`, `SIGTERM` or `/proc`. So `uncorroboratedBy` withholds a
changelog symbol of those types unless the docs index or the binary lane also has it.
The binary test is a structural observation of the same `type:symbol`. A plain string
match proves nothing, because nearly every token is somewhere in the bundle. A real
symbol that the extractor misses goes in `CHANGELOG_ONLY_SYMBOLS` with its evidence.
`check-coverage.ts` applies the same test, and the bot PR lists each new withheld name.

## Script map

Pipeline scripts live in `scripts/`. Each is a module with a `main` guard, so they are
importable in tests and runnable via the matching npm script.

| Script                  | Lane      | Reads                                                                                                                                                | Writes                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scrape-binary.ts`      | binary    | one release from the CDN                                                                                                                             | `binary-cache/<version>.json`                                                                                                                                                                                                                                                                                                                                                                                             |
| `reextract-binaries.ts` | binary    | the local archive                                                                                                                                    | `binary-cache/` (rebuilt)                                                                                                                                                                                                                                                                                                                                                                                                 |
| `reextract-worker.ts`   | binary    | one version at a time, from `reextract-binaries`                                                                                                     | — (job of a parallel run)                                                                                                                                                                                                                                                                                                                                                                                                 |
| `extract-bundle.ts`     | binary    | one bundle's source text                                                                                                                             | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `slice-bundle.ts`       | binary    | one release artifact's bytes                                                                                                                         | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `settings-schema.ts`    | binary    | the embedded zod schema                                                                                                                              | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `env-registry.ts`       | binary    | the typed env registry                                                                                                                               | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `argv-scopes.ts`        | binary    | esbuild module headers                                                                                                                               | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `control-lane.ts`       | binary    | each chunk's AST                                                                                                                                     | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mod-lane.ts`           | binary    | each chunk's AST, shared with the control lane                                                                                                       | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `hook-lane.ts`          | binary    | each chunk's AST, shared with the control lane                                                                                                       | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `model-lane.ts`         | binary    | each chunk's AST, shared with the control lane                                                                                                       | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `beta-lane.ts`          | binary    | each chunk's AST, shared with the control lane                                                                                                       | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `child-env.ts`          | binary    | the same shared AST: objects passed as a child env                                                                                                   | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `env-reads.ts`          | binary    | the same shared AST: env reads through variables and helpers                                                                                         | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `skill-lane.ts`         | binary    | the same shared AST: skills named by a variable                                                                                                      | — (library)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `backfill-binary.ts`    | binary    | `binary-cache/`                                                                                                                                      | `data/binary-observations.json`, `binary-descriptions.json`, and — each only with its flag (`--control`, `--mods`, `--mod-events`, `--mod-render-sites`, `--mod-elements`, `--hook-events`, `--models`, `--beta-headers`) or when it already exists — `control-observations.json`, the four `mod*-observations.json` files, `hook-event-observations.json`, `model-observations.json` and `beta-header-observations.json` |
| `binary-lane.ts`        | binary    | observations                                                                                                                                         | — (policy)                                                                                                                                                                                                                                                                                                                                                                                                                |
| `fetch-docs.ts`         | docs      | docs pages + mods type declarations + observations + `docs-history.json`                                                                             | `data/docs.json`, and `docs-history.json` when it already exists                                                                                                                                                                                                                                                                                                                                                          |
| `scrape-changelog.ts`   | changelog | changelog + observations (binary, control, mods, mod events, mod render sites, mod elements, hook events, models, beta headers, descriptions) + docs | `data/versions/*.json`, `index.json`, `latest.json`                                                                                                                                                                                                                                                                                                                                                                       |
| `build-catalog.ts`      | —         | `data/versions/*.json`                                                                                                                               | `data/catalog.json`                                                                                                                                                                                                                                                                                                                                                                                                       |
| `generate-exports.ts`   | —         | `data/**/*.json`                                                                                                                                     | sibling `.yaml` / `.toml`                                                                                                                                                                                                                                                                                                                                                                                                 |
| `validate-schema.ts`    | —         | `data/**/*.json`                                                                                                                                     | — (gate)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `check-coverage.ts`     | —         | changelog vs data                                                                                                                                    | — (gate)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `diff-snapshots.ts`     | —         | two snapshots                                                                                                                                        | — (tool)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `find-removals.ts`      | changelog | changelog prose                                                                                                                                      | — (proposes)                                                                                                                                                                                                                                                                                                                                                                                                              |
| `removals.ts`           | changelog | curated retirement lists                                                                                                                             | — (policy)                                                                                                                                                                                                                                                                                                                                                                                                                |

`scrape-changelog.ts` is where the lanes converge: it reads the changelog, folds in
`data/docs.json` and `data/binary-observations.json`, and assembles every snapshot.

`data/docs-history.json` is the docs description timeline. `docs.json` is one capture of
the current docs, so it can only describe the tip. Each `fetch-docs` run appends its
capture to the timeline, dated by the newest release that `index.json` or the binary
lane knows. A historical snapshot then takes the docs text that was current at its
release. Unlike the binary timeline, this file reads its own earlier output: no archive
of past docs pages exists to rebuild it from. `scripts/backfill-docs-history.ts` seeds it
once from the git history of `data/docs.json`. `fetch-docs` appends only when the file
exists, so a missing seed cannot pass for a history of one capture.

### The AOT reader

Claude Code 2.1.339 and later ship as native (AOT) builds with no JavaScript source, so the
scripts above read nothing from them. `aot/claustodian_aot/` is a Python reader for those builds.
It decodes the string constants and the object templates. It also builds an object corpus: what
each object, array and closure in the machine code holds. It reads the slash commands, the
settings keys, the hook events, the models, the beta headers and the mods methods and events
from that corpus, the mods render sites and elements from the constant aggregates, the control
messages from the corpus and the code, the env vars from the corpus and the code, and the CLI
flags from the machine code. See [aot/README.md](../aot/README.md).

`scrape-binary` and `reextract-binaries` send a build with a `BUNAOT01` header to
`scripts/aot-lane.ts`. It runs `python -m claustodian_aot.facts` and builds the same cache record
as for a JavaScript build: the same evidence tags, fields and env-rule order. A reader failure is
an `aot lane:` refusal. A full read takes about ten minutes per build.

## Why the regeneration order is what it is

```
reextract-binaries  →  backfill-binary  →  fetch-docs  →  scrape --all
```

Not alphabetical, and not obvious. `fetch-docs` resolves settings-page key paths
**against `data/binary-observations.json`** — the docs group keys by topic rather than
by JSON nesting, so a page's "Permission settings" table can list a key the schema
holds flat. The only way to know which is which is to check the binary-derived schema.
Run the docs lane first and it resolves against a stale schema, silently.

That resolution is currently dormant rather than retired: the settings reference page
that now defines the keys writes each one at its full path, so there is nothing to
qualify and nothing to guess. `fetch-docs` still reads the observations and still
refuses to run without them, because the page that needs them is still fetched and can
regain key tables at any time. Keep the order.

The runbook has the commands, the reconciliation step that has to happen first, and
the verification. It is a procedure; this is the reason behind it.

## Invariants

Each of these was learned from a defect that shipped.

**Identity is `type:symbol`, and nothing in it may come from mutable text.** Typing
settings keys off an `@internal` prefix meant that when Anthropic dropped the prefix at
2.1.154, `disableWorkflows` published a false removal — the old type disappeared and a
new type appeared in the same release. Internal-ness is now `category`, which
describes rather than identifies.

**A field that can vary by version needs a timeline _and_ an absolute resolver.** A
record-level value is the tip's answer. If it can differ by version, resolve it at
snapshot assembly from an era list — and the resolver must return an absolute value,
never fall back to the record's current one. This has cost four review rounds across
four fields (`category`, `scopes`, `hidden_eras`, then `category` again); the two that
were written as absolute resolvers were never wrong.

**Observations are evidence; policy lives in `binary-lane.ts`.**
`data/binary-observations.json` records what was seen. What publishes, how it is
categorised, and whether it may re-date an existing record are interpretation. Note
`mayRedateFromBinary` is deliberately stricter than `isPublishableBinaryFlag` for an
ANCHORED date: a subcommand-scoped flag publishes, but its dates describe that
subcommand's flag, and identity is flat — a `self-hosted-runner` sighting must not
answer "when did `--capacity` appear?". An ESTIMATE is the one carve-out, and there
the two predicates coincide. An estimate is an upper bound, so an earlier sighting of
the same token refutes it, and no anchored claim is at stake. Without the carve-out a
passing changelog bullet outranked the sighting: `--drain-wait-sec` published 2.1.275
and disappeared from every earlier snapshot.

**Prefer structural evidence over curated lists.** Curated lists rot silently. Every
lane that works is anchored on something the bundle states about itself:

- **scope** — esbuild module containment. `var NS={};ut(NS,{…})` headers partition the
  bundle, so a parser and the `Usage: claude <path>` banner it prints are in the same
  module by construction. Not proximity: both nearest-binding heuristics in this
  codebase took several review rounds to bound correctly.
- **`cli-internal`** — commander's `.hideHelp()`. Every flag it marks is absent from
  `claude --help` yet accepted; no public flag carries it.
- **settings keys** — the embedded zod schema, including feature-gated
  `shape:()=>({…})` fragments identified by a sibling `buildGate`.
- **env vars** — the typed registry `NAME:()=>ref`, which proves env-var-ness
  structurally instead of guessing from the name. A name Claude Code only sets for
  a child process is proved by its key in the object that reaches a spawn's `env`
  option, because no read of it exists.

**When a construct is unrecognised, throw.** A silent skip reads downstream as a
removal, and removals are the most expensive thing to get wrong.

**A binary removal needs a second witness.** The extractor still misses some symbols
that are present, sometimes for dozens of releases, so its absence alone never
removes a symbol after `RELIABLE_EXTRACTION_CEILING`. Each cache file records
`textAbsent`: the earlier-seen names that the release neither extracts nor holds
anywhere in its raw text as a whole token. `computeTextRemoval` removes a symbol only
when at least three releases follow its last sighting and every one of them carries
that proof. A name that lingers as inert text, for example in a scrub list, therefore
stays current. That is the safe direction for this dataset.

One class needs no text witness. If every release proved a `cli_flag` by a commander
registration and nothing else, `computeRegistrationRemoval` removes it once three
releases follow its last sighting. At 2.1.337, no such flag is missing from a release
after `RELIABLE_EXTRACTION_CEILING` and back in a later one. So the registration
itself is the signal. Another tool can keep the name in the bundle (`sudo --host`),
and the proof still holds.

## Why a green test suite is not enough

Unit tests have caught none of the extractor defects in this project. Two examples,
both of which passed their tests:

- `new X("--flag"` as a look-back matched `new lr("--configure-git: could not restore
hook stubs …")` — an error message, not a flag registration. Only a before/after diff
  against a real 2.1.224 bundle caught it.
- The `case "--flag":` rule was sound, but every flag it found was subcommand-scoped.
  Running `claude --verify` at a real prompt is what exposed it.

What does work: diff the extractor's output against the committed
`binary-cache/<version>.json`, read the added symbols one by one, sweep several eras
rather than only the tip, and run the real binary. The archive is a maintainer-local
artifact, but the installed binary at `~/.local/share/claude/versions/<version>` is a
plaintext bundle and can be read directly.

## Publishing

`publish-pages.yml` assembles `_site/` from `data/`, `site/`, `llms.txt` and the
brand assets, then deploys via OIDC. Generated YAML/TOML and `data/catalog.json` are
built in CI and never committed. See
[the publishing runbook](runbooks/publishing.md) — in particular, GitHub Pages does
not rebuild on a custom-domain change, which has already caused one outage.

## What is deliberately not here

- **No API.** Static files only: cacheable, vendorable, and readable offline.
- **No `internal_config_flag` records.** The type is in the schema enum and unused;
  internal-ness is a `category`, per the identity invariant above.
- **No LLM-authored content in the dataset.** Descriptions come from the docs, the
  changelog, or the binary's own text. A generated summary would be an unverified
  artifact in a dataset whose whole value is that claims are checkable.
