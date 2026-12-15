import struct
from types import SimpleNamespace

import pytest

from claustodian_aot import mods
from claustodian_aot.aggregates import Aggregates
from claustodian_aot.mods import ModError
from claustodian_aot.templates import Key

VA = 0x1000
SUB, CELLS, DATA = 0x40, 0x80, 0x400
TEXTS = ["Box", "Text", "Button", "Image", "Pane", "dock"]
# Template 3 is an object with keys a (offset 0x10) and b (offset 0x18). Template 5 has no keys.
TEMPLATES = {3: SimpleNamespace(kind=0, keys=(Key(0x10, "a", 0), Key(0x18, "b", 0))), 5: None}


def string(i):
    return (i + 1) << 3


def image(cells, data):
    blob = bytearray(DATA + len(data))
    blob[SUB + 0x214 : SUB + 0x218] = struct.pack("<I", CELLS - SUB)
    blob[SUB + 0x20C : SUB + 0x210] = struct.pack("<I", DATA - SUB)
    for cell, lo in cells.items():
        blob[CELLS + cell : CELLS + cell + 4] = struct.pack("<I", lo)
    blob[DATA:] = data
    return SimpleNamespace(
        data=bytes(blob),
        subheader=SUB,
        u32=lambda a: struct.unpack_from("<I", blob, a)[0],
        u64=lambda a: struct.unpack_from("<Q", blob, a)[0],
        constant_count=len(TEXTS),
        constant=lambda i: SimpleNamespace(text=TEXTS[i]),
    )


def reader(code, cells, data):
    agg = Aggregates.__new__(Aggregates)
    agg.image = image(cells, data)
    agg.code = SimpleNamespace(bytes=code, va=VA)
    agg.h = SimpleNamespace(materializer={VA + 0x40})
    agg.templates = _Templates()
    agg.cells, agg.data = CELLS, DATA
    return agg


class _Templates:
    def __getitem__(self, t):
        if t not in TEMPLATES:
            raise IndexError(t)
        return TEMPLATES[t] or SimpleNamespace(kind=1, keys=())


def words(*values):
    return b"".join(struct.pack("<Q", v) for v in values)


def array(*values):
    n = len(values)
    return struct.pack("<IIII", n, 0x48, n, n) + words(*values)


def test_each_value_kind_decodes():
    # data: [0x00] object {a: nested array, b: true}, [0x18] array [Box, -1, null, ?]
    inner = array(string(0), 0xFFFE << 48 | 0xFFFFFFFF, 2, 0x3)
    obj = struct.pack("<II", 2, 3 << 3 | 2) + words(0x18 + 0xC, 7)
    agg = reader(b"", {}, obj + inner)
    assert agg.aggregate(DATA) == [
        "o",
        3,
        [["a", ["a", [["s", "Box"], ["i", -1], ["k", "null"], None]]], ["b", ["k", "true"]]],
    ]
    # A template without keys, an unknown template and a bad array header read as None.
    assert agg.aggregate(DATA + 0x200) is None
    pad = words(0, 0, 0, 0)
    assert reader(b"", {}, struct.pack("<II", 0, 5 << 3 | 2) + pad).aggregate(DATA) is None
    assert reader(b"", {}, struct.pack("<II", 0, 9 << 3 | 4) + pad).aggregate(DATA) is None
    assert reader(b"", {}, struct.pack("<IIII", 2, 0x48, 2, 3) + pad).aggregate(DATA) is None


def test_scan_reads_the_materializer_calls():
    code = bytearray(0x50)
    code[0:10] = b"\xbe\x08\x00\x00\x00\xe8" + struct.pack("<i", 0x40 - 10)  # mov esi, 8; call M
    code[0x20:0x2A] = b"\xbe\x08\x00\x00\x00\xe8" + struct.pack("<i", 0x10 - 0x2A)  # other target
    agg = reader(bytes(code), {8: 0}, array(string(1)))
    assert agg.scan() == {VA: ["a", [["s", "Text"]]]}


def site(name):
    return [name, ["o", 9, [["drawnBy", ["s", name + "Site"]], ["isShared", ["k", "false"]]]]]


def strings(*names):
    return ["a", [["s", n] for n in names]]


GOOD = {
    1: ["o", 8, [site("AskUserQuestion"), site("Pane")]],
    2: ["o", 7, [["terminal", strings("Box", "Text")], ["desktop", strings("Button", "Image")]]],
    3: ["o", 7, [["terminal", ["k", "true"]], ["x", strings("A")]]],  # no element list
    4: ["o", 7, [["terminal", strings("Box")]]],  # too few elements
    5: ["o", 6, [["other", ["k", "null"]]]],
    6: ["o", 7, [["terminal", None]]],  # a list this decoder could not read
}


def test_render_sites_and_elements_read_their_objects():
    assert mods.render_sites(GOOD) == ["AskUserQuestion", "Pane"]
    assert mods.elements(GOOD) == ["Box", "Button", "Image", "Text"]


def test_equal_copies_of_an_object_count_as_one():
    # 2.1.347 builds a copy of the render-site registry at each place that uses it.
    copies = {**GOOD, 9: GOOD[1], 10: GOOD[1], 11: GOOD[2]}
    assert mods.render_sites(copies) == ["AskUserQuestion", "Pane"]
    assert mods.elements(copies) == ["Box", "Button", "Image", "Text"]


@pytest.mark.parametrize(
    ("extra", "reader_", "message"),
    [
        ({9: ["o", 8, [site("AskUserQuestion")]]}, mods.render_sites, "2 constant objects"),
        ({1: ["o", 8, [site("lower")]]}, mods.render_sites, "no site names"),
        ({1: ["o", 8, []]}, mods.render_sites, "0 constant objects"),
        (
            {
                9: [
                    "o",
                    7,
                    [["terminal", strings("Box", "Text")], ["web", strings("Image", "Link")]],
                ]
            },
            mods.elements,
            "2 constant objects",
        ),
        (
            {2: ["o", 7, [["terminal", strings("Box", "Text", "Button", "dock-x")]]]},
            mods.elements,
            "no element names",
        ),
        ({2: GOOD[5]}, mods.elements, "0 constant objects"),
    ],
)
def test_unreadable_site_and_element_objects_throw(extra, reader_, message):
    with pytest.raises(ModError, match=message):
        reader_({**GOOD, **extra})
