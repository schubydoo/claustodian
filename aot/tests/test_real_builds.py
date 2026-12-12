"""Reads real AOT builds. CI has none, so these tests skip there.

Set CLAUSTODIAN_AOT_BINARIES to one or more build paths, separated by the path separator. The
corpus test takes minutes per build, so it also needs CLAUSTODIAN_AOT_CORPUS=1.

real_builds.json pins, per build file hash, the constant and template counts and a digest of
every decoded value. The digests read ascii() of each value, so they do not depend on the Unicode
version of the Python that runs the test. The constant and template pins were taken when this
reader gave the same values as the research decoders, except for the shapes those decoders could
not read. The corpus pin was taken when the corpus matched the research scan, except for those
shapes, the corrected index define, the array-only functions and the rescan that no longer
repeats records. The settings pin was taken when the keys and descriptions matched the research
script. The flags pin was taken when the flags, descriptions and hidden flags matched the
research script, except for the descriptions built at run time. The process-env pin was taken
when the names matched the research family. The accessor-map pin was taken when the names matched
the research script's maps. The child-env pin was first taken when the names matched the research
script with its helper addresses. The corpus and child-env pins were taken again when the corpus
gained the returned objects, and the corpus without them still matched its earlier pin. The argv
pin was taken when the compare literals, the switch flags with their scopes and the includes
flags matched the research scripts. A build without a pin gets the smoke checks only.
"""

import hashlib
import json
import os
from pathlib import Path

import pytest

from claustodian_aot.aggregates import Aggregates
from claustodian_aot.argv import Argv
from claustodian_aot.commands import Commands
from claustodian_aot.control import Control
from claustodian_aot.corpus import Corpus
from claustodian_aot.envs import EnvRegistry, accessor_names, child_env_names
from claustodian_aot.flags import Flags
from claustodian_aot.image import Image
from claustodian_aot.mods import elements, render_sites
from claustodian_aot.mods import records as mod_records
from claustodian_aot.penv import ProcessEnv
from claustodian_aot.registries import Betas, hook_events, models
from claustodian_aot.settings import Settings
from claustodian_aot.shapes import copy_helpers, user_code_start
from claustodian_aot.templates import Templates
from claustodian_aot.text import text_absent

PATHS = [p for p in os.environ.get("CLAUSTODIAN_AOT_BINARIES", "").split(os.pathsep) if p]
PINS = json.loads((Path(__file__).parent / "real_builds.json").read_text())
pytestmark = pytest.mark.skipif(not PATHS, reason="CLAUSTODIAN_AOT_BINARIES is not set")


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 24), b""):
            digest.update(block)
    return digest.hexdigest()


def _digest(values) -> str:
    digest = hashlib.sha256()
    for value in values:
        # ascii() escapes every non-ASCII character the same way in every Python version. repr()
        # does not: a newer Unicode table makes more characters printable.
        digest.update(ascii(value).encode())
    return digest.hexdigest()


@pytest.fixture(params=PATHS, scope="module")
def build(request):
    return Image(request.param), PINS.get(_sha256(request.param))


def test_every_constant_decodes(build):
    image, pin = build
    constants = [image.constant(i) for i in range(image.constant_count)]
    assert {"--dangerously-skip-permissions", "--print"} <= {c.text for c in constants}
    if pin:
        assert len(constants) == pin["constants"]
        assert _digest((c.kind, c.text) for c in constants) == pin["constantsSha256"]


def test_every_template_decodes(build):
    image, pin = build
    templates = Templates(image)
    decoded = [templates[i] for i in range(len(templates))]
    # These keys sit in a shape whose key count has high bits set.
    assert {"--add-dir", "--settings"} <= {k.name for t in decoded for k in t.keys}
    if pin:
        assert len(decoded) == pin["templates"]
        assert _digest(decoded) == pin["templatesSha256"]


# 2.1.341 and later store --drain-marker-file only as UTF-16. 2.1.345 no longer holds
# CLAUDE_BRIDGE_REATTACH_GROUPING.
TEXT_CANDIDATES = [
    ("cli_flag", "--drain-marker-file"),
    ("cli_flag", "--print"),
    ("env_var", "CLAUDE_BRIDGE_REATTACH_GROUPING"),
    ("env_var", "CLAUDE_CODE_NO_SUCH_NAME_XYZZY"),
    ("command", "/compact"),
]


def test_text_check_matches_its_pin(build):
    image, pin = build
    absent = text_absent(image.data, TEXT_CANDIDATES)
    assert "env_var:CLAUDE_CODE_NO_SUCH_NAME_XYZZY" in absent
    assert "cli_flag:--print" not in absent
    if pin:
        assert absent == pin["textAbsent"]


def test_registered_flags_match_their_pin(build):
    image, pin = build
    flags = {r["symbol"]: r for r in Flags(image).records()}
    assert {"--add-dir", "--print", "--settings"} <= set(flags)
    assert flags["--advisor"].get("hidden") is True
    # One --effort registration builds its description at run time.
    assert "description" not in flags["--effort"]
    if pin:
        records = [flags[s] for s in sorted(flags)]
        assert len(records) == pin["flags"]
        digest = hashlib.sha256(json.dumps(records, sort_keys=True).encode()).hexdigest()
        assert digest == pin["flagsSha256"]


def test_argv_flags_match_their_pin(build):
    image, pin = build
    flags = {r["symbol"]: r for r in Argv(image).records()}
    assert flags["--agent-proxy-url"]["scopes"] == [
        "self-hosted-runner",
        "self-hosted-runner orchestrator",
    ]
    assert flags["--session-tunnel"]["evidence"] == "argv"
    # --capacity is also compared in the main argv pre-pass, which has no banner.
    assert "scopes" not in flags["--capacity"]
    if pin:
        records = [flags[s] for s in sorted(flags)]
        assert len(records) == pin["argv"]
        digest = hashlib.sha256(json.dumps(records, sort_keys=True).encode()).hexdigest()
        assert digest == pin["argvSha256"]


def test_render_sites_and_elements_match_their_pin(build):
    image, pin = build
    aggregates = Aggregates(image).scan()
    sites = {"modRenderSites": render_sites(aggregates), "modElements": elements(aggregates)}
    assert {"AskUserQuestion", "Welcome", "CodeBlock"} <= set(sites["modRenderSites"])
    assert {"Box", "Text"} <= set(sites["modElements"])
    if pin:
        assert [len(v) for v in sites.values()] == pin["sites"]
        digest = hashlib.sha256(json.dumps(sites, sort_keys=True).encode()).hexdigest()
        assert digest == pin["sitesSha256"]


@pytest.mark.skipif(
    not os.environ.get("CLAUSTODIAN_AOT_CORPUS"), reason="slow: set CLAUSTODIAN_AOT_CORPUS=1"
)
def test_corpus_matches_its_pin(build):
    image, pin = build
    scan = Corpus(image)
    corpus = scan.to_json()
    # Dynamic objects ("d0x..." keys) come from defines alone, so require a template object.
    assert any(not k.startswith("d") for k in corpus["objects"])
    if pin:
        digest = hashlib.sha256(json.dumps(corpus, sort_keys=True).encode()).hexdigest()
        assert digest == pin["corpusSha256"]
        commands = Commands(corpus).records()
        assert len(commands) == pin["commands"]
        digest = hashlib.sha256(json.dumps(commands, sort_keys=True).encode()).hexdigest()
        assert digest == pin["commandsSha256"]
    reader = Settings(image, corpus, scan.code, scan.h)
    settings = reader.records()
    paths = {r["symbol"] for r in settings}
    assert {"$schema", "permissions.allow", "sandbox.windows.backend"} <= paths
    # modelSettings and pluginConfigs are records of objects: their value keys are no paths.
    assert not any(p.startswith(("modelSettings.", "pluginConfigs.")) for p in paths)
    if pin:
        assert len(settings) == pin["settings"]
        digest = hashlib.sha256(json.dumps(settings, sort_keys=True).encode()).hexdigest()
        assert digest == pin["settingsSha256"]
    registries = {
        "hookEvents": hook_events(corpus),
        "models": models(corpus),
        "betaHeaders": Betas(image, corpus, scan.code).records(),
    }
    assert {"PreToolUse", "SessionStart"} <= set(registries["hookEvents"])
    assert "fast-mode-2026-02-01" in {b["header"] for b in registries["betaHeaders"]}
    if pin:
        assert [len(v) for v in registries.values()] == pin["registries"]
        digest = hashlib.sha256(json.dumps(registries, sort_keys=True).encode()).hexdigest()
        assert digest == pin["registriesSha256"]
    argv = Argv(image, scan.code, scan.h)
    compared = argv.helper_compares()
    mod = mod_records(image, corpus, compared)
    assert {"$.ui.toast", "$.command.run"} <= set(mod["modMethods"])
    assert "tool.call" in mod["modEvents"]
    if pin:
        assert [len(v) for v in mod.values()] == pin["mods"]
        digest = hashlib.sha256(json.dumps(mod, sort_keys=True).encode()).hexdigest()
        assert digest == pin["modsSha256"]
    compares: dict[str, list[int]] = {}
    for found in (argv.chunk_compares(), argv.short_compares(), compared):
        for name, sites in found.items():
            compares.setdefault(name, []).extend(sites)
    messages = Control(image, corpus, reader, compares, scan.code, scan.h).records()
    assert {"initialize", "can_use_tool"} <= {r["symbol"] for r in messages}
    if pin:
        assert len(messages) == pin["control"]
        digest = hashlib.sha256(json.dumps(messages, sort_keys=True).encode()).hexdigest()
        assert digest == pin["controlSha256"]
    registry = EnvRegistry(image, corpus, scan.code, scan.h, scan.clobbers).types()
    assert registry["API_TIMEOUT_MS"] == "int"
    assert registry["AGENT_PROXY_URL"] == "str"
    assert registry["ANTHROPIC_BEDROCK_REGION_PREFIX"] == "enum"
    if pin:
        assert len(registry) == pin["envRegistry"]
        digest = hashlib.sha256(json.dumps(registry, sort_keys=True).encode()).hexdigest()
        assert digest == pin["envRegistrySha256"]
    process_env = ProcessEnv(image, scan.code, scan.h).names()
    assert {"ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "HOME"} <= set(process_env)
    if pin:
        assert len(process_env) == pin["processEnv"]
        digest = hashlib.sha256(json.dumps(process_env).encode()).hexdigest()
        assert digest == pin["processEnvSha256"]
    accessor = accessor_names(corpus, set(process_env) | set(registry))
    assert "CLAUDE_CODE_ACCESSIBILITY" in accessor
    if pin:
        assert len(accessor) == pin["accessorMap"]
        digest = hashlib.sha256(json.dumps(accessor).encode()).hexdigest()
        assert digest == pin["accessorMapSha256"]
    child_env = child_env_names(corpus, user_code_start(image, scan.code), copy_helpers(scan.code))
    assert "GIT_TERMINAL_PROMPT" in child_env
    if pin:
        assert len(child_env) == pin["childEnv"]
        digest = hashlib.sha256(json.dumps(child_env).encode()).hexdigest()
        assert digest == pin["childEnvSha256"]
