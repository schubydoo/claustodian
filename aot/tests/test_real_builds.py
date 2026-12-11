"""Reads real AOT builds. CI has none, so these tests skip there.

Set CLAUSTODIAN_AOT_BINARIES to one or more build paths, separated by the path separator.

real_builds.json pins, per build file hash, the constant and template counts and a digest of
every decoded value. The pins were taken when this reader gave the same values as the research
decoders, except for the shapes those decoders could not read. A build without a pin gets the
smoke checks only.
"""

import hashlib
import json
import os
from pathlib import Path

import pytest

from claustodian_aot.image import Image
from claustodian_aot.templates import Templates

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
        digest.update(repr(value).encode("utf-8", "surrogatepass"))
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
