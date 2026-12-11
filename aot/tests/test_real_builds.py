"""Reads real AOT builds. CI has none, so these tests skip there.

Set CLAUSTODIAN_AOT_BINARIES to one or more build paths, separated by the path separator.
"""

import os

import pytest

from claustodian_aot.image import Image
from claustodian_aot.templates import Templates

PATHS = [p for p in os.environ.get("CLAUSTODIAN_AOT_BINARIES", "").split(os.pathsep) if p]
pytestmark = pytest.mark.skipif(not PATHS, reason="CLAUSTODIAN_AOT_BINARIES is not set")


@pytest.fixture(params=PATHS, scope="module")
def image(request):
    return Image(request.param)


def test_every_constant_decodes(image):
    texts = {image.constant(i).text for i in range(image.constant_count)}
    assert {"--dangerously-skip-permissions", "--print"} <= texts


def test_every_template_decodes(image):
    templates = Templates(image)
    names = set()
    for i in range(len(templates)):
        names.update(k.name for k in templates[i].keys)
    # These keys sit in a shape whose key count has high bits set.
    assert {"--add-dir", "--settings"} <= names
