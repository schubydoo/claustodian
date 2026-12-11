# AOT lane

Claude Code 2.1.339 and later ship as native (AOT, ahead-of-time compiled) builds. These builds
hold no JavaScript source, so the TypeScript lanes cannot read them. This directory holds a
Python reader for them. The lanes do not call it yet.

## What it reads

- `claustodian_aot/image.py` finds the `BUNAOT01` header and decodes the string constants.
- `claustodian_aot/templates.py` decodes the object templates: the keys of each object shape.

The reader throws on any layout it does not recognize. Downstream, a guessed value reads as a
real symbol or as a removal.

## Tests

Run the gates from this directory:

```bash
python3 -m venv .venv && .venv/bin/pip install --require-hashes -r requirements-dev.txt
.venv/bin/python -m pytest
.venv/bin/python -m ruff check && .venv/bin/python -m ruff format --check
```

The unit tests build small AOT files by hand (`tests/fake_image.py`). The tests in
`tests/test_real_builds.py` read real builds. CI has no real build, so they skip there. To run
them, set `CLAUSTODIAN_AOT_BINARIES` to one or more build paths, separated by `:`.

## Dependencies

`requirements-dev.txt` is pinned by hash. If you change `requirements-dev.in`, compile it again
with the command at the top of `requirements-dev.txt`. You need [uv](https://docs.astral.sh/uv/).
