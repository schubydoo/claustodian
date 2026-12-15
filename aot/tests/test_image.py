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


@pytest.mark.parametrize(
    "descriptor",
    [
        0x80000005,  # bit 31 with bit 27 clear, which looks like a record
        0x88000000,  # bit 31 with bit 27 set, which looks like a long constant
        0x14000000,  # a record-like form that no measured build uses
        0x08000000,  # a long-like form that no measured build uses
    ],
)
def test_throws_on_an_unknown_descriptor_form(make_image, descriptor):
    img = make_image(Spec(shorts=["a"], records=[("r", False)], others=[("raw", descriptor)]))
    with pytest.raises(AotFormatError, match="unknown descriptor form"):
        img.constant(1)


def test_reads_every_measured_record_form(make_image):
    forms = [0x10, 0x11, 0x12, 0x13, 0x16, 0x50, 0x51, 0x53, 0x56, 0x57]
    others = [("raw", form << 24) for form in forms]
    img = make_image(Spec(shorts=["a"], records=[("r", False)], others=others))
    assert {img.constant(i).text for i in range(1, img.constant_count)} == {"r"}


def test_throws_on_a_long_entry_past_the_table(make_image):
    img = make_image(
        Spec(shorts=["a"], others=[("long", "text", False, False), ("raw", 0x38000000 | 1)])
    )
    assert img.constant(1).text == "text"
    with pytest.raises(AotFormatError, match="names long entry 1 of 1"):
        img.constant(2)


def test_throws_on_pool_text_past_the_pool(make_image):
    # A short descriptor: start 0, length 100, in a pool that holds one byte.
    img = make_image(Spec(shorts=["a"], raw_shorts=[100], records=[("r", False), ("s", False)]))
    with pytest.raises(AotFormatError, match="past the end of the pool"):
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


@pytest.mark.parametrize("size", [0x240, 0x250])
def test_reads_the_count_fields_of_each_header_layout(make_image, size):
    # 2.1.347 grew the header to 0x250 bytes, which moved the record count and the short bound.
    img = make_image(
        Spec(shorts=["--print"], records=[("x", False), ("y", False)], header_size=size)
    )
    assert (img.short_bound, img.record_count, img.constant(0).text) == (1, 2, "--print")


def test_throws_on_an_unknown_header_size(make_image):
    with pytest.raises(AotFormatError, match=r"found 0 \(unknown header sizes: 0x260\)"):
        make_image(Spec(shorts=["a"], header_size=0x260))


def test_throws_on_two_headers(make_image):
    with pytest.raises(AotFormatError, match="found 2"):
        make_image(Spec(shorts=["a"], headers=2))


def test_throws_on_a_file_that_is_not_elf(make_image):
    with pytest.raises(AotFormatError, match="not a 64-bit"):
        make_image(Spec(shorts=["a"], elf=False))
