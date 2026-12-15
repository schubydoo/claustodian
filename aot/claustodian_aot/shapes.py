"""Runtime helpers in the machine code, each found by its code shape, never by a fixed address.

The corpus scan (corpus.py) follows values through calls to these helpers: string loaders,
object allocators, slot stores, array builders, closure creators and property defines.
"""

from __future__ import annotations

import collections
import re
import struct
from dataclasses import dataclass, field, fields

import capstone

from .image import AotFormatError, Image

REG64 = [
    "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
    "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
]  # fmt: skip


def norm(reg: str) -> str:
    """The 64-bit name of a register: eax -> rax, r10d -> r10."""
    if re.fullmatch(r"e[a-z]{2}", reg):
        return "r" + reg[1:]
    if re.fullmatch(r"r\d+[dwb]", reg):
        return reg[:-1]
    return reg


class Code:
    """The code segment, with a disassembler."""

    def __init__(self, image: Image) -> None:
        seg = image.code_segment()
        self.va = seg.vaddr
        self.bytes = bytes(image.data[seg.offset : seg.offset + seg.size])
        self.md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
        self.md.detail = False

    def disasm(self, start: int, length: int):
        lo = start - self.va
        if lo < 0:
            return iter(())
        return self.md.disasm(self.bytes[lo : lo + length], start)

    def decodes(self, start: int) -> bool:
        """Whether code at start decodes as two instructions. A byte scan can match inside an
        instruction: in 2.1.347 the bytes c3 55 61 ff, "ret; push rbp", are the offset of a call,
        and 0x61 does not decode in 64-bit mode."""
        return len(list(self.disasm(start, 16))) >= 2

    def lines(self, start: int, length: int, count: int) -> list[str]:
        return [f"{i.mnemonic} {i.op_str}" for i in list(self.disasm(start, length))[:count]]


@dataclass
class Helpers:
    # string loader -> the register that holds its input id and then the string
    loadreg: dict[int, str] = field(default_factory=dict)
    # load-and-store helper -> (index register, base register, slot offset)
    lstore: dict[int, tuple[str, str, int]] = field(default_factory=dict)
    # object allocator -> the register that holds the new object
    alloc: dict[int, str] = field(default_factory=dict)
    alloc_r12: set[int] = field(default_factory=set)  # allocators that also change r12
    offst: dict[int, int] = field(default_factory=dict)  # slot store stub -> slot offset
    cell_loader: int = 0
    push: set[int] = field(default_factory=set)
    spread: set[int] = field(default_factory=set)
    materializer: set[int] = field(default_factory=set)
    closure: dict[int, str] = field(default_factory=dict)  # creator -> result register
    capture_closure: dict[int, tuple[str, dict[int, str]]] = field(default_factory=dict)
    copy_into: set[int] = field(default_factory=set)
    index_define: set[int] = field(default_factory=set)
    define: set[int] = field(default_factory=set)
    set_named: set[int] = field(default_factory=set)
    put: set[int] = field(default_factory=set)
    # async trampoline body -> {register: ("cap", (entry, record offset))}
    bodymap: dict[int, dict[str, tuple]] = field(default_factory=dict)
    # module slot (r13 displacement) -> ("str", constant id), for slots written once
    module_strings: dict[int, tuple[str, int]] = field(default_factory=dict)
    # Runtime table slots (r13 displacements). Their layout changes between releases, so each
    # one is read from the code that uses it (see table_slot).
    alloc_table: int = 0
    closure_table: int = 0
    define_names: int = 0


def table_slot(c: bytes, pattern: bytes, name: str) -> int:
    """The r13 displacement that pattern's group 1 holds most often. The runtime keeps its tables
    at fixed slots from r13, but a release can move them (2.1.347 did)."""
    slots = collections.Counter(
        int.from_bytes(m.group(1), "little") for m in re.finditer(pattern, c)
    )
    if not slots:
        raise AotFormatError(f"no {name} slot found")
    return slots.most_common(1)[0][0]


def find_helpers(image: Image, code: Code) -> Helpers:
    h = Helpers()
    c, va = code.bytes, code.va

    # "mov r9,[r13+T]; movsxd r10,[r9+rdi*4]": the allocator's size-class table.
    h.alloc_table = table_slot(c, rb"(?s)\x4d\x8b\x8d(....)\x4d\x63\x14\xb9", "allocator table")
    # "mov r10,[r13+T]; mov r10,[r10+rdi*8]": the closure table, indexed by function id.
    h.closure_table = table_slot(c, rb"(?s)\x4d\x8b\x95(....)\x4d\x8b\x14\xfa", "closure table")
    # "or r9,0x800000; mov rdi,[r13+T]; mov r9d,[rdi+r9*4]": the name table of a define.
    h.define_names = table_slot(
        c,
        rb"(?s)\x49\x81\xc9\x00\x00\x80\x00\x49\x8b\xbd(....)\x46\x8b\x0c\x8f",
        "define name table",
    )
    closure_table = f"r13 + {h.closure_table:#x}]"

    for m in re.finditer(
        rb"(?s)[\x45\x47]\x8b\x9c[\x85-\xbd\x05-\x3d\x45-\x7d\xc5-\xfd](....)\x45\x85\xdb\x74.([\x4b\x4f])\x8d([\x04-\x3c])\xde\xc3",
        c,
    ):
        h.loadreg[va + m.start()] = REG64[
            ((m.group(3)[0] >> 3) & 7) + (8 if m.group(2)[0] & 4 else 0)
        ]
    # A second string loader takes its id in eax and returns the string in rax.
    for m in re.finditer(rb"(?s)\x41\x89\xc2\x4f\x8d\x5c\x95\x00\x41\x8b\x83\x00\x00\x06\x00", c):
        h.loadreg[va + m.start()] = "rax"

    for m in re.finditer(
        rb"(?s)([\x45\x47])\x8b\x9c(.)(....)\x45\x85\xdb\x74.\x4f\x8d\x1c\xde([\x4c\x4d])\x89(?:([\x58-\x5f])(.)|([\x98-\x9f])(....))\xc3",
        c,
    ):
        sib = m.group(2)[0]
        idx = REG64[((sib >> 3) & 7) + (8 if m.group(1)[0] & 2 else 0)]
        rexb = 8 if m.group(4)[0] & 1 else 0
        if m.group(5):
            base, offv = REG64[(m.group(5)[0] & 7) + rexb], m.group(6)[0]
        else:
            base, offv = REG64[(m.group(7)[0] & 7) + rexb], int.from_bytes(m.group(8), "little")
        h.lstore[va + m.start()] = (idx, base, offv)

    for m in re.finditer(
        rb"(?s)\x4d\x8b\x8d(....)\x4d\x63\x14\xb9\x4f\x8d\x4c\x11\xe0\x4d\x8b\x51\x10([\x49\x4d])\x8b([\x42-\x7a])\x18",
        c,
    ):
        h.alloc[va + m.start()] = REG64[
            ((m.group(3)[0] >> 3) & 7) + (8 if m.group(2)[0] & 4 else 0)
        ]
    # Allocator variants: "[mov r10,[r13+S];] mov r9,[r13+alloc_table]; ...; mov R,[r10+0x18];
    # cmp R,[r10+0x20]" (header-copy and caller-r10 forms). R holds the new object.
    for m in re.finditer(re.escape(b"\x4d\x8b\x8d" + struct.pack("<I", h.alloc_table)), c):
        s = m.start()
        start = (
            va + s - 7
            if c[s - 7 : s - 4] == b"\x4d\x8b\x95" and c[s - 2 : s] == b"\x00\x00"
            else va + s
        )
        if start in h.alloc:
            continue
        text = code.lines(start, 80, 14)
        for i, line in enumerate(text):
            mm = re.fullmatch(r"mov (\w+), qword ptr \[r10 \+ 0x18\]", line)
            if (
                mm
                and i + 1 < len(text)
                and text[i + 1].startswith(f"cmp {mm.group(1)}, qword ptr [r10 + 0x20]")
            ):
                h.alloc[start] = mm.group(1)
                if any("r12" in y for y in text):
                    h.alloc_r12.add(start)
                break

    # Slot store stubs: "mov edx,0x8000|off; jmp BODY", where BODY starts
    # "mov r8d,[rax]; add r8,[r13-0x10]; mov r8d,[r8+0x94]". They store rsi into slot off of rax.
    for b in re.finditer(rb"\x44\x8b\x00\x4d\x03\x45\xf0\x45\x8b\x80\x94\x00\x00\x00", c):
        body = va + b.start()
        lo = max(0, b.start() - 0x80000)
        for m in re.finditer(rb"(?s)(?=\xba(....)\xe9(....))", c[lo : b.start() + 0x80000]):
            stub = va + lo + m.start()
            if stub + 10 + int.from_bytes(m.group(2), "little", signed=True) == body:
                h.offst[stub] = int.from_bytes(m.group(1), "little") & 0xFFF

    # The cell loader: the dominant target of "mov edi,c; call T; mov [r13+disp32],rcx".
    targets = collections.Counter(
        va + m.start() + 10 + int.from_bytes(m.group(2), "little", signed=True)
        for m in re.finditer(rb"(?s)\xbf(....)\xe8(....)\x49\x89\x8d(....)", c)
    )
    if not targets:
        raise AotFormatError("no cell loader found")
    h.cell_loader = targets.most_common(1)[0][0]

    # Dynamic arrays: push (rsi array, rdx value) and append-spread (rsi array, rdx iterable).
    for m in re.finditer(rb"\x0f\xb6\x7e\x04\x83\xe7\x1e\x4c\x8b\x46\x08", c):
        h.push.add(va + m.start())
        if c[m.start() - 3 : m.start()] == b"\x48\x89\xc2":
            h.push.add(va + m.start() - 3)
    for m in re.finditer(rb"(?s)\x49\x85\x55\x68\x75.\x80\x7a\x05\x30", c):
        h.spread.add(va + m.start())

    # Constant-aggregate materializer: "mov esi,c; call STUB", STUB = "mov r10d,0x168; jmp TRAMP".
    raw = []
    for m in re.finditer(rb"(?=\x41\xba(....)\xe9(....))", c, re.S):
        target = va + m.start() + 11 + struct.unpack("<i", m.group(2))[0]
        raw.append((va + m.start(), target, struct.unpack("<I", m.group(1))[0]))
    tramp = bytes.fromhex("4c89ef4d035500554889e541ff12")
    tramps = {t for _, t, _ in raw if c[t - va : t - va + 14] == tramp}
    h.materializer = {a for a, t, k in raw if t in tramps and k == 0x168}

    # Closure creators: "mov edi,fid; call CRE". CRE takes a record from a heap slot
    # ("mov r10,[r13+S]; mov R,[r10+0x18]") and reads the closure table. A creator that takes
    # 0x10 bytes makes a record with no captures.
    # Creators with captures store each capture into the new closure record. The function's
    # entry stub unpacks the record again, so a capture arrives as a register.
    for m in re.finditer(rb"(?s)\x4d\x8b\x95....[\x49\x4d]\x8b[\x42-\x7a]\x18", c):
        a = va + m.start()
        text = code.lines(a, 96, 18)
        joined = " | ".join(text)
        mm = re.match(r"mov (\w+), qword ptr \[r10 \+ 0x18\]", text[1]) if len(text) > 1 else None
        if not (mm and closure_table in joined and "[r10 + rdi*8]" in joined):
            continue
        if len(text) > 4 and text[4] == "add qword ptr [r10 + 0x18], 0x10":
            h.closure[a] = mm.group(1)
        reg, stores = mm.group(1), {}
        for line in text:
            if line == "ret ":
                break
            m2 = re.fullmatch(r"mov qword ptr \[" + reg + r" \+ (0x[0-9a-f]+)\], (\w+)", line)
            if m2 and m2.group(2) not in ("r10", "r12") and int(m2.group(1), 16) >= 0x10:
                stores[int(m2.group(1), 16)] = m2.group(2)
        h.capture_closure[a] = (reg, stores)

    # Object spread into a target (rsi target, rdx source), and the copy body it jumps to.
    for m in re.finditer(
        rb"(?s)\x49\x85\x55\x68\x74\x01\xc3\x31\xc9\x45\x31\xc0\x45\x31\xc9\xe9(....)", c
    ):
        h.copy_into.add(va + m.start())
        h.copy_into.add(va + m.end() + int.from_bytes(m.group(1), "little", signed=True))

    # Define by key index: r10 is the byte offset of the key's entry in the receiver's shape
    # descriptor (see corpus.index_define_key). The 0x60 flag test marks a define. The same
    # body with a 0x20 test is an assignment.
    for m in re.finditer(re.escape(bytes.fromhex("448b204d0365f0498b7c24784c01d7")), c):
        a = va + m.start()
        if "test byte ptr [rax + 0xb], 0x60" in " | ".join(code.lines(a, 64, 10)):
            h.index_define.add(a)

    # A literal define by name record (keys after a spread), and its entry stubs.
    define = (
        rb"(?s)\x49\x85\x45\x68\x0f\x85....\x4c\x63\x48\x0c\x45\x85\xc9\x0f\x89...."
        rb"\x49\x81\xc9\x00\x00\x80\x00\x49\x8b\xbd"
        + re.escape(struct.pack("<I", h.define_names))
        + rb"\x46\x8b\x0c\x8f\x45\x01\xd1.{0,40}?\xf6\x40\x0b\x60"
    )
    h.define = {va + m.start() for m in re.finditer(define, c)}
    for m in re.finditer(rb"(?s)\x41\x81\xfa(....)\x0f([\x86\x87])(....)", c):
        target = va + m.end() + int.from_bytes(m.group(3), "little", signed=True)
        if va + m.end() in h.define or target in h.define:
            h.define.add(va + m.start())
    # A named assignment "obj.name = value": rax receiver, rsi value, r10d name record.
    h.set_named = {
        va + m.start()
        for m in re.finditer(
            rb"(?s)\x49\x85\x45\x68\x0f\x85....\x4c\x63\x48\x0c\x45\x85\xc9\x0f\x89", c
        )
    } - h.define
    h.put = {
        va + m.start()
        for m in re.finditer(
            re.escape(bytes.fromhex("448b204d0365f0498b7c24784c01d7f74704c0f80000")), c
        )
    }

    h.bodymap = _async_bodies(image, code)
    h.module_strings = _module_strings(code, h.loadreg)
    require_all(h)
    return h


def function_table(image: Image) -> tuple[int, int]:
    """The closure function table: (file offset, entry count)."""
    return image.header + image.u32(image.header + 0xA0), image.u32(image.header + 0xA4)


def function_code(image: Image, code: Code, fid: int) -> int | None:
    """The code address of function fid. An entry holds the id in bits 32-54."""
    table, count = function_table(image)
    if not 0 <= fid < count:
        return None
    entry = image.u64(table + 8 * fid)
    return code.va + (entry & 0xFFFFFFFF) if (entry >> 32) & 0x7FFFFF == fid else None


def user_code_start(image: Image, code: Code) -> int:
    """The first closure function of user code. It follows the largest gap between closure
    function entries. Below it are the runtime builtins."""
    _, count = function_table(image)
    fs = sorted({a for a in (function_code(image, code, i) for i in range(count)) if a})
    if len(fs) < 2:
        raise AotFormatError("the closure table has fewer than two functions")
    gap = max(range(len(fs) - 1), key=lambda i: fs[i + 1] - fs[i])
    return fs[gap + 1]


def copy_helpers(code: Code) -> set[int]:
    """The runtime helpers that copy one object's keys into another, as a spread in the source
    does: the spread-copy body, the copy-into body, and the helper family that a spread of a
    captured variable calls."""
    c, va = code.bytes, code.va
    spread = [
        va + m.start()
        for m in re.finditer(
            rb"(?s)\x49\x85\x75\x68\x0f\x85....\x49\x89\xca\x41\x09\xd2\x0f\x85....\x80\x7e\x05\x61",
            c,
        )
    ]
    into = [
        va + m.end() + int.from_bytes(m.group(1), "little", signed=True)
        for m in re.finditer(
            rb"(?s)\x49\x85\x55\x68\x74\x01\xc3\x31\xc9\x45\x31\xc0\x45\x31\xc9\xe9(....)", c
        )
    ]
    family = [
        va + m.start()
        for m in re.finditer(
            rb"(?s)\x49\x85\x55\x68\x75.\x80\x7a\x05\x02\x75.\x45\x8b\x9c\x85\x00\x00\x06\x00", c
        )
    ]
    # The first spread-copy match is the body. The second is a variant that takes no object.
    if len(spread) != 2 or len(into) != 1 or len(family) != 7:
        raise AotFormatError(
            f"copy helpers: {len(spread)} spread-copy, {len(into)} copy-into and {len(family)}"
            " family matches, want 2, 1 and 7"
        )
    return {spread[0], into[0], *family}


_TRAMP_LOADS = (b"\x49\x8b\x40", b"\x49\x8b\x48", b"\x49\x8b\x50", b"\x49\x8b\x70", b"\x49\x8b\x78")
_TRAMP_LOADS += (b"\x4d\x8b\x40", b"\x4d\x8b\x48", b"\x4d\x8b\x50", b"\x4d\x8b\x60")


def _async_bodies(image: Image, code: Code) -> dict[int, dict[str, tuple]]:
    """Async trampolines: a closure entry that unpacks its record into registers, sets r12 to the
    body and jumps to the async runtime. Maps each body to its starting register -> capture."""
    c, va = code.bytes, code.va
    table, count = function_table(image)
    out = {}
    for fid in range(count):
        entry = image.u64(table + 8 * fid)
        if (entry >> 32) & 0x7FFFFF != fid:
            continue
        start = va + (entry & 0xFFFFFFFF)
        if c[start - va : start - va + 4] != b"\x55\x48\x89\xe5":
            continue
        if c[start - va + 8 : start - va + 11] not in _TRAMP_LOADS:
            continue
        regs: dict[str, int | None] = {}
        body = None
        for ins in code.disasm(start, 120):
            mn, ops = ins.mnemonic, ins.op_str
            mm = re.fullmatch(r"(\w+), qword ptr \[r8 \+ (0x[0-9a-f]+)\]", ops)
            if mn == "mov" and mm:
                regs[mm.group(1)] = int(mm.group(2), 16)
                continue
            mm = re.fullmatch(r"(\w+), (\w+)", ops)
            if mn == "mov" and mm:
                regs[mm.group(1)] = regs.get(mm.group(2))
                continue
            if mn == "xchg" and mm:
                a, b = mm.group(1), mm.group(2)
                regs[a], regs[b] = regs.get(b), regs.get(a)
                continue
            mm = re.fullmatch(r"r12, \[rip \+ (0x[0-9a-f]+|\d+)\]", ops)
            if mn == "lea" and mm:
                body = ins.address + ins.size + int(mm.group(1), 0)
                continue
            if mn in ("jmp", "ret", "call"):
                break
        caps = {r: ("cap", (start, o)) for r, o in regs.items() if o is not None and r != "r12"}
        if body and caps:
            out[body] = caps
    return out


def _module_strings(code: Code, loadreg: dict[int, str]) -> dict[int, tuple[str, int]]:
    """Module slots written with a string constant right after its load. A slot written with two
    different constants is dropped."""
    c, va = code.bytes, code.va
    out: dict[int, tuple[str, int]] = {}
    bad = set()
    for m in re.finditer(
        rb"(?s)(?=(\x41)?([\xb8-\xbf])(....)\xe8(....)([\x49\x4d])\x89([\x85-\xbd])(....))", c
    ):
        r = (m.group(2)[0] - 0xB8) + (8 if m.group(1) else 0)
        call = m.start() + (6 if m.group(1) else 5)
        target = va + call + 5 + int.from_bytes(m.group(4), "little", signed=True)
        if loadreg.get(target) != REG64[r]:
            continue
        modrm = m.group(6)[0]
        if (
            modrm & 7 != 5
            or modrm >> 6 != 2
            or ((modrm >> 3) & 7) + (8 if m.group(5)[0] & 4 else 0) != r
        ):
            continue
        disp = int.from_bytes(m.group(7), "little", signed=True)
        value = ("str", int.from_bytes(m.group(3), "little"))
        if disp in out and out[disp] != value:
            bad.add(disp)
        out[disp] = value
    for disp in bad:
        out.pop(disp)
    return out


def require_all(h: Helpers) -> None:
    """Raise if a helper was not found. A missing helper would drop every value that flows
    through it, and the families would read the gap as removals."""
    missing = [f.name for f in fields(h) if not getattr(h, f.name)]
    if missing:
        raise AotFormatError(f"helpers not found: {', '.join(missing)}")
