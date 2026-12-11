"""Constant aggregates: the object and array literals that the build materializes from constants.

A constant aggregate is built at run time by "mov esi, CELL; call STUB", where STUB is
"mov r10d, 0x168; jmp TRAMPOLINE" (Helpers.materializer). The cell indexes the cell table, which
gives the aggregate's position in the aggregate data. Its first word pair is a header:

- An array: [n, 0x48], then [n, n], then n JS values.
- An object: [n, template << 3 | 2 or 4]. The value of the slot at object offset off is the JS
  value at off - 8 from the aggregate start.

A JS value is a string constant ((index + 1) << 3), a nested aggregate (low bits 4, at
value - 0xc in the aggregate data), an int32 (0xfffe << 48 | i), or null 2, false 6, true 7,
undefined 10. A research scanner decoded the same layout and matched the 2.1.337 cache.

A value is encoded as the corpus encodes it: ["s", text], ["i", int], ["k", name],
["o", template, [[key, value], ...]] and ["a", [value, ...]]. A value this decoder cannot read is
None.
"""

from __future__ import annotations

import re
import struct
from typing import Any

from .image import Image
from .shapes import Code, Helpers, find_helpers
from .templates import Templates

ARRAY = 0x48
CONSTANTS = {2: "null", 6: "false", 7: "true", 10: "undefined"}
MAX_DEPTH = 8
MAX_ELEMENTS = 20000
SITE = re.compile(rb"(?=\xbe(....)\xe8(....))", re.S)


class Aggregates:
    def __init__(self, image: Image, code: Code | None = None, helpers: Helpers | None = None):
        self.image = image
        self.code = code or Code(image)
        self.h = helpers or find_helpers(image, self.code)
        self.templates = Templates(image)
        sub = image.subheader
        self.cells = sub + image.u32(sub + 0x214)
        self.data = sub + image.u32(sub + 0x20C)

    def _value(self, v: int, depth: int) -> Any:
        img = self.image
        if v >> 48 == 0xFFFE:
            return ["i", struct.unpack("<i", struct.pack("<I", v & 0xFFFFFFFF))[0]]
        if v in CONSTANTS:
            return ["k", CONSTANTS[v]]
        if v and v & 7 == 0 and 0 < v >> 3 <= img.constant_count:
            return ["s", img.constant((v >> 3) - 1).text]
        if v & 7 == 4 and depth < MAX_DEPTH:
            return self.aggregate(self.data + v - 0xC, depth + 1)
        return None

    def aggregate(self, at: int, depth: int = 0) -> Any:
        """The aggregate at file offset `at`, or None if it is no aggregate this reads."""
        img = self.image
        if not 0 <= at <= len(img.data) - 16:
            return None
        n, word = struct.unpack_from("<II", img.data, at)
        if word == ARRAY:
            n2, n3 = struct.unpack_from("<II", img.data, at + 8)
            if not (n == n2 == n3 and n <= MAX_ELEMENTS) or at + 16 + 8 * n > len(img.data):
                return None
            return ["a", [self._value(img.u64(at + 16 + 8 * k), depth) for k in range(n)]]
        if word & 7 in (2, 4):
            try:
                template = self.templates[word >> 3]
            except IndexError:
                return None
            if template.kind != 0:
                return None
            slots = []
            for key in template.keys:
                inside = 16 <= key.offset < 0x1000 and at + key.offset <= len(img.data)
                v = self._value(img.u64(at + key.offset - 8), depth) if inside else None
                slots.append([key.name, v])
            return ["o", word >> 3, slots]
        return None

    def scan(self) -> dict[int, Any]:
        """Each materializer call site, with the aggregate that it builds."""
        out: dict[int, Any] = {}
        c, va = self.code.bytes, self.code.va
        for m in SITE.finditer(c):
            target = va + m.start() + 10 + struct.unpack("<i", m.group(2))[0]
            if target not in self.h.materializer:
                continue
            cell = struct.unpack("<I", m.group(1))[0]
            if not 0 <= self.cells + cell <= len(self.image.data) - 4:
                continue
            value = self.aggregate(self.data + 8 * self.image.u32(self.cells + cell))
            if value is not None:
                out[va + m.start()] = value
        return out
