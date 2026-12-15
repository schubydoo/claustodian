"""The object corpus of a Bun AOT build.

Every object literal is an allocation from a numbered template, and the template gives its keys
and slot offsets. Every array literal is a builder call, or a constant aggregate loaded through a
cell. The scan runs one linear value-tracking pass per function. For every object and array, it
records the values stored into it: string constants, nested objects and arrays, cells, closures
and immediates.

A value in the scan is a pair (kind, payload). to_json() encodes the values in the format that the
research scripts read, so that both outputs can be compared.
"""

from __future__ import annotations

import bisect
import collections
import re
import struct
from typing import Any

from .image import Image
from .shapes import REG64, Code, Helpers, find_helpers, function_code, norm
from .templates import KEY_SIZE, KEYS_AT, Templates

IMM = re.compile(r"0x[0-9a-f]+|\d+")
# Value kinds that carry an object, an array or a string. A merge keeps them over poorer values.
RICH = ("cap", "obj", "dobj", "cargs", "ret", "darr", "arr", "clo", "cell", "str", "agg", "call1")
CALLER_SAVED = ("rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11")
PUT_CLOBBERS = {"rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11", "r12"}
SAVE_ALL = bytes.fromhex("554889e551525657415041514152")
# A child-env rule counts "X.env = obj" as an env site.
ASSIGN_NAME = re.compile(r"^(?:env|[a-z][A-Za-z0-9]*Env)$")
MAX_UNION = 8
MAX_DEPTH = 4
SCAN_TAIL = 0x600


def values_equal(a: Any, b: Any, depth: int = 6) -> bool:
    """Value equality, cut off at a depth. Deep call trees compare as different, which only makes
    a harmless union."""
    if a is b:
        return True
    if type(a) is not type(b):
        return False
    if isinstance(a, tuple):
        if len(a) != len(b) or depth == 0:
            return False
        return all(values_equal(x, y, depth - 1) for x, y in zip(a, b, strict=True))
    return a == b


def arms(v: tuple) -> list:
    """The arms of a union (a call-shaped value with target 0). Any other value is one arm."""
    if v[0] == "cargs" and v[1][0] == 0 and isinstance(v[1][1], tuple):
        return list(v[1][1])
    return [v]


def merge(a_state: dict, b_state: dict, at: int = 0) -> dict:
    """Register states where two paths meet. Equal values stay. Two different rich values become
    a union, so readers follow both arms. Otherwise the rich value wins, or the first one."""
    out = {}
    for k in set(a_state) | set(b_state):
        a, b = a_state.get(k), b_state.get(k)
        rich_a = bool(a and a[0] in RICH)
        rich_b = bool(b and b[0] in RICH)
        if values_equal(a, b) or (rich_a and not rich_b):
            out[k] = a
        elif rich_b and not rich_a:
            out[k] = b
        elif rich_a and rich_b:
            union: list = []
            for v in arms(a) + arms(b):
                if not any(values_equal(v, w) for w in union):
                    union.append(v)
            out[k] = ("cargs", (0, tuple(union), at)) if len(union) <= MAX_UNION else a
        else:
            out[k] = a
    return out


def index_define_key(table_keys: tuple, r10: int):
    """The key that an index define writes. r10 is the byte offset of the key's entry in the
    receiver's shape descriptor, so the key is entry (r10 - KEYS_AT) / KEY_SIZE in table order.
    None if r10 names no entry."""
    if (r10 - KEYS_AT) % KEY_SIZE:
        return None
    i = (r10 - KEYS_AT) // KEY_SIZE
    return table_keys[i] if 0 <= i < len(table_keys) else None


def cell_strings(image: Image, cell: int) -> list | None:
    """The string elements of a constant array cell, or None if the cell is no such array. An
    element that is not a string constant is None."""
    sub = image.subheader
    at = sub + image.u32(sub + 0x214) + cell
    if not 0 <= at <= len(image.data) - 4:
        return None
    a = sub + image.u32(sub + 0x20C) + image.u32(at) * 8
    if not 0 <= a <= len(image.data) - 16:
        return None
    n, tag, n2, n3 = struct.unpack_from("<IIII", image.data, a)
    if not (tag == 0x48 and n == n2 == n3 and 0 < n < 100000) or a + 16 + 8 * n > len(image.data):
        return None
    out = []
    for k in range(n):
        v = image.u64(a + 16 + 8 * k)
        i = (v >> 3) - 1
        string = v and v & 7 == 0 and 0 <= i < image.constant_count
        out.append(image.constant(i).text if string else None)
    return out


def merge_ghosts(a_state: dict, b_state: dict) -> dict:
    """Values that a call dropped, where two paths meet: keep a value that one path has or that
    both paths agree on."""
    out = dict(a_state)
    for k, v in b_state.items():
        if k not in out:
            out[k] = v
        elif not values_equal(out[k], v):
            out.pop(k)
    return out


class Corpus:
    def __init__(self, image: Image) -> None:
        self.image = image
        self.code = Code(image)
        self.h: Helpers = find_helpers(image, self.code)
        templates = Templates(image)
        self.templates = {}
        for i in range(len(templates)):
            t = templates[i]
            if t.kind == 0:
                self.templates[i] = t
        self.objects: dict[int, list] = {}  # alloc site -> [template, {slot offset: value}]
        self.extra: dict[int, list] = {}  # alloc site -> [(name, value)] defined later
        self.arrays: dict[int, list] = {}
        self.darrays: dict[int, list] = {}
        self.cells: dict[int, int] = {}
        self.module_values: dict[int, tuple] = {}
        self.dynamic: dict[int, list] = {}  # dynamic objects: key -> [(name, value)]
        self.assigns: dict[int, tuple] = {}
        self.captures: dict[int, dict[int, list]] = {}
        # function start -> the objects it returns, by the value in rax at each ret
        self.returns: dict[int, list] = {}
        # The appends of the current pass, so that a rescan can undo them (see _scan).
        self._journal: list = []
        self._clobbers: dict[int, set | None] = {}
        self._builders: dict[int, tuple | None] = {}
        self._targets = set(self._call_targets())
        self._scan()

    # --- strings and cells ---

    def constant(self, i: int) -> str | None:
        return self.image.constant(i).text if 0 <= i < self.image.constant_count else None

    def record_name(self, r: int) -> str | None:
        return self.image.record(r) if 0 < r < self.image.record_count else None

    def cell_aggregate(self, cell: int) -> list | None:
        return cell_strings(self.image, cell)

    # --- what a call does to the registers ---

    def _saves_all(self, t: int) -> bool:
        """A runtime slow path: up to three "mov; jmp" hops to a stub that saves rcx, rdx, rsi,
        rdi, r8, r9 and r10 around the runtime call. Only rax, r10 and r11 change."""
        c, va = self.code.bytes, self.code.va
        p = t
        for _ in range(3):
            if c[p - va : p - va + len(SAVE_ALL)] == SAVE_ALL:
                return True
            xs = list(self.code.disasm(p, 16))[:2]
            if (
                len(xs) == 2
                and xs[0].mnemonic == "mov"
                and xs[1].mnemonic == "jmp"
                and xs[1].op_str.startswith("0x")
            ):
                p = int(xs[1].op_str, 16)
            else:
                return False
        return False

    def clobbers(self, t: int) -> set | None:
        """The registers that a call to t changes, or None if unknown (all caller-saved)."""
        if t in self._clobbers:
            return self._clobbers[t]
        if t in self.h.put:
            res: set | None = PUT_CLOBBERS
        elif self._saves_all(t):
            res = {"rax", "r10", "r11"}
        else:
            res = None
            written: set = set()
            for n, ins in enumerate(self.code.disasm(t, 200)):
                if n > 40:
                    break
                if ins.mnemonic == "ret":
                    res = written
                    break
                if (
                    ins.mnemonic == "jmp"
                    and ins.op_str.startswith("0x")
                    and int(ins.op_str, 16) in self.h.put
                ):
                    res = written | PUT_CLOBBERS
                    break
                if ins.mnemonic in ("call", "jmp"):
                    break
                m = re.match(r"(\w+),", ins.op_str)
                if m and ins.mnemonic not in ("cmp", "test"):
                    written.add(norm(m.group(1)))
                if ins.mnemonic == "pop":
                    written.add(norm(ins.op_str))
        self._clobbers[t] = res
        return res

    def array_builder(self, t: int) -> tuple | None:
        """An array literal builder: (register copies at entry, element registers), or None."""
        if t in self._builders:
            return self._builders[t]
        res = None
        copies: list = []
        elements: dict = {}
        n = None
        for k, ins in enumerate(self.code.disasm(t, 300)):
            if k > 40:
                break
            mn, ops = ins.mnemonic, ins.op_str
            if mn == "ret":
                if n is not None and len(elements) >= n:
                    res = (copies, [elements[o] for o in sorted(elements)][:n])
                break
            m = re.fullmatch(r"(r\w+|e\w+), (r\w+|e\w+)", ops)
            if mn == "mov" and m and n is None:
                copies.append((norm(m.group(1)), norm(m.group(2))))
            m = re.fullmatch(r"r11, (0x[0-9a-f]+)", ops)
            if mn == "movabs" and m:
                n = int(m.group(1), 16) & 0xFFFFFFFF
            m = re.fullmatch(r"qword ptr \[r9 \+ (0x[0-9a-f]+|\d+)\], (\w+)", ops)
            if mn == "mov" and m and n is not None and not IMM.fullmatch(m.group(2)):
                elements[int(m.group(1), 0)] = norm(m.group(2))
        self._builders[t] = res
        return res

    def stub_registers(self, start: int) -> tuple[int | None, dict[str, int]]:
        """The unpack stub right before a function: 4-byte "mov R,[r8+disp8]" instructions."""
        c, va = self.code.bytes, self.code.va
        out = {}
        p = start
        while p - 4 >= va:
            b = c[p - 4 - va : p - va]
            if b[0] in (0x49, 0x4D) and b[1] == 0x8B and (b[2] & 0xC7) == 0x40:
                out[REG64[((b[2] >> 3) & 7) + (8 if b[0] & 4 else 0)]] = b[3]
                p -= 4
            else:
                break
        return (p, out) if out else (None, {})

    # --- the scan ---

    def _groups(self) -> dict[int, list[int]]:
        """Every function that holds an allocation, a builder call or a cell load, keyed by the
        start of the function (the nearest prologue before the call)."""
        c, va, h = self.code.bytes, self.code.va, self.h
        calls = []
        for m in re.finditer(rb"(?s)(?=\xe8(....))", c):
            t = va + m.start() + 5 + int.from_bytes(m.group(1), "little", signed=True)
            if (
                t in h.alloc
                or t == h.cell_loader
                or t in h.push
                or t in h.spread
                or t in h.materializer
                or t in h.define
                or self.array_builder(t)
            ):
                calls.append(va + m.start())
        # "ret; push rbp" can also sit inside an instruction: in 2.1.347 the bytes c3 55 61 ff are
        # the offset of a call. A false anchor splits a function and drops its register values,
        # so the code after the push must decode as an instruction.
        anchors = sorted(
            {va + m.start() for m in re.finditer(rb"\x55\x48\x89\xe5", c)}
            | {
                va + m.start() + 1
                for m in re.finditer(rb"[\xc3\xf4]\x55", c)
                if len(list(self.code.disasm(va + m.start() + 1, 16))) >= 2
            }
        )
        groups = collections.defaultdict(list)
        for a in calls:
            k = bisect.bisect_right(anchors, a) - 1
            groups[anchors[k] if k >= 0 else a - 0x800].append(a)
        return groups

    def _call_targets(self) -> list[int]:
        """Every address that an e8 byte would call, sorted. A function that saves other
        registers before rbp, or that follows a call that does not return, starts no group, so its
        code scans with the function before it. An e8 byte can sit inside another instruction, so
        the scan uses only the targets that it decodes as an instruction (see _returned)."""
        va, c = self.code.va, self.code.bytes
        targets = set()
        for m in re.finditer(rb"(?s)(?=\xe8(....))", c):
            t = va + m.start() + 5 + int.from_bytes(m.group(1), "little", signed=True)
            if va <= t < va + len(c):
                targets.add(t)
        return sorted(targets)

    def _disasm_all(self, start: int, end: int):
        """Every instruction from start to end. Bytes that do not decode are skipped one by one."""
        p = start
        while p < end:
            q = p
            for ins in self.code.disasm(p, end - p):
                q = ins.address + ins.size
                yield ins
            p = q + 1 if q == p or q < end else end

    def _scan(self) -> None:
        groups = self._groups()
        queue = [(st, None) for st in sorted(groups)][::-1]
        while queue:
            start, seed = queue.pop()
            self._journal = []
            back = self._scan_group(start, max(groups[start]), seed)
            # A cold block after the body jumps back into it. The second pass merges the states
            # of those backward jumps in at their targets. It records everything again, so undo
            # the appends of the first pass. The second pass runs next, before any other group.
            if back and seed is None:
                self._undo_journal()
                queue.append((start, back))

    def _append(self, table: dict, key, value) -> None:
        """Append value to table[key], and journal the append."""
        if key in table:
            self._journal.append((table, key, len(table[key])))
        else:
            table[key] = []
            self._journal.append((table, key, None))
        table[key].append(value)

    def _capture(self, code: int, off: int, value) -> None:
        if code not in self.captures:
            self.captures[code] = {}
            self._journal.append((self.captures, code, None))
        self._append(self.captures[code], off, value)

    def _returned(self, start: int, v, entry: int | None = None) -> None:
        """Record an object that the function at start returns. The JS child-env rule follows
        the object literals that a called function returns, and their call arguments. A function
        that starts no group scans with the one before it, so the object also counts for entry:
        the last call target that the scan decoded as an instruction before the ret."""
        if not (v and v[0] in ("obj", "dobj", "cargs")):
            return
        for key in (start, entry) if entry and entry != start else (start,):
            if not any(values_equal(v, w) for w in self.returns.get(key, [])):
                self._append(self.returns, key, v)

    def _undo_journal(self) -> None:
        for table, key, n in reversed(self._journal):
            if n is None:
                table.pop(key, None)
            elif key in table:
                del table[key][n:]
        self._journal = []

    def _scan_group(self, start: int, last: int, seed: dict | None) -> dict:
        h = self.h
        reg: dict = {}
        slot: dict = {}
        ghost: dict = {}  # values that a call dropped, kept until the code writes the register
        pend: dict = {}
        pend_ghost: dict = {}
        back: dict = {}
        moved_from: dict = {}  # register -> the register it was copied from
        record_stores: dict = {}
        wb_end = 0
        prev_cmp = False
        prev_uncond = False
        depth = None
        stub, stub_regs = self.stub_registers(start)
        for r, o in stub_regs.items():
            reg[r] = ("cap", (stub, o))
        if start in h.bodymap:
            reg.update(h.bodymap[start])
        if not stub_regs and start not in h.bodymap:
            reg["r8"] = ("ctxp", start)  # the closure record, read in the body itself

        def get(r):
            return reg[r] if r in reg else ghost.get(r)

        entry = None  # the last call target decoded as an instruction (see _returned)
        for ins in self._disasm_all(start, last + SCAN_TAIL):
            mn, ops, at = ins.mnemonic, ins.op_str, ins.address
            if at in self._targets:
                entry = at
            if mn == "mov" and ops == "rbp, rsp":
                depth = 0
            if mn == "push" and depth is not None:
                depth += 8
                slot[f"[rbp - {hex(depth)}]"] = reg.get(norm(ops))
            # Pointer packing with a small-int guard: "mov X,R; shr X,3; cmp R,0xa; cmova R,X".
            cmov = re.fullmatch(r"(\w+), (\w+)", ops) if mn.startswith("cmov") else None
            if cmov:
                va_, vb_ = get(norm(cmov.group(1))), get(norm(cmov.group(2)))
                cmov = (norm(cmov.group(1)), va_) if va_ is not None and va_ == vb_ else None
            dst = re.match(r"(\w+),", ops)
            if dst and mn not in ("cmp", "test"):
                ghost.pop(norm(dst.group(1)), None)
            if mn == "pop":
                ghost.pop(norm(ops), None)
            if at in pend:
                g = pend_ghost.pop(at, {})
                ghost = dict(g) if prev_uncond else merge_ghosts(ghost, g)
                p = pend.pop(at)
                if prev_uncond:
                    reg = p
                    moved_from = {}
                else:
                    reg = merge(reg, p, at)
            if seed and at in seed:
                ghost = {}
                reg = merge(reg, seed[at], at)
            prev_uncond = mn in ("jmp", "ret", "ud2", "hlt", "int3")
            if mn.startswith("j") and ops.startswith("0x"):
                t = int(ops, 16)
                if t > at:
                    pend_ghost[t] = merge_ghosts(pend_ghost[t], ghost) if t in pend else dict(ghost)
                    pend[t] = merge(pend[t], reg, t) if t in pend else dict(reg)
                elif (
                    mn == "jmp"
                    and start <= t
                    and any(v and v[0] in ("obj", "dobj") for v in reg.values())
                ):
                    back[t] = merge(back[t], reg, t) if t in back else dict(reg)
            if mn == "call":
                moved_from.pop("rax", None)
                record_stores = {}
            else:
                d = re.match(r"(\w+),", ops)
                if d and not (
                    mn == "mov"
                    and re.fullmatch(r"\w+, \w+", ops)
                    and not IMM.fullmatch(ops.split(", ")[1])
                ):
                    moved_from.pop(norm(d.group(1)), None)
            if mn == "ret":
                self._returned(start, reg.get("rax"), entry)
            if at > last and mn == "ret":
                break
            if mn == "jb" and prev_cmp and ops.startswith("0x"):
                wb_end = int(ops, 16)
            prev_cmp = mn == "cmp" and ops.startswith("dword ptr [r13 + 0x38]")
            if mn == "call" and at < wb_end:
                continue
            if mn == "mov" and self._mov_record(reg, ops, get, record_stores):
                continue
            if mn == "call" and ops.startswith("0x"):
                self._call(int(ops, 16), at, reg, ghost, moved_from)
                continue
            if mn == "mov" and self._mov(reg, slot, ops, get, moved_from):
                continue
            if mn == "lea":
                m = re.fullmatch(r"(\w+), \[r14 \+ (0x[0-9a-f]+|\d+)\]", ops)
                if m:  # lea edx,[r14+7]: a small constant
                    reg[norm(m.group(1))] = ("imm", int(m.group(2), 0))
                    continue
            if mn == "shr" and re.fullmatch(r"r\w+, 3", ops):
                continue  # pointer packing keeps the value
            if cmov:
                reg[cmov[0]] = cmov[1]
                continue
            m = re.match(r"(\w+),", ops)
            if m and mn not in ("cmp", "test"):
                reg.pop(norm(m.group(1)), None)
            if mn == "pop":
                reg.pop(norm(ops), None)
        return back

    def _mov_record(self, reg: dict, ops: str, get, record_stores: dict) -> bool:
        """Immediates, inline closure records and the closure table. True if the move is done."""
        m = re.fullmatch(r"(\w+), (0x[0-9a-f]+|\d+)", ops)
        if m:
            reg[norm(m.group(1))] = ("imm", int(m.group(2), 0))
            return True
        # Inline closure creation stores values into a fresh record, then the closure table
        # entry of fid. The function body reads the stored values back as "mov X,[r8+off]".
        m = re.fullmatch(r"(\w+), qword ptr \[r8 \+ (0x[0-9a-f]+)\]", ops)
        if m and reg.get("r8") and reg["r8"][0] == "ctxp" and int(m.group(2), 16) >= 0x10:
            reg[norm(m.group(1))] = ("cap", (reg["r8"][1], int(m.group(2), 16)))
            return True
        if ops.endswith(f", qword ptr [r13 + {self.h.closure_table:#x}]"):
            reg[norm(ops.split(",")[0])] = ("ftab", 0)
            return True
        m = re.fullmatch(r"(\w+), qword ptr \[(\w+) \+ (\w+)\*8\]", ops)
        if m and reg.get(m.group(2)) == ("ftab", 0) and reg.get(norm(m.group(3)), (0,))[0] == "imm":
            reg[norm(m.group(1))] = ("fnp", reg[norm(m.group(3))][1])
            return True
        m = re.fullmatch(r"qword ptr \[(\w+) \+ (0x[0-9a-f]+)\], (\w+)", ops)
        if m and not (reg.get(m.group(1)) and reg[m.group(1)][0] == "obj"):
            base, off = m.group(1), int(m.group(2), 16)
            v = get(norm(m.group(3)))
            if v and v[0] == "fnp" and off == 0x20:
                code = function_code(self.image, self.code, v[1])
                if code:
                    for o2, v2 in record_stores.get(base, {}).items():
                        if v2 and v2[0] in RICH:
                            self._capture(code, o2, v2)
            elif not IMM.fullmatch(m.group(3)):
                record_stores.setdefault(base, {})[off] = v
        return False

    def _mov(self, reg: dict, slot: dict, ops: str, get, moved_from: dict) -> bool:
        """Moves through module slots, stack slots and object slots. True if the move is done."""
        m = re.fullmatch(r"qword ptr \[r13 ([-+]) (0x[0-9a-f]+)\], (\w+)", ops)
        if m:
            d = int(m.group(2), 16) * (-1 if m.group(1) == "-" else 1)
            v = reg.get(norm(m.group(3)))
            if v and v[0] in (
                "obj",
                "arr",
                "cell",
                "str",
                "darr",
                "agg",
                "call1",
                "clo",
                "cargs",
                "dobj",
            ):
                self.module_values.setdefault(d, v)
            return True
        m = re.fullmatch(r"(\w+), qword ptr \[r13 ([-+]) (0x[0-9a-f]+)\]", ops)
        if m:
            d = int(m.group(3), 16) * (-1 if m.group(2) == "-" else 1)
            reg[norm(m.group(1))] = (
                self.h.module_strings.get(d) or self.module_values.get(d) or ("mslot", d)
            )
            return True
        m = re.fullmatch(r"qword ptr (\[r[bs]p[^\]]*\]), (\w+)", ops)
        if m:
            slot[m.group(1)] = get(norm(m.group(2)))
            return True
        m = re.fullmatch(r"(\w+), qword ptr (\[r[bs]p[^\]]*\])", ops)
        if m:
            reg[norm(m.group(1))] = slot.get(m.group(2))
            return True
        # A field read on a module object or a known object: resolved at output time.
        m = re.fullmatch(r"(\w+), qword ptr \[(\w+) \+ (0x[0-9a-f]+)\]", ops)
        if m and m.group(2) not in ("r13", "r14", "rbp", "rsp"):
            b = reg.get(norm(m.group(2)))
            readable = b and (b[0] in ("mslot", "obj") or (b[0] == "cargs" and b[1][0] == 0))
            reg[norm(m.group(1))] = ("fld", (b, int(m.group(3), 16))) if readable else None
            return True
        m = re.fullmatch(r"qword ptr \[(\w+) \+ (0x[0-9a-f]+)\], (\w+)", ops)
        if m:
            b = reg.get(m.group(1))
            if b and b[0] == "obj":
                v = m.group(3)
                value = ("imm", int(v, 0)) if IMM.fullmatch(v) else get(norm(v))
                self.objects[b[1]][1].setdefault(int(m.group(2), 16), value)
            return True
        # A packed pointer field: "shr R,3; mov dword [obj+off],R32".
        m = re.fullmatch(r"dword ptr \[(\w+) \+ (0x[0-9a-f]+)\], (e[a-z]{2}|r\d+d)", ops)
        if m:
            b = reg.get(m.group(1))
            v = get(norm(m.group(3)))
            if b and b[0] == "obj" and v and v[0] in RICH:
                self.objects[b[1]][1].setdefault(int(m.group(2), 16), v)
            return True
        m = re.fullmatch(r"(\w+), (\w+)", ops)
        if m:
            src = norm(m.group(2))
            reg[norm(m.group(1))] = get(src)
            moved_from[norm(m.group(1))] = src
            return True
        return False

    def _call(self, t: int, at: int, reg: dict, ghost: dict, moved_from: dict) -> None:
        h = self.h
        if t in h.loadreg:
            v = reg.get(h.loadreg[t])
            reg[h.loadreg[t]] = ("str", v[1]) if v and v[0] == "imm" else None
            return
        if t in h.lstore:
            idx, base, off = h.lstore[t]
            v, b = reg.get(idx), reg.get(base)
            if b and b[0] == "obj":
                self.objects[b[1]][1].setdefault(
                    off, ("str", v[1]) if v and v[0] == "imm" else None
                )
            reg.pop("r11", None)
            return
        if t in h.offst:
            b = reg.get("rax")
            if b and b[0] == "obj":
                old = self.objects[b[1]][1].get(h.offst[t])
                if not old or old[0] == "imm":
                    self.objects[b[1]][1][h.offst[t]] = reg.get("rsi")
            for r in ("rdx", "r8", "r10", "r11"):
                reg.pop(r, None)
            return
        if t in h.set_named:
            rv = reg.get("r10")
            name = self.record_name(rv[1]) if rv and rv[0] == "imm" else None
            if name and ASSIGN_NAME.match(name) and reg.get("rsi"):
                self.assigns[at] = (name, reg.get("rsi"))
        if t in h.define:
            self._define(at, reg, moved_from)
            return
        if t in h.alloc:
            out = h.alloc[t]
            tid = reg.get("rdi")
            for r in ("r9", "r10", out) + (("r12",) if t in h.alloc_r12 else ()):
                reg.pop(r, None)
            if tid and tid[0] == "imm" and tid[1] in self.templates:
                self.objects[at] = [tid[1], {}]
                reg[out] = ("obj", at)
            return
        if t in h.push or t in h.spread:
            if (
                t in h.push
                and self.code.bytes[t - self.code.va : t - self.code.va + 3] == b"\x48\x89\xc2"
            ):
                reg["rdx"] = reg.get("rax")
            arr = reg.get("rsi")
            if not (arr and arr[0] == "darr"):
                arr = ("darr", at)
                self.darrays[at] = []
                reg["rsi"] = arr
            v = reg.get("rdx")
            self._append(self.darrays, arr[1], ("spread", v) if t in h.spread else v)
            for r in ("rax", "rdi", "r8", "r10", "r11"):
                reg.pop(r, None)
            return
        if t == h.cell_loader:
            c = reg.get("rdi")
            reg["rcx"] = ("cell", c[1]) if c and c[0] == "imm" else None
            if c and c[0] == "imm":
                self.cells[at] = c[1]
            reg.pop("r11", None)
            return
        builder = self.array_builder(t)
        if builder:
            self._array_call(reg, builder, at)
            return
        if t in h.index_define:
            self._index_define(reg)
            return
        if t in h.copy_into:
            target, src = reg.get("rsi"), reg.get("rdx")
            if target and src and src[0] in RICH:
                if target[0] == "obj":
                    self._append(self.extra, target[1], ("...", src))
                elif target[0] == "dobj":
                    self._append(self.dynamic, target[1], ("...", src))
                elif target[0] in ("cargs", "ret"):
                    key = target[1][2] if target[0] == "cargs" else target[1][1]
                    self._append(self.dynamic, key, ("...", src))
        if t in h.capture_closure:
            out, stores = h.capture_closure[t]
            fid = reg.get("rdi")
            if fid and fid[0] == "imm":
                code = function_code(self.image, self.code, fid[1])
                if code:
                    for off, src in stores.items():
                        v = reg.get(src)
                        if v:
                            self._capture(code, off, v)
            for r in ("r10", "r12", out):
                reg.pop(r, None)
            if fid and fid[0] == "imm":
                reg[out] = ("clo", fid[1])
            return
        if t in h.closure:
            fid = reg.get("rdi")
            out = h.closure[t]
            for r in ("r10", "r12", out):
                reg.pop(r, None)
            if fid and fid[0] == "imm":
                reg[out] = ("clo", fid[1])
            return
        if t in h.materializer:
            c = reg.get("rsi")
            for r in CALLER_SAVED:
                reg.pop(r, None)
            if c and c[0] == "imm":
                reg["rax"] = ("agg", at - 5)
            return
        self._plain_call(t, at, reg, ghost)

    def _define(self, at: int, reg: dict, moved_from: dict) -> None:
        rv = reg.get("r10")
        name = self.record_name(rv[1]) if rv and rv[0] == "imm" else None
        target = reg.get("rax")
        if target and target[0] in ("cargs", "ret"):
            # A define on a call result: key it by that call site, so every copy of the value
            # shares the keys.
            key = target[1][2] if target[0] == "cargs" else target[1][1]
            self.dynamic.setdefault(key, [])
            target = ("dobj", key)
        elif not (target and target[0] in ("obj", "dobj")):
            target = ("dobj", at)
            self.dynamic[at] = []
            if moved_from.get("rax"):
                reg[moved_from["rax"]] = target
        if name:
            if target[0] == "obj":
                self._append(self.extra, target[1], (name, reg.get("rsi")))
            else:
                self._append(self.dynamic, target[1], (name, reg.get("rsi")))
        for r in ("rdi", "r9", "r10", "r11", "r12", "rsi"):
            reg.pop(r, None)
        reg["rax"] = target

    def _array_call(self, reg: dict, builder: tuple, at: int) -> None:
        """A call to an array literal builder. Its entry copies registers (mov rsi, rax), and the
        copies stay after it returns: the next call can enter after the copy and reuse rsi."""
        for d, s in builder[0]:
            if reg.get(s) is None:
                reg.pop(d, None)
            else:
                reg[d] = reg[s]
        self.arrays[at] = [reg.get(r) for r in builder[1]]
        for r in ("rax", "rdi", "r9", "r10", "r11"):
            reg.pop(r, None)
        reg["rax"] = ("arr", at)

    def _index_define(self, reg: dict) -> None:
        b, iv = reg.get("rax"), reg.get("r10")
        if b and b[0] == "obj" and iv and iv[0] == "imm":
            key = index_define_key(self.templates[self.objects[b[1]][0]].table_keys, iv[1])
            if key:
                off = key.offset & 0xFFFFFF
                old = self.objects[b[1]][1].get(off)
                if not old or old[0] == "imm":
                    self.objects[b[1]][1][off] = reg.get("rsi")
        for r in ("rdi", "r8", "r9", "r10", "r11", "r12"):
            reg.pop(r, None)

    def _plain_call(self, t: int, at: int, reg: dict, ghost: dict) -> None:
        a1, a2 = reg.get("rdi"), reg.get("rsi")
        # A call result remembers the objects passed in its argument registers: the JS env rule
        # follows call arguments, so "env: an(n, ...)" carries the keys of n.
        args = tuple(
            v
            for v in (reg.get(r) for r in ("rdi", "rsi", "rdx", "rcx", "r8", "r9", "rax"))
            if v and v[0] in ("obj", "cargs", "dobj", "ret", "cap")
        )
        changed = self.clobbers(t)
        for r in CALLER_SAVED if changed is None else changed:
            if reg.get(r) is not None and r != "rax":
                ghost[r] = reg[r]
            reg.pop(r, None)
        ghost.pop("rax", None)
        if changed is None and a1 and a1[0] == "str" and a2 == ("imm", 0xA):
            reg["rax"] = ("call1", (t, a1[1]))
        elif args and (changed is None or "rax" in changed):
            reg["rax"] = ("cargs", (t, args, at))
        elif changed is None or "rax" in changed:
            reg["rax"] = ("ret", (t, at))

    # --- output ---

    def encode(self, v: Any, depth: int = 0) -> Any:
        if not v:
            return None
        kind, x = v
        if kind == "str":
            return ["s", self.constant(x)]
        if kind == "imm":
            return ["i", x]
        if kind == "obj":
            return ["o", hex(x)]
        if kind == "dobj":
            return ["o", "d" + hex(x)]
        if kind == "arr":
            return ["a", hex(x)]
        if kind == "cell":
            return ["c", self.cell_aggregate(x)]
        if kind == "darr":
            return ["d", hex(x)]
        if kind == "spread":
            return ["...", self.encode(x)]
        if kind == "agg":
            return ["g", hex(x)]
        if kind == "clo":
            code = function_code(self.image, self.code, x)
            return ["F", hex(code) if code else None, x]
        if kind == "call1":
            return ["f", hex(x[0]), self.constant(x[1])]
        if kind == "cargs":
            if depth >= MAX_DEPTH:
                return None
            args = [self.encode(a, depth + 1) for a in x[1]]
            if x[2] in self.dynamic:
                args.append(["o", "d" + hex(x[2])])
            return ["C", hex(x[0]), args, hex(x[2])]
        if kind == "cap":
            return ["K", hex(x[0]), x[1]]
        if kind == "ret":
            if x[1] in self.dynamic:
                return ["o", "d" + hex(x[1])]
            # The result of a call to a function that returns an object: its target and site.
            return ["R", hex(x[0]), hex(x[1])] if x[0] in self.returns else None
        if kind == "mslot":
            mv = self.module_values.get(x)
            return self.encode(mv, depth + 1) if mv and depth < MAX_DEPTH else None
        if kind == "fld":
            return self._encode_field(x, depth)
        return None

    def _encode_field(self, x: tuple, depth: int) -> Any:
        """The field at slot offset off of the base object. If the base is a union, the field of
        every arm that has it, as a union."""
        base, off = x
        if base[0] == "mslot":
            base = self.module_values.get(base[1])
        found: list = []
        for arm in arms(base) if base else []:
            if arm[0] == "mslot":
                arm = self.module_values.get(arm[1]) or arm
            if arm[0] == "obj" and arm[1] in self.objects and depth < MAX_DEPTH:
                field = self.objects[arm[1]][1].get(off)
                if field and not any(values_equal(field, f) for f in found):
                    found.append(field)
        if not found:
            return None
        if len(found) == 1:
            return self.encode(found[0], depth + 1)
        return self.encode(("cargs", (0, tuple(found), 0)), depth)

    def to_json(self) -> dict:
        enc = self.encode
        out: dict = {
            "assigns": {hex(a): [n, enc(v)] for a, (n, v) in self.assigns.items()},
            "caps": {
                hex(s): {str(o): [enc(v) for v in vs[:20]] for o, vs in d.items()}
                for s, d in self.captures.items()
            },
            "objects": {},
            "arrays": {},
            "cells": {},
            "darrays": {hex(a): [enc(v) for v in els] for a, els in self.darrays.items()},
            "returns": {hex(s): [enc(v) for v in vs] for s, vs in self.returns.items()},
        }
        for a, (tid, stores) in self.objects.items():
            keys = self.templates[tid].keys
            out["objects"][hex(a)] = {
                "t": tid,
                "k": [
                    [k.name, enc(stores.get(k.offset & 0xFFFFFF)), k.attributes & 0x4000 != 0]
                    for k in keys
                ],
            }
        for a, extra in self.extra.items():
            if hex(a) in out["objects"]:
                out["objects"][hex(a)]["k"] += [[n, enc(v), False] for n, v in extra]
        for a, keys in self.dynamic.items():
            out["objects"]["d" + hex(a)] = {"t": "dyn", "k": [[n, enc(v), False] for n, v in keys]}
        for a, els in self.arrays.items():
            out["arrays"][hex(a)] = [enc(v) for v in els]
        for a, c in self.cells.items():
            out["cells"][hex(a)] = self.cell_aggregate(c)
        return out


def main(argv: list[str] | None = None) -> None:
    """python -m claustodian_aot.corpus BINARY OUT.json"""
    import json
    import os
    import sys

    binary, out = (argv if argv is not None else sys.argv[1:])[:2]
    corpus = Corpus(Image(binary)).to_json()
    # Replace the output only after a complete write, so a failed run keeps the old file.
    with open(out + ".tmp", "w") as f:
        json.dump(corpus, f)
    os.replace(out + ".tmp", out)


if __name__ == "__main__":
    main()
