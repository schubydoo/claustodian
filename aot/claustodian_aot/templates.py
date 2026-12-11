"""Object templates: the key layout of each object shape that the build allocates.

An allocation names a template. The template names a shape descriptor, and the shape
descriptor lists each key with the offset of its slot in the object.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

from .image import AotFormatError, Image

# Subheader fields, as offsets from the start of the subheader.
SHAPES = 0x54
SHAPE_COUNT = 0x58
TEMPLATES = 0x6C
TEMPLATE_COUNT = 0x70

# The shape kinds that the measured builds use, besides 0. Any other kind throws.
OTHER_KINDS = frozenset({1, 3, 4, 6})

TEMPLATE_SIZE = 6
KEY_SIZE = 12
# The key entries start at this offset in a shape descriptor.
KEYS_AT = 0x20


@dataclass(frozen=True)
class Key:
    offset: int
    name: str
    attributes: int


@dataclass(frozen=True)
class Template:
    """`kind` 0 is a plain key list. The kinds in OTHER_KINDS have no key list here, and
    `keys` is empty. Their layout is not decoded.

    `keys` is sorted by slot offset. `table_keys` holds the same keys in table order, which is
    the order that machine code indexes."""

    kind: int
    size: int | None
    keys: tuple[Key, ...]
    table_keys: tuple[Key, ...] = ()


class Templates:
    def __init__(self, image: Image) -> None:
        self.image = image
        sub = image.subheader
        self.shapes = sub + image.u32(sub + SHAPES)
        self.shape_count = image.u32(sub + SHAPE_COUNT)
        self.table = sub + image.u32(sub + TEMPLATES)
        self.count = image.u32(sub + TEMPLATE_COUNT)
        # A slice past the end of the file is short, and short bytes read as shape 0.
        for name, start, size in (
            ("template", self.table, TEMPLATE_SIZE * self.count),
            ("shape", self.shapes, 4 * self.shape_count),
        ):
            if start + size > len(image.data):
                raise AotFormatError(f"the {name} table runs past the end of the file")

    def __len__(self) -> int:
        return self.count

    def __getitem__(self, index: int) -> Template:
        if not 0 <= index < self.count:
            raise IndexError(f"template {index} is outside 0..{self.count - 1}")
        img = self.image
        at = self.table + TEMPLATE_SIZE * index
        shape = int.from_bytes(img.data[at : at + 3], "little")
        if shape >= self.shape_count:
            raise AotFormatError(f"template {index} names shape {shape} of {self.shape_count}")
        d = img.subheader + img.u32(self.shapes + 4 * shape)
        kind = img.u32(d) & 0xF
        if kind in OTHER_KINDS:
            return Template(kind, None, ())
        if kind:
            raise AotFormatError(f"template {index} has an unknown shape kind {kind}")
        # Only the low 16 bits count keys. Some shapes set the high 16 bits too.
        count = img.u32(d + 0x10) & 0xFFFF
        keys = []
        for k in range(count):
            name, attributes, offset = struct.unpack_from(
                "<III", img.data, d + KEYS_AT + KEY_SIZE * k
            )
            keys.append(Key(offset, img.record(name & 0xFFFFFF), attributes))
        ordered = tuple(sorted(keys, key=lambda k: (k.offset, k.name, k.attributes)))
        return Template(0, img.u32(d + 0xC), ordered, tuple(keys))
