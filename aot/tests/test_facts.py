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
