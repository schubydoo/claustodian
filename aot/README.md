# AOT lane

Claude Code 2.1.339 and later ship as native (AOT, ahead-of-time compiled) builds. These builds
hold no JavaScript source, so the TypeScript lanes cannot read them. This directory holds a
Python reader for them. `scripts/aot-lane.ts` runs it for every build with a `BUNAOT01` header.

## What it reads

- `claustodian_aot/image.py` finds the `BUNAOT01` header and decodes the string constants.
- `claustodian_aot/templates.py` decodes the object templates: the keys of each object shape.
- `claustodian_aot/corpus.py` builds the object corpus. It follows values through the machine
  code and records what each object, array and closure holds. `shapes.py` finds the runtime
  helpers that it follows, each by its code shape.
- `claustodian_aot/commands.py` reads the slash commands from the corpus: the command registry,
  skills and aliases. It ports the JS rules in `scripts/extract-bundle.ts` and gives records in the
  same form as `binary-cache/`, without `category`.
- `claustodian_aot/settings.py` reads the settings keys and their descriptions from the corpus and
  the machine code. It ports the JS rules in `scripts/settings-schema.ts` and gives `config_key`
  records in the same form as `binary-cache/`. It does not descend into the value of a record
  (`Te(n(), u({...}))`), which it knows by the class whose `type` getter returns "record".
- `claustodian_aot/flags.py` reads the CLI flags that commander registers, with their descriptions
  and the hidden flags, from the machine code. It ports the JS registration, description and
  hidden-flag rules in `scripts/extract-bundle.ts`. It gives `cli_flag` records with the
  `registration` evidence, in the same form as `binary-cache/`.
- `claustodian_aot/argv.py` reads the flags that the code compares against its arguments by
  hand. It ports the JS `argv-switch` and `argv` rules, and the usage-banner scopes of
  `scripts/argv-scopes.ts`. If one compare function of the flag has no banner, the scope is
  withheld.
- `claustodian_aot/registries.py` reads the hook events, the models and the beta headers from the
  corpus. It ports `scripts/hook-lane.ts`, `scripts/model-lane.ts` and `scripts/beta-lane.ts`,
  with their floors.
- `claustodian_aot/mods.py` reads the mods API methods, their mentions, the mods events, the
  render sites and the elements. It ports the rules of `scripts/mod-lane.ts`, except that the
  render sites come from the constant registry of sites. In 2.1.337 the keys of that registry
  equal the sites that the JS rule found. The mentions also read the literals that the code
  compares inline.
- `claustodian_aot/aggregates.py` decodes the object and array literals that the build
  materializes from constants.
- `claustodian_aot/control.py` reads the stream-json control messages. It ports the rules of
  `scripts/control-lane.ts`: the two direction unions, the descriptions, and the dispatch-only
  names of the control switch.
- `claustodian_aot/envs.py` reads the env-registry entries and their declared types. The
  native build inlines the JS builder methods, so the type comes from the value that the module
  stores into the entry's slot: one of five shared descriptors, or a fresh descriptor that a
  known closure builds.
- `claustodian_aot/penv.py` reads the env var names that the code reads from `process.env`. It
  ports the process-env rules in `scripts/extract-bundle.ts`. process.env is a lazy global slot
  in the native build. The reader picks the slot whose reads name the most env vars. It throws
  unless that slot leads every other slot by a wide margin. `split()` also gives the names that
  only a parameter or a name reader reads, because the JS lane ranks those below the env
  registry.
- `accessor_names` in `envs.py` ports the accessor-map rule. It gives the getter keys of each
  export map that holds a process-env or env-registry name. The caller applies
  `isAccessorEvidenceEnv`, because that is policy in TypeScript.
- `child_env_names` in `envs.py` ports the child-env rule of `scripts/child-env.ts`. It gives the
  ALL-CAPS keys of each object that reaches an env site. The walk follows spreads, unions,
  captured values, and calls into user code or into a copy helper. `shapes.py` finds the start
  of user code and the copy helpers by shape.
- `claustodian_aot/text.py` ports the raw-text check (`textAbsent`). The string pool has no
  separators, so it searches the bytes with no token boundary, in Latin-1 and in UTF-16.

The string and template readers throw on any layout they do not recognize. Downstream, a guessed value reads as a
real symbol or as a removal.

## Tests

Run the gates from this directory:

```bash
python3 -m venv .venv && .venv/bin/pip install --require-hashes -r requirements.txt -r requirements-dev.txt
.venv/bin/python -m pytest
.venv/bin/python -m ruff check && .venv/bin/python -m ruff format --check
```

The unit tests build small AOT files by hand (`tests/fake_image.py`). The tests in
`tests/test_real_builds.py` read real builds. CI has no real build, so they skip there. To run
them, set `CLAUSTODIAN_AOT_BINARIES` to one or more build paths, separated by `:`. The corpus
test takes minutes per build, so it also needs `CLAUSTODIAN_AOT_CORPUS=1`.

To run every reader on one build and write the facts as JSON, which the binary lane reads:

```bash
.venv/bin/python -m claustodian_aot.facts /path/to/claude facts.json [candidates.json]
```

`candidates.json` is a list of `[type, symbol]` pairs. With it, the facts also hold `textAbsent`.

To write the corpus of one build as JSON:

```bash
.venv/bin/python -m claustodian_aot.corpus /path/to/claude corpus.json
```

## Dependencies

`requirements.txt` and `requirements-dev.txt` are pinned by hash. If you change a `.in` file,
compile its `.txt` file again with the command at the top of that file. You need [uv](https://docs.astral.sh/uv/).
