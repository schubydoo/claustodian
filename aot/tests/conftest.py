from collections.abc import Callable
from pathlib import Path

import pytest

from claustodian_aot.image import Image

from .fake_image import Spec, build


@pytest.fixture
def make_image(tmp_path: Path) -> Callable[[Spec], Image]:
    def make(spec: Spec) -> Image:
        path = tmp_path / "claude"
        path.write_bytes(build(spec))
        return Image(str(path))

    return make
