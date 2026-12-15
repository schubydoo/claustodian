"""process.env reads of a native build, ported from the process-env rules of
scripts/extract-bundle.ts.

process.env is no string in the native build. It is a lazy global slot: the table base is
"mov R,[r13+T]", and the value is "mov R2,[R+INDEX*8]". If the value is not made yet, the code
calls a slow path with "mov eax,0x3000000|(INDEX+K)". T and K are learned from the code: a
release can move T (2.1.347 moved it from 0x3498 to 0x32a8). The process.env
slot is the one whose reads name the most env vars, far ahead of any other slot.

Four sources make the family:

1. Reads on the slot value. A property get names the variable: a site id in edi or r10, a
   per-record get stub, a record in esi or r10 for its own helper, or a by-value get with a
   string key. A forward walk over each function that loads the table follows the value through
   registers, stack slots, module variables and branches.
2. Parameter reads. A function that gets the slot value as an argument is walked again with
   that register marked.
3. Name readers. A function whose by-value get has the slot value as receiver and one of its
   own arguments as key. Each call site gives the name as a string constant. A function whose
   receiver is another argument is a two-argument reader, and the walk reads its calls too.
4. Text. The build still embeds Bun's own JavaScript. The JS regex reads it.
"""

from __future__ import annotations

import bisect
import collections
import re
import struct
from collections.abc import Iterator
from typing import Any

from .image import AotFormatError, Image
from .shapes import Code, Helpers, find_helpers, function_code, function_table, norm

ENV_NAME = re.compile(r"[A-Z][A-Z0-9_]+")
# The ENV_ACCESS patterns of scripts/extract-bundle.ts.
TEXT_READ = re.compile(
    rb"process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[\s*[\"'`]([A-Z][A-Z0-9_]+)[\"'`]"
)
# "mov R,[r13+T]; mov R2d,INDEX": a load from some r13 slot T, then an immediate.
LOAD_THEN_INDEX = re.compile(rb"(?s)[\x49\x4d]\x8b[\x85-\xbd](....)(?:\x41)?[\xb8-\xbf](....)")
SLOW_ID = re.compile(rb"(?s)\xb8(....)\xe8")
GET_STUB = re.compile(rb"(?s)(?=\x41\xba(....)\xe9(....))")
ESI_GET = re.compile(rb"(?s)\x49\x85\x45\x68\x0f\x85....\x4c\x8d\x04\x76")
R10_RECORD = re.compile(rb"(?s)\x41\x81\xfa\xff\xff\x00\x00\x0f\x87....\x49\x85\x45\x68")
CALL = re.compile(rb"(?s)(?=\xe8(....))")
JUMP = re.compile(rb"(?s)(?=\xe9(....))")
PROLOGUE = re.compile(rb"\x55\x48\x89\xe5")
BY_VALUE = b"\x49\x89\xf0\x49\x09\xc0"  # "mov r8,rsi; or r8,rax": a get with a value key
RDX_FROM_RAX = b"\x48\x89\xc2"
LAZY = 3  # top byte of a slow-path id
ARGS = ("rdi", "rsi", "rdx", "rcx", "r8", "r9")
CALLER_SAVED = ("rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11")
SAVED = frozenset({"rbx", "rbp", "r12", "r13", "r14", "r15", "rsp"})
STOPS = ("ret", "jmp", "hlt", "ud2", "int3")
READER_LIMIT = 160
READER_BYTES = 900
WALK_TAIL = 0x400
MIN_SLOT_NAMES = 50
SLOT_LEAD = 10

SLOT_VALUE = re.compile(r"(\w+), (?:qword ptr )?\[(\w+) \+ (\w+)\*8\]")
DEREF = re.compile(r"(\w+), qword ptr \[(\w+)\]")
MODULE_STORE = re.compile(r"qword ptr \[r13 ([-+]) (0x[0-9a-f]+)\], (\w+)")
# A register or immediate store to [r13+d]: REX.B set, mod 10 and r/m 101 (r13, disp32).
MODULE_WRITE = re.compile(
    rb"(?s)[\x41\x45\x49\x4d][\x89\xc7][\x85\x8d\x95\x9d\xa5\xad\xb5\xbd](....)"
)
MODULE_LOAD = re.compile(r"(\w+), qword ptr \[r13 ([-+]) (0x[0-9a-f]+)\]")
IMMEDIATE = re.compile(r"(\w+), (0x[0-9a-f]+|\d+)")
STACK_STORE = re.compile(r"qword ptr (\[r[bs]p[^\]]*\]), (\w+)")
STACK_LOAD = re.compile(r"(\w+), qword ptr (\[r[bs]p[^\]]*\])")
REGISTER_MOVE = re.compile(r"(\w+), (\w+)")
WRITTEN = re.compile(r"(\w+),")
RSP_ADJUST = re.compile(r"rsp, (0x[0-9a-f]+|\d+)")
RSP_LOAD = re.compile(r"(\w+), qword ptr \[rsp(?: \+ (0x[0-9a-f]+|\d+))?\]")
R11_WRITES = (
    "mov",
    "and",
    "or",
    "movzx",
    "add",
    "sub",
    "shl",
    "shr",
    "sar",
    "xor",
    "inc",
    "dec",
    "lea",
)

Value = tuple


class ProcessEnvError(ValueError):
    pass


class ProcessEnv:
    def __init__(
        self, image: Image, code: Code | None = None, helpers: Helpers | None = None
    ) -> None:
        self.image = image
        self.code = code or Code(image)
        self.h = helpers or find_helpers(image, self.code)
        c, va = self.code.bytes, self.code.va
        self.c, self.va = c, va
        self._site_table()
        stub_targets: collections.Counter = collections.Counter()
        stubs = []
        for m in GET_STUB.finditer(c):
            target = va + m.start() + 11 + struct.unpack("<i", m.group(2))[0]
            stubs.append((va + m.start(), struct.unpack("<I", m.group(1))[0], target))
            stub_targets[target] += 1
        # Per-record get stubs jump to the two get slow paths, the two most common stub targets.
        get_paths = {t for t, _n in stub_targets.most_common(2)}
        self.stubs = {a: r for a, r, t in stubs if t in get_paths}
        self.esi_get = {va + m.start() for m in ESI_GET.finditer(c)}
        self.r10_record = {va + m.start() for m in R10_RECORD.finditer(c)}
        self._table_patterns(self._lazy_table())
        self.slots = {struct.unpack("<I", m.group(1))[0] for m in self.index_after_load.finditer(c)}
        self.k = self._slow_offset()
        _, count = function_table(image)
        table = {a for a in (function_code(image, self.code, i) for i in range(count)) if a}
        calls = {va + m.start() + 5 + struct.unpack("<i", m.group(1))[0] for m in CALL.finditer(c)}
        calls = {x for x in calls if va <= x < va + len(c)}
        jumps = {va + m.start() + 5 + struct.unpack("<i", m.group(1))[0] for m in JUMP.finditer(c)}
        # A tail-jump target right after ret, hlt or int3 is a function start.
        self.entries = (
            table
            | calls
            | {x for x in jumps if va < x < va + len(c) and c[x - va - 1] in (0xC3, 0xF4, 0xCC)}
        )
        self.anchors = sorted(self.entries | {va + m.start() for m in PROLOGUE.finditer(c)})
        self.reader_starts = (
            table
            | calls
            | {
                va + m.start() + 1
                for m in self.after_stop.finditer(c)
                if self.code.decodes(va + m.start() + 1)
            }
        )
        self.call_sites = [
            (va + m.start(), va + m.start() + 5 + struct.unpack("<i", m.group(1))[0])
            for m in CALL.finditer(c)
        ]
        # return f ? read("A") : read("B") can compile each arm to a tail jump into the reader.
        self.jump_sites = [
            (va + m.start(), va + m.start() + 5 + struct.unpack("<i", m.group(1))[0])
            for m in JUMP.finditer(c)
        ]
        self._pure: dict[int, bool] = {}
        self.strings = self._string_vars()
        self._var_sites: set[int] = set()

    # --- decoding ---

    def _site_table(self) -> None:
        """Property sites: a site id is an address in a run-time table that the subheader sizes.
        The file holds one u16 record index per site (0xffff: a u32 follows)."""
        img = self.image
        f = [img.u32(img.subheader + k) for k in (0xC, 0x10, 0x14, 0x18)]
        x = (
            ((((f[0] * 4 + 0x60004) & 0x7FFFFFFF8) + 0x3FF8 + f[1] * 0x18) & 0x7FFFFFC000)
            + 0x3FF0
            + f[2] * 0x10
            + ((f[3] + 0x3FFF) & 0x1FFFFC000)
        )
        self.site_base = x & 0xFFFFFFC000
        self.site_file = img.header + img.u32(img.header + 0xF0)
        self.site_count = img.u32(img.header + 0xF4) // 2

    def site(self, v: int) -> str | None:
        if not self.site_base <= v < self.site_base + 2 * self.site_count:
            return None
        at = self.site_file + v - self.site_base
        r = struct.unpack_from("<H", self.image.data, at)[0]
        if r == 0xFFFF:
            r = struct.unpack_from("<I", self.image.data, at + 2)[0]
        return self.record(r)

    def record(self, r: int) -> str | None:
        if not 0 < r < self.image.record_count:
            return None
        try:
            return self.image.record(r)
        except AotFormatError:
            return None

    def constant(self, i: int) -> str | None:
        if not 0 <= i < self.image.constant_count:
            return None
        try:
            return self.image.constant(i).text
        except AotFormatError:
            return None

    def _head(self, t: int, n: int) -> bytes:
        return self.c[t - self.va : t - self.va + n]

    def _lazy_table(self) -> int:
        """T, the r13 slot whose index loads are most often followed by a lazy slow-path id."""
        t: collections.Counter = collections.Counter()
        for m in LOAD_THEN_INDEX.finditer(self.c):
            s = SLOW_ID.search(self.c[m.end() : m.end() + 60])
            if s and struct.unpack("<I", s.group(1))[0] >> 24 == LAZY:
                t[struct.unpack("<I", m.group(1))[0]] += 1
        if not t:
            raise ProcessEnvError("no lazy slot load has a slow-path id")
        return t.most_common(1)[0][0]

    def _table_patterns(self, slot: int) -> None:
        """The patterns that name the lazy global table slot."""
        d = re.escape(struct.pack("<I", slot))
        self.table_load = re.compile(rb"[\x49\x4d]\x8b[\x85-\xbd]" + d)
        self.index_after_load = re.compile(
            rb"(?s)[\x49\x4d]\x8b[\x85-\xbd]" + d + rb"(?:\x41)?[\xb8-\xbf](....)"
        )
        self.after_stop = re.compile(
            rb"[\xc3\xf4\xcc](?=(?:\x41?[\x50-\x57]){1,4}|[\x48\x49\x4c\x4d]\x8b[\x05-\x3d\x45-\x7d\x85-\xbd]"
            + d
            + rb")"
        )
        self.table_reg = re.compile(rf"(\w+), qword ptr \[r13 \+ {slot:#x}\]")

    def _slow_offset(self) -> int:
        """K, from the most common pairing of a slot index load and its slow-path id."""
        k: collections.Counter = collections.Counter()
        for m in self.index_after_load.finditer(self.c):
            slot = struct.unpack("<I", m.group(1))[0]
            s = SLOW_ID.search(self.c[m.end() : m.end() + 60])
            if s:
                v = struct.unpack("<I", s.group(1))[0]
                if v >> 24 == LAZY:
                    k[(v & 0xFFFFFF) - slot] += 1
        if not k:
            raise ProcessEnvError("no lazy slot load has a slow-path id")
        return k.most_common(1)[0][0]

    def _disasm(self, start: int, end: int) -> Iterator[Any]:
        """Linear decode. A byte that does not decode is skipped."""
        p = start
        while p < end:
            q = p
            for ins in self.code.disasm(p, end - p):
                q = ins.address + ins.size
                yield ins
            p = q + 1 if q == p or q < end else end

    # --- name readers ---

    def _reader_events(self) -> dict[int, list[tuple]]:
        """Function -> its by-value gets, in order: ("env", slot, key) or ("p", receiver, key),
        where key and receiver are argument registers."""
        events: dict[int, list[tuple]] = {}
        for a in sorted(self.reader_starts):
            reg: dict[str, Any] = {r: ("p", r) for r in ARGS}
            stack: list = []
            prologue, depth, far = True, 0, a
            for n, i in enumerate(self.code.disasm(a, READER_BYTES)):
                if n > READER_LIMIT:
                    break
                mn, o = i.mnemonic, i.op_str
                if mn.startswith("j") and o.startswith("0x"):
                    far = max(far, int(o, 16))
                if mn in ("hlt", "int3", "ud2"):
                    break
                if mn in ("ret", "jmp"):
                    if i.address >= far:
                        break
                    reg, depth = {}, 0
                    continue
                if mn == "push":
                    if prologue:
                        stack.append(reg.get(norm(o)))
                    else:
                        depth += 1
                    continue
                prologue = False
                if mn == "pop":
                    depth -= depth > 0
                    reg.pop(norm(o), None)
                    continue
                m = RSP_ADJUST.fullmatch(o)
                if m and mn in ("sub", "add"):
                    v = int(m.group(1), 0) // 8
                    depth += v if mn == "sub" else -v
                    continue
                m = RSP_LOAD.fullmatch(o)
                if mn == "mov" and m:
                    k = int(m.group(2) or "0", 0) // 8 - depth
                    reg[norm(m.group(1))] = stack[-1 - k] if 0 <= k < len(stack) else None
                    continue
                m = self.table_reg.fullmatch(o)
                if mn == "mov" and m:
                    reg[norm(m.group(1))] = ("T",)
                    continue
                m = IMMEDIATE.fullmatch(o)
                if mn == "mov" and m:
                    reg[norm(m.group(1))] = ("imm", int(m.group(2), 0))
                    continue
                m = SLOT_VALUE.fullmatch(o)
                if (
                    mn == "mov"
                    and m
                    and o.startswith(m.group(1) + ", qword")
                    and reg.get(m.group(2)) == ("T",)
                ):
                    x = reg.get(norm(m.group(3)))
                    reg[norm(m.group(1))] = ("env", x[1]) if x and x[0] == "imm" else None
                    continue
                m = REGISTER_MOVE.fullmatch(o)
                if mn == "mov" and m:
                    reg[norm(m.group(1))] = reg.get(norm(m.group(2)))
                    continue
                if mn == "call":
                    t = int(o, 16) if o.startswith("0x") else None
                    if t is not None and self._head(t, 6) == BY_VALUE:
                        k_, r_ = reg.get("rsi"), reg.get("rax")
                        if (
                            k_
                            and k_[0] == "p"
                            and r_
                            and (r_[0] == "env" or (r_[0] == "p" and r_ != k_))
                        ):
                            events.setdefault(a, []).append((r_[0], r_[1], k_[1]))
                        reg.pop("rax", None)
                        continue
                    x = reg.get("rax")
                    if x and x[0] == "imm" and x[1] >> 24 == LAZY:
                        reg["rax"] = ("env", (x[1] & 0xFFFFFF) - self.k)
                        continue
                    for r in CALLER_SAVED:
                        reg.pop(r, None)
                    continue
                m = WRITTEN.match(o)
                if m and mn not in ("cmp", "test"):
                    reg.pop(norm(m.group(1)), None)
        return events

    @staticmethod
    def readers(
        events: dict[int, list[tuple]], slot: int
    ) -> tuple[dict[int, str], dict[int, tuple[str, str]]]:
        """(readers on the slot: function -> key register, two-argument readers: function ->
        (receiver register, key register)). A get on the slot wins over an argument receiver."""
        on_slot: dict[int, str] = {}
        two: dict[int, tuple[str, str]] = {}
        for a, evs in events.items():
            for kind, receiver, key in evs:
                if kind == "env":
                    if receiver == slot:
                        on_slot[a] = key
                        two.pop(a, None)
                        break
                    continue
                if a not in two:
                    two[a] = (receiver, key)
        return on_slot, two

    def _call_names(self, on_slot: dict[int, str]) -> set[str]:
        """The string constant in each reader call's (or tail jump's) key register."""
        names: set[str] = set()
        loadreg = self.h.loadreg
        for a, target in self.call_sites + self.jump_sites:
            if target not in on_slot:
                continue
            key = on_slot[target]
            for back in range(5, 48):
                ins = list(self.code.disasm(a - back, back + 5))
                if not ins or ins[-1].address != a or sum(i.size for i in ins) != back + 5:
                    continue
                r: dict[str, Any] = {}
                for i in ins[:-1]:
                    o = i.op_str
                    m = IMMEDIATE.fullmatch(o)
                    if i.mnemonic == "mov" and m:
                        r[norm(m.group(1))] = ("imm", int(m.group(2), 0))
                        continue
                    m = MODULE_LOAD.fullmatch(o)
                    if i.mnemonic == "mov" and m:
                        d = int(m.group(3), 16) * (-1 if m.group(2) == "-" else 1)
                        r[norm(m.group(1))] = (
                            ("str", self.strings[d]) if d in self.strings else None
                        )
                        continue
                    if i.mnemonic == "call" and o.startswith("0x") and int(o, 16) in loadreg:
                        lr = loadreg[int(o, 16)]
                        e = r.get(lr)
                        r[lr] = ("str", self.constant(e[1])) if e and e[0] == "imm" else None
                        continue
                    m = REGISTER_MOVE.fullmatch(o)
                    if i.mnemonic == "mov" and m:
                        r[norm(m.group(1))] = r.get(norm(m.group(2)))
                        continue
                    m = WRITTEN.match(o)
                    if m and i.mnemonic not in ("cmp", "test"):
                        r.pop(norm(m.group(1)), None)
                    if i.mnemonic == "call":
                        r = {}
                v = r.get(key)
                if v and v[0] == "str" and v[1]:
                    names.add(v[1])
                    break
        return names

    # --- the walk ---

    def _pure_call(self, t: int) -> bool:
        """A leaf helper that writes only r11 and flags. The call keeps every other register."""
        if t in self._pure:
            return self._pure[t]
        ok, far = False, t
        for n, ins in enumerate(self.code.disasm(t, 400)):
            if n >= 60:
                ok = False
                break
            mn = ins.mnemonic
            if mn == "ret":
                ok = True
                if ins.address >= far:
                    break
                continue
            if mn.startswith("j"):
                if not ins.op_str.startswith("0x"):
                    ok = False
                    break
                far = max(far, int(ins.op_str, 16))
                continue
            if mn in ("cmp", "test"):
                continue
            m = WRITTEN.match(ins.op_str)
            if mn in R11_WRITES and (
                (m and norm(m.group(1)) == "r11") or norm(ins.op_str) == "r11"
            ):
                continue
            if mn in ("int3", "nop"):
                break
            ok = False
            break
        self._pure[t] = ok
        return ok

    def _keep(self, r: str, v: Any) -> bool:
        return r in SAVED or bool(v and v[0] == "imm" and v[1] in self.slots)

    def _slow_slot(self, a: int, r: str) -> int | None:
        """The slot of a value whose index is unknown: "test R,R; je SLOW", and SLOW starts with
        "mov eax,0x3000000|id"."""
        ins = list(self.code.disasm(a, 16))[:2]
        if (
            len(ins) < 2
            or ins[0].mnemonic != "test"
            or [norm(x) for x in ins[0].op_str.split(", ")] != [r, r]
            or ins[1].mnemonic != "je"
        ):
            return None
        t = int(ins[1].op_str, 16)
        j = next(iter(self.code.disasm(t, 5)), None)
        if j is not None and j.mnemonic == "mov" and j.op_str.startswith("eax, 0x"):
            v = int(j.op_str[5:], 16)
            if v >> 24 == LAZY:
                return (v & 0xFFFFFF) - self.k
        return None

    def _string_vars(self) -> dict[int, str]:
        """Module variables that hold one string constant: "mov REG,i; call LOADREG; mov
        [r13+d],REG", and no other write to [r13+d]. A JS `var X="NAME"` compiles to this."""
        writes: collections.Counter = collections.Counter(
            struct.unpack("<i", m.group(1))[0] for m in MODULE_WRITE.finditer(self.c)
        )
        found: dict[int, str | None] = {}  # one write, so one constant per variable
        for a, t in self.call_sites:
            r = self.h.loadreg.get(t)
            if r is None or not MODULE_WRITE.match(self.c, a + 5 - self.va):
                continue
            nxt = next(iter(self.code.disasm(a + 5, 8)), None)
            m = MODULE_STORE.fullmatch(nxt.op_str) if nxt and nxt.mnemonic == "mov" else None
            if not m or norm(m.group(3)) != r:
                continue
            i = self._loaded_index(a, r)
            if i is None:
                continue
            d = int(m.group(2), 16) * (-1 if m.group(1) == "-" else 1)
            found[d] = self.constant(i)
        return {d: n for d, n in found.items() if n and writes[d] == 1}

    def _loaded_index(self, a: int, r: str) -> int | None:
        """The constant index that "mov REG,i" right before the call at a puts in r."""
        for back in (5, 6):
            ins = list(self.code.disasm(a - back, back))
            if len(ins) == 1 and ins[0].mnemonic == "mov":
                m = IMMEDIATE.fullmatch(ins[0].op_str)
                if m and norm(m.group(1)) == r:
                    return int(m.group(2), 0)
        return None

    def _module_stores(self, d: int) -> int:
        return len(
            re.findall(rb"[\x49\x4d]\x89[\x85-\xbd]" + re.escape(struct.pack("<i", d)), self.c)
        )

    def _walk(
        self, groups: dict[int, list[int]], step: int, init: dict, two: dict, state: dict
    ) -> tuple[dict, dict]:
        """One pass over the functions in groups: start -> the addresses up to which to walk.
        step 1 learns the module variables that hold a slot value, step 2 reads with them, and
        step 3 walks the callees with their argument registers marked. Returns the reads
        (receiver -> name -> sites) and the calls that take a slot value (value, register ->
        targets)."""
        msl, mbad, mseen = state["msl"], state["mbad"], state["mseen"]
        reads: dict = collections.defaultdict(lambda: collections.defaultdict(list))
        args: dict = collections.defaultdict(collections.Counter)
        for st in sorted(groups):
            last = max(groups[st])
            # A read can come long after the last table load, from a saved register: walk to the
            # function's end. The ret rule below still stops at the first return after last.
            fend = self._function_end(st)
            end = max(fend or 0, last) + WALK_TAIL
            reg: dict[str, Any] = dict(init.get(st, {})) if step == 3 else {}
            slot: dict[str, Any] = {}
            if st in self.entries:
                reg.setdefault("rdi", ("param", st))
            pend: dict[int, dict] = {}
            dead = False
            for ins in self._disasm(st, end):
                mn, ops = ins.mnemonic, ins.op_str
                if ins.address in pend:
                    pv = pend.pop(ins.address)
                    # Only a block that fall-through cannot reach takes the state of its branches.
                    if dead:
                        reg.update({r: v for r, v in pv.items() if v is not None})
                dead = mn in STOPS
                if (
                    mn.startswith("j")
                    and ops.startswith("0x")
                    and ins.address < int(ops, 16) <= end
                ):
                    cur = {r: v for r, v in reg.items() if v and v[0] in ("lg", "lga", "T")}
                    tg = int(ops, 16)
                    if tg not in pend:
                        pend[tg] = cur
                    else:
                        pend[tg] = {
                            r: (v if cur.get(r) == v else None) for r, v in pend[tg].items()
                        }
                if (
                    mn in ("ret", "hlt")
                    and ins.address > last
                    and not any(x > ins.address and any(v for v in pend[x].values()) for x in pend)
                ):
                    break
                if (
                    mn == "jmp"
                    and ops.startswith("0x")
                    and int(ops, 16) in self.entries
                    and int(ops, 16) not in self.stubs
                ):
                    # A tail call passes its arguments like a call.
                    for r in ARGS:
                        v = reg.get(r)
                        if v and v[0] in ("lg", "lgid"):
                            args[(v, r)][int(ops, 16)] += 1
                if mn in STOPS:
                    for r in list(reg):
                        if not self._keep(r, reg[r]):
                            reg.pop(r)
                    continue
                m = self.table_reg.fullmatch(ops)
                if mn == "mov" and m:
                    reg[norm(m.group(1))] = ("T",)
                    continue
                if mn in ("mov", "lea"):
                    m = SLOT_VALUE.fullmatch(ops)
                    if (
                        m
                        and reg.get(m.group(2)) == ("T",)
                        and (reg.get(norm(m.group(3))) or ("",))[0] == "imm"
                    ):
                        reg[norm(m.group(1))] = (
                            "lg" if mn == "mov" else "lga",
                            reg[norm(m.group(3))][1],
                        )
                        continue
                    if m and mn == "mov" and reg.get(m.group(2)) == ("T",):
                        s = self._slow_slot(ins.address + ins.size, norm(m.group(1)))
                        if s is not None:
                            reg[norm(m.group(1))] = ("lg", s)
                            continue
                    m = DEREF.fullmatch(ops)
                    if mn == "mov" and m and (reg.get(norm(m.group(2))) or ("",))[0] == "lga":
                        reg[norm(m.group(1))] = ("lg", reg[norm(m.group(2))][1])
                        continue
                if mn == "mov":
                    m = MODULE_STORE.fullmatch(ops)
                    if m:
                        d = int(m.group(2), 16) * (-1 if m.group(1) == "-" else 1)
                        v = reg.get(norm(m.group(3)))
                        if step == 1:
                            state["obs"][ins.address].append((d, v))
                        continue
                    m = MODULE_LOAD.fullmatch(ops)
                    if m:
                        d = int(m.group(3), 16) * (-1 if m.group(2) == "-" else 1)
                        if d in self.strings:
                            reg[norm(m.group(1))] = ("str", self.strings[d], "var")
                        else:
                            reg[norm(m.group(1))] = (
                                msl.get(d) if step == 2 and d not in mbad else None
                            )
                        continue
                    m = IMMEDIATE.fullmatch(ops)
                    if m:
                        reg[norm(m.group(1))] = ("imm", int(m.group(2), 0))
                        continue
                    m = STACK_STORE.fullmatch(ops)
                    if m:
                        slot[m.group(1)] = reg.get(norm(m.group(2)))
                        continue
                    m = STACK_LOAD.fullmatch(ops)
                    if m:
                        reg[norm(m.group(1))] = slot.get(m.group(2))
                        continue
                    m = REGISTER_MOVE.fullmatch(ops)
                    if m:
                        reg[norm(m.group(1))] = reg.get(norm(m.group(2)))
                        continue
                if mn == "call" and ops.startswith("0x") and self._pure_call(int(ops, 16)):
                    continue
                if mn == "call" and ops.startswith("0x"):
                    self._call(int(ops, 16), ins.address, reg, reads, args, two)
                    continue
                if mn == "xchg":
                    a_, b_ = (norm(x) for x in ops.split(", "))
                    reg[a_], reg[b_] = reg.get(b_), reg.get(a_)
                    continue
                m = WRITTEN.match(ops)
                if m and mn not in ("cmp", "test"):
                    reg.pop(norm(m.group(1)), None)
                if mn == "pop" and norm(ops) not in SAVED:
                    reg.pop(norm(ops), None)
        if step == 1:
            # Walks overlap past a function's end, so one store can be seen more than once. Count
            # each store once, and only when every visit saw the same value.
            for seen in state["obs"].values():
                d = seen[0][0]
                mseen[d] += 1
                values = {v for _d, v in seen}
                v = values.pop() if len(values) == 1 else None
                if v and v[0] in ("lg", "lgid"):
                    if d in msl and msl[d] != v:
                        mbad.add(d)
                    msl.setdefault(d, v)
                else:
                    mbad.add(d)
            for d in list(msl):
                if d in mbad or self._module_stores(d) != mseen[d]:
                    mbad.add(d)
        return reads, args

    def _call(self, t: int, at: int, reg: dict, reads: dict, args: dict, two: dict) -> None:
        def g(r: str) -> tuple:
            return reg.get(r) or ("", None)

        if t in self.h.loadreg:
            lr = self.h.loadreg[t]
            e = g(lr)
            reg[lr] = ("str", self.constant(e[1])) if e[0] == "imm" else None
            return
        ea = g("rax")
        if ea[0] == "imm" and ea[1] >> 24 == LAZY:
            # The slow path returns the slot value.
            reg["rax"] = ("lg", (ea[1] & 0xFFFFFF) - self.k)
            for r in list(reg):
                if not self._keep(r, reg[r]) and r != "rax":
                    reg.pop(r)
            return
        name = recv = None
        key: tuple = ()
        lazy = ("lg", "lgid")
        if t in self.stubs:
            name = self.record(self.stubs[t])
            recv = ea if ea[0] in lazy else None
        elif g("rdi")[0] == "imm" and self.site(g("rdi")[1]):
            name = self.site(g("rdi")[1])
            src = ea if self._head(t, 3) == RDX_FROM_RAX else g("rdx")
            recv = src if src[0] in lazy else None
        elif g("r10")[0] == "imm" and self.site(g("r10")[1]) and ea[0] in lazy:
            name, recv = self.site(g("r10")[1]), ea
        elif (
            t in self.r10_record
            and g("r10")[0] == "imm"
            and ea[0] in lazy
            and g("r10")[1] not in self.slots
            and self.record(g("r10")[1])
        ):
            name, recv = self.record(g("r10")[1]), ea
        elif (
            t in self.esi_get
            and g("rsi")[0] == "imm"
            and ea[0] in lazy
            and self.record(g("rsi")[1])
            and g("rsi")[1] > 0x100
            and g("rsi")[1] not in self.slots
        ):
            name, recv = self.record(g("rsi")[1]), ea
        elif g("rsi")[0] == "str" and ea[0] in lazy and self._head(t, 6) == BY_VALUE:
            name, recv, key = g("rsi")[1], ea, g("rsi")
        if not name and t in two:
            rr, kr = two[t]
            if g(rr)[0] == "lg" and g(kr)[0] == "str" and g(kr)[1]:
                name, recv, key = g(kr)[1], g(rr), g(kr)
        if name and recv:
            reads[recv][name].append(at)
            if len(key) == 3:
                self._var_sites.add(at)
        else:
            for r in ARGS:
                if g(r)[0] in lazy:
                    args[(g(r), r)][t] += 1
        is_get = self._head(t, 6) == BY_VALUE or (
            g("rdi")[0] == "imm" and self.site(g("rdi")[1]) is not None
        )
        if not (ea[0] == "imm" and ea[1] in self.slots):
            reg.pop("rax", None)
        for r in ("rdi", "rsi", "r10", "rdx"):
            v = reg.get(r)
            if v and v[0] in ("imm", "str") and not (v[0] == "imm" and v[1] in self.slots):
                reg.pop(r)
        if not is_get:
            for r in list(reg):
                if not self._keep(r, reg[r]):
                    reg.pop(r)

    # --- the family ---

    def _by_slot(self, reads: dict) -> dict[int, set[str]]:
        out: dict[int, set[str]] = collections.defaultdict(set)
        for (kind, v), names in reads.items():
            out[v if kind == "lg" else v - self.k] |= set(names)
        return out

    def _pick_slot(self, by_slot: dict[int, set[str]]) -> int:
        ranked = sorted(
            ((sum(1 for n in v if ENV_NAME.fullmatch(n)), s) for s, v in by_slot.items()),
            reverse=True,
        )
        if not ranked or ranked[0][0] < MIN_SLOT_NAMES:
            raise ProcessEnvError(f"no lazy slot reads {MIN_SLOT_NAMES} env names: {ranked[:3]}")
        if len(ranked) > 1 and ranked[0][0] < SLOT_LEAD * ranked[1][0]:
            raise ProcessEnvError(f"two lazy slots read many env names: {ranked[:2]}")
        return ranked[0][1]

    def text_names(self) -> set[str]:
        return {(m.group(1) or m.group(2)).decode() for m in TEXT_READ.finditer(self.image.data)}

    def _function_end(self, st: int) -> int | None:
        """The next function start after st, when st is one."""
        k = bisect.bisect_right(self.anchors, st)
        if 0 < k < len(self.anchors) and self.anchors[k - 1] == st:
            return self.anchors[k]
        return None

    def split(self) -> tuple[list[str], list[str]]:
        """The names that sources 1 and 4 read, and the names that only sources 2 and 3 read, or a
        two-argument reader.
        The JS lane ranks these apart: a direct read outranks the env registry, and a read
        through a parameter or a name reader does not."""
        groups: dict[int, list[int]] = collections.defaultdict(list)
        for m in self.table_load.finditer(self.c):
            a = self.va + m.start()
            k = bisect.bisect_right(self.anchors, a) - 1
            groups[self.anchors[k] if k >= 0 else a - 0x800].append(a)
        state: dict = {
            "msl": {},
            "mbad": set(),
            "mseen": collections.Counter(),
            "obs": collections.defaultdict(list),
        }
        self._walk(groups, 1, {}, {}, state)
        # A function can read a slot value from a module variable without loading the table.
        for d in state["msl"]:
            if d in state["mbad"]:
                continue
            load = re.compile(rb"[\x49\x4d]\x8b[\x85-\xbd]" + re.escape(struct.pack("<i", d)))
            for m in load.finditer(self.c):
                a = self.va + m.start()
                k = bisect.bisect_right(self.anchors, a) - 1
                groups[self.anchors[k] if k >= 0 else a - 0x800].append(a)
        events = self._reader_events()
        first, _ = self._walk(groups, 2, {}, {}, state)
        slot = self._pick_slot(self._by_slot(first))
        on_slot, two = self.readers(events, slot)
        reads, args = self._walk(groups, 2, {}, two, state)
        init: dict[int, dict[str, Any]] = {}
        for (v, r), targets in args.items():
            # Only the process.env value: a callee can get another slot in the same register.
            if v != ("lg", slot):
                continue
            for t in targets:
                k = bisect.bisect_right(self.anchors, t) - 1
                if k >= 0 and self.anchors[k] == t and r in ARGS:
                    init.setdefault(t, {})[r] = v
        callees = {
            st: [
                self.anchors[min(bisect.bisect_right(self.anchors, st), len(self.anchors) - 1)] - 1
            ]
            for st in init
        }
        param, _ = self._walk(callees, 3, init, two, state)
        # The first walk does not follow the two-argument readers, so its reads are direct. A
        # read keyed by a string variable is not: the JS lane finds it after the env registry.
        sites: dict[str, list[int]] = collections.defaultdict(list)
        for (kind, v), d in first.items():
            if (v if kind == "lg" else v - self.k) == slot:
                for n, at in d.items():
                    sites[n] += at
        by_var = {n for n, at in sites.items() if all(a in self._var_sites for a in at)}
        direct = (self._by_slot(first)[slot] - by_var) | self.text_names()
        indirect = self._by_slot(reads)[slot]
        indirect |= {n for (_kind, v), d in param.items() if v == slot for n in d}
        indirect |= self._call_names(on_slot) | by_var
        direct = {n for n in direct if ENV_NAME.fullmatch(n)}
        indirect = {n for n in indirect if ENV_NAME.fullmatch(n)} - direct
        return sorted(direct), sorted(indirect)

    def names(self) -> list[str]:
        direct, indirect = self.split()
        return sorted(direct + indirect)
