"""The string tables of a Bun AOT build.

A Bun AOT build is a native ELF file. A "BUNAOT01" header at the start of a page names the
tables. Each string constant has a 32-bit descriptor, and the descriptor says where the text is.
Every offset here is a file offset, except for the record pointers, which are virtual addresses.
"""

from __future__ import annotations

import mmap
import re
import struct
from dataclasses import dataclass
from typing import Literal

MAGIC = b"BUNAOT01"
PAGE = 0x1000
HEADER_SIZE = 0x240

# Header fields. Each table field holds an offset from the start of the header.
LONG_TABLE = 0xD0
POOL = 0xD8
DESCRIPTORS = 0xE8
SITES = 0xF0
RECORDS = 0xF8
SUBHEADER = 0x120
RECORD_COUNT = 0x230
SHORT_BOUND = 0x23C
TABLE_FIELDS = (LONG_TABLE, POOL, DESCRIPTORS, SITES, RECORDS, SUBHEADER)

RECORD_SIZE = 24
PT_LOAD = 1

Kind = Literal["short", "record", "long"]


class AotFormatError(Exception):
    """The file is not a Bun AOT build that this reader understands."""


@dataclass(frozen=True)
class Constant:
    """One string constant."""

    kind: Kind
    text: str


@dataclass(frozen=True)
class Segment:
    vaddr: int
    offset: int
    size: int
    flags: int


class Image:
    """A Bun AOT build, mapped read-only."""

    def __init__(self, path: str) -> None:
        with open(path, "rb") as f:
            self.data = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        self.segments = _load_segments(self.data)
        self.header = self._find_header()
        h = self.header
        self.long_table, self.pool, self.descriptors, self.records, self.subheader = (
            h + self.u32(h + field) for field in (LONG_TABLE, POOL, DESCRIPTORS, RECORDS, SUBHEADER)
        )
        self.record_count = self.u32(h + RECORD_COUNT)
        self.short_bound = self.u32(h + SHORT_BOUND)
        self.constant_count = self.u32(self.subheader + 0xC)

    def u32(self, offset: int) -> int:
        return struct.unpack_from("<I", self.data, offset)[0]

    def offset_of(self, vaddr: int) -> int | None:
        for s in self.segments:
            if s.vaddr <= vaddr < s.vaddr + s.size:
                return vaddr - s.vaddr + s.offset
        return None

    def vaddr_of(self, offset: int) -> int | None:
        for s in self.segments:
            if s.offset <= offset < s.offset + s.size:
                return offset - s.offset + s.vaddr
        return None

    def constant(self, index: int) -> Constant:
        """Decodes string constant `index`."""
        if not 0 <= index < self.constant_count:
            raise IndexError(f"constant {index} is outside 0..{self.constant_count - 1}")
        d = self.u32(self.descriptors + 4 * index)
        if index < self.short_bound:
            return Constant("short", self._pool_text(d >> 7, d & 0x7F, wide=False))
        x = d & 0xFFFFFF
        wide = bool(d & 0x1000000)
        if not d & 0x8000000:
            return Constant("record", self.record(x))
        if d & 0x80000000:
            # Other Bun builds use this bit for more forms. No measured Linux build of
            # Claude Code uses them, so their decoding is unverified.
            raise AotFormatError(f"constant {index} has an unknown descriptor form: {d:#010x}")
        w = self.u32(self.long_table + 4 * x)
        if w & 0xFF:
            start, length = w >> 8, w & 0xFF
        else:
            start = self.u32(self.long_table + 4 * x + 4)
            length = self.u32(self.long_table + 4 * x + 8)
        return Constant("long", self._pool_text(start, length, wide))

    def record(self, index: int) -> str:
        """Decodes string record `index`. A record holds a pointer to its text."""
        if not 0 <= index < self.record_count:
            raise IndexError(f"record {index} is outside 0..{self.record_count - 1}")
        _, length, pointer, flags = struct.unpack_from(
            "<IIQI", self.data, self.records + RECORD_SIZE * index
        )
        if length == 0:
            return ""
        start = self.offset_of(pointer)
        if start is None:
            raise AotFormatError(f"record {index} points outside the file: {pointer:#x}")
        return _decode(self.data, start, length, wide=not flags & 4)

    def _pool_text(self, start: int, length: int, wide: bool) -> str:
        return _decode(self.data, self.pool + start, length, wide)

    def _find_header(self) -> int:
        found = [
            m.start()
            for m in re.finditer(re.escape(MAGIC), self.data)
            if self._is_header(m.start())
        ]
        if len(found) != 1:
            raise AotFormatError(f"expected one BUNAOT01 header, found {len(found)}")
        return found[0]

    def _is_header(self, h: int) -> bool:
        if h % PAGE or h + HEADER_SIZE > len(self.data) or self.vaddr_of(h) is None:
            return False
        records, bound = self.u32(h + RECORD_COUNT), self.u32(h + SHORT_BOUND)
        if not 0 < bound < 2 * records:
            return False
        return all(0 < self.u32(h + f) < len(self.data) - h for f in TABLE_FIELDS)


def _decode(data: mmap.mmap, start: int, length: int, wide: bool) -> str:
    """Latin-1 text, or UTF-16 text when `wide`. A UTF-16 length counts code units."""
    end = start + (2 * length if wide else length)
    if end > len(data):
        raise AotFormatError(f"text at {start:#x} runs past the end of the file")
    raw = data[start:end]
    # surrogatepass keeps a lone surrogate, which a JavaScript string can hold.
    return raw.decode("utf-16-le", "surrogatepass") if wide else raw.decode("latin-1")


def _load_segments(data: mmap.mmap) -> tuple[Segment, ...]:
    if data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
        raise AotFormatError("not a 64-bit little-endian ELF file")
    phoff = struct.unpack_from("<Q", data, 0x20)[0]
    phnum = struct.unpack_from("<H", data, 0x38)[0]
    segments = []
    for i in range(phnum):
        kind, flags, offset, vaddr, _, size = struct.unpack_from("<IIQQQQ", data, phoff + 56 * i)
        if kind == PT_LOAD:
            segments.append(Segment(vaddr, offset, size, flags))
    if not segments:
        raise AotFormatError("the ELF file has no loadable segment")
    return tuple(segments)
