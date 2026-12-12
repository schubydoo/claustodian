import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from claustodian_aot import facts


def fake_read(image):
    return {"objects": {}}, {"processEnv": ["HOME"]}


def test_the_cli_writes_the_facts_and_the_text_check(tmp_path, monkeypatch):
    build = tmp_path / "claude"
    build.write_bytes(b"HOME")
    candidates = tmp_path / "candidates.json"
    candidates.write_text(json.dumps([["env_var", "HOME"], ["env_var", "GONE_NAME"]]))
    monkeypatch.setattr(facts, "Image", lambda path: SimpleNamespace(data=Path(path).read_bytes()))
    monkeypatch.setattr(facts, "read", fake_read)
    out = tmp_path / "facts.json"
    facts.main([str(build), str(out), str(candidates)])
    assert json.loads(out.read_text()) == {
        "processEnv": ["HOME"],
        "textAbsent": ["env_var:GONE_NAME"],
    }


def test_the_cli_leaves_out_the_text_check_without_candidates(tmp_path, monkeypatch):
    build = tmp_path / "claude"
    build.write_bytes(b"")
    monkeypatch.setattr(facts, "Image", lambda path: None)
    monkeypatch.setattr(facts, "read", fake_read)
    out = tmp_path / "facts.json"
    facts.main([str(build), str(out)])
    assert json.loads(out.read_text()) == {"processEnv": ["HOME"]}


def test_the_cli_refuses_a_wrong_argument_count():
    with pytest.raises(SystemExit):
        facts.main(["only-one"])


def test_read_passes_each_reader_its_inputs(monkeypatch):
    image, corpus, code, h, clobbers = "image", {"objects": {}}, "code", "h", "clobbers"
    scan = SimpleNamespace(to_json=lambda: corpus, code=code, h=h, clobbers=clobbers)
    calls = []

    def reader(name, result, method=None):
        def call(*args):
            calls.append((name, args))
            return SimpleNamespace(**{method: lambda: result}) if method else result

        monkeypatch.setattr(facts, name, call)

    monkeypatch.setattr(facts, "Corpus", lambda i: scan if i == image else None)
    reader("Aggregates", "aggregates", "scan")
    settings = SimpleNamespace(records=lambda: ["setting"])
    monkeypatch.setattr(facts, "Settings", lambda *a: calls.append(("Settings", a)) or settings)
    argv = SimpleNamespace(
        helper_compares=lambda: {"--a": [1]},
        chunk_compares=lambda: {"--a": [2], "--b": [3]},
        short_compares=lambda: {"-c": [4]},
        records=lambda: ["argv"],
    )
    monkeypatch.setattr(facts, "Argv", lambda *a: calls.append(("Argv", a)) or argv)
    reader("EnvRegistry", {"REGISTERED": "str"}, "types")
    reader("ProcessEnv", (["READ"], ["PARAMETER"]), "split")
    reader("Flags", ["flag"], "records")
    reader("Commands", ["command"], "records")
    reader("hook_events", ["hook"])
    reader("models", ["model"])
    reader("Betas", ["beta"], "records")
    reader("mod_records", {"modMethods": ["$.m"], "modMentions": [], "modEvents": ["e"]})
    reader("render_sites", ["site"])
    reader("elements", ["element"])
    reader("Control", ["control"], "records")
    reader("accessor_names", ["ACCESSOR"])
    reader("user_code_start", 7)
    reader("copy_helpers", "copy")
    reader("child_env_names", ["CHILD"])

    got_corpus, got = facts.read(image)

    assert got_corpus is corpus
    assert got == {
        "flags": ["flag"],
        "argv": ["argv"],
        "commands": ["command"],
        "settings": ["setting"],
        "hookEvents": ["hook"],
        "models": ["model"],
        "betaHeaders": ["beta"],
        "modMethods": ["$.m"],
        "modMentions": [],
        "modEvents": ["e"],
        "modRenderSites": ["site"],
        "modElements": ["element"],
        "controlMessages": ["control"],
        "envRegistry": {"REGISTERED": "str"},
        "processEnv": ["PARAMETER", "READ"],
        "processEnvIndirect": ["PARAMETER"],
        "accessorMap": ["ACCESSOR"],
        "childEnv": ["CHILD"],
    }
    compares = {"--a": [2, 1], "--b": [3], "-c": [4]}
    assert sorted(calls, key=lambda c: c[0]) == sorted(
        [
            ("Aggregates", (image,)),
            ("Settings", (image, corpus, code, h)),
            ("Argv", (image, code, h)),
            ("EnvRegistry", (image, corpus, code, h, clobbers)),
            ("ProcessEnv", (image, code, h)),
            ("Flags", (image, code, h)),
            ("Commands", (corpus,)),
            ("hook_events", (corpus,)),
            ("models", (corpus,)),
            ("Betas", (image, corpus, code)),
            ("mod_records", (image, corpus, {"--a": [1]})),
            ("render_sites", ("aggregates",)),
            ("elements", ("aggregates",)),
            ("Control", (image, corpus, settings, compares, code, h)),
            ("accessor_names", (corpus, {"PARAMETER", "READ", "REGISTERED"})),
            ("user_code_start", (image, code)),
            ("copy_helpers", (code,)),
            ("child_env_names", (corpus, 7, "copy")),
        ],
        key=lambda c: c[0],
    )


def test_a_failed_write_keeps_the_old_facts(tmp_path, monkeypatch):
    out = tmp_path / "facts.json"
    out.write_text("old")
    monkeypatch.setattr(facts, "Image", lambda path: None)
    monkeypatch.setattr(facts, "read", lambda image: ({}, {"bad": {1, 2}}))
    with pytest.raises(TypeError):
        facts.main([str(tmp_path / "claude"), str(out)])
    assert out.read_text() == "old"
