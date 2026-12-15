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

# Header fields. Each table field holds an offset from the start of the header.
SIZE_FIELD = 0x70  # the header size in bytes
LONG_TABLE = 0xD0
POOL = 0xD8
DESCRIPTORS = 0xE8
SITES = 0xF0
RECORDS = 0xF8
SUBHEADER = 0x120
TABLE_FIELDS = (LONG_TABLE, POOL, DESCRIPTORS, SITES, RECORDS, SUBHEADER)

# The header size -> the (record count, short bound) fields. 2.1.347 grew the header from 0x240
# to 0x250 bytes and put 8 new bytes at 0x148, which moved both fields. Another size throws.
HEADER_LAYOUTS = {0x240: (0x230, 0x23C), 0x250: (0x238, 0x244)}

RECORD_SIZE = 24
PT_LOAD = 1

# The high byte of a descriptor past the short ones selects its form. These are the values that
# the measured Linux builds use. Their other bits have no known meaning here, so any other value
# throws. In the long forms, bit 24 marks UTF-16 text.
RECORD_FORMS = frozenset({0x10, 0x11, 0x12, 0x13, 0x16, 0x50, 0x51, 0x53, 0x56, 0x57})
LONG_FORMS = frozenset({0x38, 0x39, 0x79})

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
        record_count, short_bound = HEADER_LAYOUTS[self.u32(h + SIZE_FIELD)]
        self.record_count = self.u32(h + record_count)
        self.short_bound = self.u32(h + short_bound)
        self.constant_count = self.u32(self.subheader + 0xC)
        # The long table ends where the pool starts, and the pool ends where the descriptors
        # start. The bounds below rely on this order.
        if not self.long_table <= self.pool <= self.descriptors:
            raise AotFormatError("the long table, pool and descriptors are not in the known order")
        self.long_words = (self.pool - self.long_table) // 4

    def u32(self, offset: int) -> int:
        return struct.unpack_from("<I", self.data, offset)[0]

    def u64(self, offset: int) -> int:
        return struct.unpack_from("<Q", self.data, offset)[0]

    def code_segment(self) -> Segment:
        """The executable segment that holds the compiled JavaScript: the one large executable
        segment above the header."""
        header = self.vaddr_of(self.header)
        assert header is not None  # _is_header requires a mapped header
        found = [
            s for s in self.segments if s.flags & 1 and s.size > 0x1000000 and s.vaddr > header
        ]
        if len(found) != 1:
            raise AotFormatError(f"expected one code segment, found {len(found)}")
        return found[0]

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
        form, x = d >> 24, d & 0xFFFFFF
        if form in RECORD_FORMS:
            return Constant("record", self.record(x))
        if form not in LONG_FORMS:
            raise AotFormatError(f"constant {index} has an unknown descriptor form: {d:#010x}")
        if x >= self.long_words:
            raise AotFormatError(f"constant {index} names long entry {x} of {self.long_words}")
        w = self.u32(self.long_table + 4 * x)
        if w & 0xFF:
            start, length = w >> 8, w & 0xFF
        else:
            if x + 3 > self.long_words:
                raise AotFormatError(f"constant {index}: long entry {x} runs past the table")
            start = self.u32(self.long_table + 4 * x + 4)
            length = self.u32(self.long_table + 4 * x + 8)
        return Constant("long", self._pool_text(start, length, wide=bool(form & 1)))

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
        if self.pool + start + (2 * length if wide else length) > self.descriptors:
            raise AotFormatError(f"pool text at {start:#x} runs past the end of the pool")
        return _decode(self.data, self.pool + start, length, wide)

    def _find_header(self) -> int:
        found = [
            m.start()
            for m in re.finditer(re.escape(MAGIC), self.data)
            if self._is_header(m.start())
        ]
        if len(found) != 1:
            sizes = {
                hex(self.u32(m.start() + SIZE_FIELD))
                for m in re.finditer(re.escape(MAGIC), self.data)
                if m.start() % PAGE == 0 and m.start() + SIZE_FIELD + 4 <= len(self.data)
            }
            unknown = sorted(sizes - {hex(k) for k in HEADER_LAYOUTS})
            detail = f" (unknown header sizes: {', '.join(unknown)})" if unknown else ""
            raise AotFormatError(f"expected one BUNAOT01 header, found {len(found)}{detail}")
        return found[0]

    def _is_header(self, h: int) -> bool:
        if h % PAGE or h + SIZE_FIELD + 4 > len(self.data) or self.vaddr_of(h) is None:
            return False
        size = self.u32(h + SIZE_FIELD)
        if size not in HEADER_LAYOUTS or h + size > len(self.data):
            return False
        record_count, short_bound = HEADER_LAYOUTS[size]
        records, bound = self.u32(h + record_count), self.u32(h + short_bound)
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
