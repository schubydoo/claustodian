import pytest

from claustodian_aot.image import AotFormatError, Constant, Image

from .fake_image import HEADER_AT, Spec, build

ARROW = "wide \N{RIGHTWARDS ARROW} text"
DASH = "a wide description \N{EM DASH} here"


def test_decodes_each_descriptor_form(make_image):
    img = make_image(
        Spec(
            shorts=["--print", "model"],
            records=[("caf\xe9", False), (ARROW, True), ("", False)],
            others=[
                ("record", 0),
                ("record", 1),
                ("record", 2),
                ("long", "a long latin-1 description", False, False),
                ("long", DASH, True, False),
                ("long", "x" * 300, False, True),
            ],
        )
    )
    assert [img.constant(i) for i in range(img.constant_count)] == [
        Constant("short", "--print"),
        Constant("short", "model"),
        Constant("record", "caf\xe9"),
        Constant("record", ARROW),
        Constant("record", ""),
        Constant("long", "a long latin-1 description"),
        Constant("long", DASH),
        Constant("long", "x" * 300),
    ]


def test_keeps_a_lone_surrogate(make_image):
    text = "x" + chr(0xD800) + "y"
    img = make_image(Spec(shorts=["a"], records=[(text, True)], others=[("record", 0)]))
    assert img.constant(1).text == text


def test_throws_on_an_unknown_descriptor_form(make_image):
    img = make_image(Spec(shorts=["a"], others=[("raw", 0x88000000)]))
    with pytest.raises(AotFormatError, match="unknown descriptor form"):
        img.constant(1)


def test_throws_on_an_index_out_of_range(make_image):
    img = make_image(Spec(shorts=["a"], records=[("r", False)]))
    with pytest.raises(IndexError):
        img.constant(1)
    with pytest.raises(IndexError):
        img.record(1)


def test_throws_without_a_header(tmp_path):
    data = bytearray(build(Spec(shorts=["a"])))
    data[HEADER_AT : HEADER_AT + 8] = b"NOTAOT01"
    path = tmp_path / "claude"
    path.write_bytes(bytes(data))
    with pytest.raises(AotFormatError, match="found 0"):
        Image(str(path))


def test_throws_on_two_headers(make_image):
    with pytest.raises(AotFormatError, match="found 2"):
        make_image(Spec(shorts=["a"], headers=2))


def test_throws_on_a_file_that_is_not_elf(make_image):
    with pytest.raises(AotFormatError, match="not a 64-bit"):
        make_image(Spec(shorts=["a"], elf=False))
