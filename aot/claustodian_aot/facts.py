"""Every reader of a native build, run once, as one JSON object.

The binary lane in TypeScript calls this module and builds the cache record from its output. The
readers give raw facts. Policy, such as the category of a name or which accessor-map names
publish, stays in TypeScript.

Usage: python -m claustodian_aot.facts BUILD OUT.json [CANDIDATES.json]

CANDIDATES.json is a list of [type, symbol] pairs for the raw-text check. With it, the output also
holds textAbsent.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any

from .aggregates import Aggregates
from .argv import Argv
from .commands import Commands
from .control import Control
from .corpus import Corpus
from .envs import EnvRegistry, accessor_names, child_env_names
from .flags import Flags
from .image import Image
from .mods import elements, render_sites
from .mods import records as mod_records
from .penv import ProcessEnv
from .registries import Betas, hook_events, models
from .settings import Settings
from .shapes import copy_helpers, user_code_start
from .text import text_absent


def read(image: Image) -> tuple[dict, dict[str, Any]]:
    """The object corpus of the build, and the facts of every reader."""
    scan = Corpus(image)
    corpus = scan.to_json()
    aggregates = Aggregates(image).scan()
    settings = Settings(image, corpus, scan.code, scan.h)
    argv = Argv(image, scan.code, scan.h)
    compared = argv.helper_compares()
    compares: dict[str, list[int]] = {}
    for found in (argv.chunk_compares(), argv.short_compares(), compared):
        for name, sites in found.items():
            compares.setdefault(name, []).extend(sites)
    registry = EnvRegistry(image, corpus, scan.code, scan.h, scan.clobbers).types()
    direct, indirect = ProcessEnv(image, scan.code, scan.h).split()
    process_env = sorted(direct + indirect)
    facts: dict[str, Any] = {
        "flags": Flags(image, scan.code, scan.h).records(),
        "argv": argv.records(),
        "commands": Commands(corpus).records(),
        "settings": settings.records(),
        "hookEvents": hook_events(corpus),
        "models": models(corpus),
        "betaHeaders": Betas(image, corpus, scan.code).records(),
        **mod_records(image, corpus, compared),
        "modRenderSites": render_sites(aggregates),
        "modElements": elements(aggregates),
        "controlMessages": Control(image, corpus, settings, compares, scan.code, scan.h).records(),
        "envRegistry": registry,
        "processEnv": process_env,
        "processEnvIndirect": indirect,
        "accessorMap": accessor_names(corpus, set(process_env) | set(registry)),
        "childEnv": child_env_names(
            corpus, user_code_start(image, scan.code), copy_helpers(scan.code)
        ),
    }
    return corpus, facts


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    if len(args) not in (2, 3):
        raise SystemExit("usage: python -m claustodian_aot.facts BUILD OUT.json [CANDIDATES.json]")
    image = Image(args[0])
    _, facts = read(image)
    if len(args) == 3:
        with open(args[2], encoding="utf-8") as f:
            candidates = [(kind, symbol) for kind, symbol in json.load(f)]
        facts["textAbsent"] = text_absent(image.data, candidates)
    # Replace the output only after a complete write, so a failed run keeps the old file.
    with open(args[1] + ".tmp", "w", encoding="utf-8") as f:
        json.dump(facts, f, sort_keys=True)
    os.replace(args[1] + ".tmp", args[1])


if __name__ == "__main__":
    main()
