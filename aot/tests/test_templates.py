import pytest

from claustodian_aot.image import AotFormatError
from claustodian_aot.templates import Key, Template, Templates

from .fake_image import Shape, Spec

NAMES = [("status", False), ("process", False), ("reason", False)]


def templates_of(make_image, shapes, templates, records=NAMES):
    spec = Spec(shorts=["a"], records=records, shapes=shapes, templates=templates)
    return Templates(make_image(spec))


def test_reads_keys_in_slot_order(make_image):
    # Two keys share slot 24. Ties sort by name, as the research reader did.
    shape = Shape(size=0x30, keys=[(0, 7, 24), (1, 9, 24), (2, 7, 8)])
    assert templates_of(make_image, [shape], [0])[0] == Template(
        0,
        0x30,
        (Key(8, "reason", 7), Key(24, "process", 9), Key(24, "status", 7)),
        (Key(24, "status", 7), Key(24, "process", 9), Key(8, "reason", 7)),
    )


def test_ignores_the_high_bits_of_the_key_count(make_image):
    shape = Shape(size=0x10, keys=[(2, 0, 8)], high_count_bits=3)
    assert templates_of(make_image, [shape], [0])[0].keys == (Key(8, "reason", 0),)


def test_another_kind_has_no_keys(make_image):
    assert templates_of(make_image, [Shape(kind=0x400003E3)], [0])[0] == Template(3, None, ())


def test_throws_on_an_unknown_shape_kind(make_image):
    with pytest.raises(AotFormatError, match="unknown shape kind 2"):
        templates_of(make_image, [Shape(kind=2)], [0])[0]


def test_throws_on_a_template_table_past_the_file(make_image):
    spec = Spec(shorts=["a"], shapes=[Shape()], templates=[0], template_count=1 << 24)
    with pytest.raises(AotFormatError, match="template table runs past the end"):
        Templates(make_image(spec))


def test_throws_on_a_shape_out_of_range(make_image):
    templates = templates_of(make_image, [Shape()], [0, 5])
    assert len(templates) == 2
    with pytest.raises(AotFormatError, match="names shape 5"):
        templates[1]
    with pytest.raises(IndexError):
        templates[2]
