"""Builds a small Bun AOT file by hand, with the table layout that `claustodian_aot` reads."""

from __future__ import annotations

import struct
from dataclasses import dataclass, field

import capstone

from claustodian_aot import image as I
from claustodian_aot import templates as T
from claustodian_aot.shapes import Code

BASE = 0x400000
HEADER_AT = 0x1000


@dataclass
class Shape:
    """A shape descriptor. `keys` holds (record index, attributes, offset) for kind 0."""

    kind: int = 0
    size: int = 0
    keys: list[tuple[int, int, int]] = field(default_factory=list)
    high_count_bits: int = 0
    # Class shapes: (name word, reference) pairs after the keys.
    methods: list[tuple[int, int]] = field(default_factory=list)


@dataclass
class Spec:
    shorts: list[str] = field(default_factory=list)
    records: list[tuple[str, bool]] = field(default_factory=list)  # (text, wide)
    # Raw descriptors appended to the short ones.
    raw_shorts: list[int] = field(default_factory=list)
    # Constants after the short ones: ("record", index), ("long", text, wide, three_words)
    # or ("raw", descriptor).
    others: list[tuple] = field(default_factory=list)
    shapes: list[Shape] = field(default_factory=list)
    templates: list[int] = field(default_factory=list)  # shape index per template
    template_count: int | None = None  # overrides the count in the subheader
    function_base: int = 0  # subheader word 0x38
    headers: int = 1
    header_size: int = 0x240  # a key of HEADER_LAYOUTS, or another size to test the refusal
    elf: bool = True


def _encode(text: str, wide: bool) -> bytes:
    return text.encode("utf-16-le", "surrogatepass") if wide else text.encode("latin-1")


def build(spec: Spec) -> bytes:
    pool = bytearray()

    def put(text: str, wide: bool) -> tuple[int, int]:
        raw = _encode(text, wide)
        at = len(pool)
        pool.extend(raw)
        return at, len(raw) // 2 if wide else len(raw)

    descriptors: list[int] = []
    for text in spec.shorts:
        at, length = put(text, False)
        descriptors.append(at << 7 | length)
    descriptors += spec.raw_shorts
    short_count = len(descriptors)
    long_words: list[int] = []
    for other in spec.others:
        if other[0] == "record":
            descriptors.append(0x10000000 | other[1])
        elif other[0] == "raw":
            descriptors.append(other[1])
        else:
            _, text, wide, three_words = other
            at, length = put(text, wide)
            index = len(long_words)
            if three_words:
                long_words += [0, at, length]
            else:
                long_words.append(at << 8 | length)
            descriptors.append((0x39000000 if wide else 0x38000000) | index)

    # Layout after the header: subheader, shapes, templates, long table, pool, descriptors,
    # records, record texts. The reader relies on the order of the long table, pool and descriptors.
    copies = [HEADER_AT + I.PAGE * k for k in range(spec.headers)]
    out = bytearray(copies[-1] + spec.header_size)
    sub = len(out)
    out += bytes(0x80)
    shape_offsets = []
    for shape in spec.shapes:
        shape_offsets.append(len(out) - sub)
        body = bytearray(0x20)
        struct.pack_into("<I", body, 0, shape.kind)
        struct.pack_into("<I", body, 0xC, shape.size)
        struct.pack_into("<I", body, 0x10, shape.high_count_bits << 16 | len(shape.keys))
        for name, attributes, offset in shape.keys:
            body += struct.pack("<III", name, attributes, offset)
        for word, reference in shape.methods:
            body += struct.pack("<II", word, reference)
        out += body
    shape_table = len(out) - sub
    out += b"".join(struct.pack("<I", x) for x in shape_offsets)
    template_table = len(out) - sub
    out += b"".join(i.to_bytes(3, "little") + bytes(3) for i in spec.templates)
    struct.pack_into("<II", out, sub + T.SHAPES, shape_table, len(spec.shapes))
    count = len(spec.templates) if spec.template_count is None else spec.template_count
    struct.pack_into("<II", out, sub + T.TEMPLATES, template_table, count)
    struct.pack_into("<I", out, sub + 0xC, len(descriptors))
    struct.pack_into("<I", out, sub + 0x38, spec.function_base)

    long_table = len(out)
    out += b"".join(struct.pack("<I", w) for w in long_words)
    pool_at = len(out)
    out += pool
    desc_table = len(out)
    out += b"".join(struct.pack("<I", d) for d in descriptors)
    records = len(out)
    out += bytes(I.RECORD_SIZE * len(spec.records))
    for r, (text, wide) in enumerate(spec.records):
        raw = _encode(text, wide)
        at = len(out)
        out += raw
        length = len(raw) // 2 if wide else len(raw)
        struct.pack_into(
            "<IIQI", out, records + I.RECORD_SIZE * r, 1, length, BASE + at, 0 if wide else 4
        )
    out += bytes(-len(out) % I.PAGE)

    for h in copies:
        out[h : h + 8] = I.MAGIC
        fields = {
            I.LONG_TABLE: long_table,
            I.POOL: pool_at,
            I.DESCRIPTORS: desc_table,
            I.SITES: sub,
            I.RECORDS: records,
            I.SUBHEADER: sub,
        }
        for f, target in fields.items():
            struct.pack_into("<I", out, h + f, target - h)
        struct.pack_into("<I", out, h + I.SIZE_FIELD, spec.header_size)
        # The measured offsets, kept apart from the reader's table so a wrong entry there fails.
        record_count, short_bound = {0x250: (0x238, 0x244)}.get(spec.header_size, (0x230, 0x23C))
        struct.pack_into("<I", out, h + record_count, max(len(spec.records), 1))
        struct.pack_into("<I", out, h + short_bound, short_count)

    if spec.elf:
        out[:4] = b"\x7fELF"
        out[4], out[5] = 2, 1
        struct.pack_into("<Q", out, 0x20, 0x40)
        struct.pack_into("<H", out, 0x38, 1)
        struct.pack_into(
            "<IIQQQQQQ", out, 0x40, I.PT_LOAD, 5, 0, BASE, BASE, len(out), len(out), I.PAGE
        )
    return bytes(out)


class FakeCode(Code):
    """A code segment from bytes, with the real disassembler methods."""

    def __init__(self, va: int, data: bytes) -> None:
        self.va, self.bytes = va, data
        self.md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
