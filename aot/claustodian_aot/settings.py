"""Settings keys and their descriptions from the object corpus and the machine code.

A port of the JS rules in scripts/settings-schema.ts. The settings schema is an object whose
values are key thunks ("$schema: () => n().optional().describe(...)"). The corpus (corpus.py) gives
the objects. The machine code gives what the corpus does not keep: the description strings, the
shape objects that a thunk builds, and the calls that wrap a shape.

How a key and its description are found:

- The settings object is the object with the most closure values among the objects that hold the
  key "$schema". Gated fragments ({buildGate, shape}) add top-level keys, as the JS
  gatedFragments do.
- A thunk body is split into segments at calls. A call that loads or joins strings, allocates an
  object or takes a property site does not split. The top-level description is in the last
  segment: one string with a "describe" site, or one string and no site (an inlined describe).
- Nested keys come from the shape objects that the code reachable from a thunk allocates. A shape
  belongs to the key whose value call is the first call after the shape's allocation.
- The lane descends into a shape only at the base of a method chain (the JS rule): z.object(X)
  must be built from it, and the next schema step must be a method, not a container.
- A record value is not descended into: "Te(n(), u({...}))" maps any key to the shape, so the
  shape keys are not settings paths. A record is known by its class (see _class_kinds).
"""

from __future__ import annotations

import bisect
import re
import struct
from typing import Any

from .image import AotFormatError, Image
from .shapes import Code, Helpers, find_helpers, function_code, function_table

# Containers and wrapping methods of the schema library, by the type string in their bodies.
CONTAINERS = frozenset(
    {"array", "record", "tuple", "union", "intersection", "map", "set", "lazy", "promise",
     "custom", "any", "transform", "pipe"}
)  # fmt: skip
METHODS = frozenset(
    {"optional", "nullable", "default", "catch", "readonly", "nonoptional", "prefault"}
)
# The 32-bit form of the register that a string loader takes its id in.
ID_REG = {
    "rax": "eax", "rcx": "ecx", "rdx": "edx", "rbx": "ebx", "rsi": "esi", "rdi": "edi",
    "r8": "r8d", "r9": "r9d", "r10": "r10d", "r11": "r11d", "r12": "r12d", "r15": "r15d",
}  # fmt: skip
REG64 = [
    "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
    "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
]  # fmt: skip
ARG_REGS = frozenset({"rdi", "rsi", "rdx", "rcx", "r8", "r9"})
CALLER_SAVED = frozenset({"rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11"})

# A string join helper starts with one or more heads "mov r11d,[r13+R*4+0x60000]; test r11d,r11d;
# je; lea R,[r14+r11*8]" that turn a string id in R into the string.
JOIN_HEAD = re.compile(
    rb"(?s)([\x45\x47])\x8b\x9c([\x85-\xbd])\x00\x00\x06\x00\x45\x85\xdb(?:\x74.|\x0f\x84....)"
)
JOIN_LEA = re.compile(rb"(?s)[\x49\x4b\x4d\x4f]\x8d[\x04-\x3c]\xde")
STACK = r"rbp - 0x[0-9a-f]+|rsp(?: \+ (?:0x[0-9a-f]+|\d+))?"

# Class shapes (kind 1) list their methods after their keys, as (name word, reference) pairs. The
# high byte of the name word marks a method (0x20) or a getter (0x21). Subheader word 0x38 is the
# base that a reference is counted from: reference - base is the function id.
SHAPES, SHAPE_COUNT, FUNCTION_BASE = 0x54, 0x58, 0x38
CLASS_KIND, KEYS_AT, KEY_SIZE = 1, 0x20, 12
METHOD_TAGS = frozenset({0x20, 0x21, 0x22, 0x23})
GETTER = 0x21
# A constructor checks the class shape id of its new object: "cmp dword [R+0xc], -id".
SHAPE_CHECK = re.compile(r"dword ptr \[\w+ \+ 0xc\], (0xffff[0-9a-f]{4})")


def _internal(description: str | None) -> bool:
    return bool(description and re.search(r"@internal\b", description, re.I))


class Settings:
    """The settings keys of one build: key path -> description (None when it has none)."""

    def __init__(
        self,
        image: Image,
        corpus: dict,
        code: Code | None = None,
        helpers: Helpers | None = None,
    ) -> None:
        self.image = image
        self.objects = corpus["objects"]
        self.code = code or Code(image)
        self.h = helpers or find_helpers(image, self.code)
        self.c, self.va = self.code.bytes, self.code.va
        img = image
        sub = img.subheader
        # The base of the property site ids, as the runtime computes it from four subheader words.
        f = [img.u32(sub + k) for k in (0xC, 0x10, 0x14, 0x18)]
        x = (((f[0] * 4 + 0x60004) & 0x7FFFFFFF8) + 0x3FF8 + f[1] * 0x18) & 0x7FFFFFC000
        x += 0x3FF0 + f[2] * 0x10 + ((f[3] + 0x3FFF) & 0x1FFFFC000)
        self.site_base = x & 0xFFFFFFC000
        self.sites = img.header + img.u32(img.header + 0xF0)
        self.site_count = img.u32(img.header + 0xF4) // 2
        _, count = function_table(img)
        self.function_count = count
        self.functions = sorted(
            {a for a in (function_code(img, self.code, i) for i in range(count)) if a}
        )
        # User code starts after the largest gap between function entries. Below it are runtime
        # builtins.
        fs = self.functions
        gap = max(range(len(fs) - 1), key=lambda i: fs[i + 1] - fs[i])
        self.user0 = fs[gap + 1]
        self._joins: dict[int, Any] = {}
        self._slot_strs: dict[int, str | None] = {}
        self._creators: dict[int, bool] = {}
        self._ranges: dict[int, dict[int, int]] = {}
        self._tnames: dict[int, str | None] = {}
        self._bases: dict[int, tuple] = {}
        self._ctor_kinds: dict[int, set[str]] = {}
        self.class_kinds = self._class_kinds()
        if "record" not in self.class_kinds.values():
            raise AotFormatError("no schema class whose type getter returns record")

    # --- strings, sites and functions ---

    def _site(self, v: int) -> str | None:
        """The property name of a site id, or None if v is no site id."""
        if not self.site_base <= v < self.site_base + 2 * self.site_count:
            return None
        at = self.sites + v - self.site_base
        prop = struct.unpack_from("<H", self.image.data, at)[0]
        if prop == 0xFFFF:
            prop = self.image.u32(at + 2)
        return self._record(prop)

    def _record(self, r: int) -> str | None:
        try:
            return self.image.record(r)
        except (IndexError, AotFormatError):
            return None

    def _string(self, i: int) -> str | None:
        try:
            return self.image.constant(i).text
        except (IndexError, AotFormatError):
            return None

    def _function_at(self, a: int) -> tuple[int, int]:
        """The function entry at or before a, and the next entry (the end of its extent)."""
        j = bisect.bisect_right(self.functions, a)
        start = self.functions[j - 1]
        end = self.functions[j] if j < len(self.functions) else start + 0x8000
        return start, end

    def _disasm(self, start: int, length: int):
        return self.code.disasm(start, length)

    def _join(self, t: int):
        """A string join helper at t: (the id registers of its heads, the part registers in
        order), or None. The concatenation reads its parts as [R+8]: rax and rdx, and rcx for
        three parts. A tail jump from the wrapper to the core is followed first."""
        if t in self._joins:
            return self._joins[t]
        c, va = self.c, self.va
        o, ids, out = t - va, [], None
        while True:
            h = JOIN_HEAD.match(c, o)
            if not h:
                break
            ids.append(REG64[((h.group(2)[0] >> 3) & 7) + (8 if h.group(1)[0] & 2 else 0)])
            o = h.end()
            if not JOIN_LEA.match(c[o : o + 4]):
                ids = None
                break
            o += 4
        if ids and t not in self.h.loadreg:
            a = va + o
            for i in self._disasm(a, 0x30):
                if i.mnemonic == "jmp" and i.op_str.startswith("0x"):
                    a = int(i.op_str, 16)
                break
            regs: list[str] = []
            for i in self._disasm(a, 0x300):
                for r in ("rax", "rdx", "rcx"):
                    if f"qword ptr [{r} + 8]" in i.op_str and r not in regs:
                        regs.append(r)
            out = (ids, [r for r in ("rax", "rdx", "rcx") if r in regs])
        self._joins[t] = out
        return out

    def _slot_str(self, d: int) -> str | None:
        """A module slot that holds a string constant: exactly one store "mov [r13-d],rax", where
        rax holds a known string. The setup code from the enclosing function entry up to the
        store is evaluated for it."""
        if d in self._slot_strs:
            return self._slot_strs[d]
        self._slot_strs[d] = None
        pat = rb"(?s)\x49\x89\x85" + re.escape(struct.pack("<i", -d))
        hits = [m.start() for m in re.finditer(pat, self.c)]
        r = None
        if len(hits) == 1:
            k = self.va + hits[0]
            f, _ = self._function_at(k)
            x = self._values(f, k - f + 8, until=k).get("rax")
            r = x if isinstance(x, str) else None
        self._slot_strs[d] = r
        return r

    def _is_alloc(self, t: int) -> bool:
        return t in self.h.alloc

    def _is_creator(self, t: int) -> bool:
        """A closure creator: "mov r10,[r13+0x26xx]" whose body reads the closure table."""
        if t not in self._creators:
            o, c, r = t - self.va, self.c, False
            if c[o : o + 3] == b"\x4d\x8b\x95" and c[o + 4 : o + 7] == b"\x26\x00\x00":
                text = " | ".join(
                    f"{i.mnemonic} {i.op_str}" for i in list(self._disasm(t, 96))[:18]
                )
                r = "r13 + 0x2628" in text and "[r10 + rdi*8]" in text
            self._creators[t] = r
        return self._creators[t]

    # --- thunk bodies ---

    def _body(self, a: int, limit: int = 0x8000, full: bool = False) -> list[tuple]:
        """The (kind, value, address) events of a body in address order, up to its first return
        or tail jump: "site", "str", "dyn" (a join with a part that is not constant) and "call".
        A call that is not a string load or a join and takes no property site is a "call" event."""
        return self._run(a, limit, full, None)[0]

    def _values(self, a: int, limit: int, until: int) -> dict[str, str | None]:
        """The known string values of the registers at address until."""
        return self._run(a, limit, True, until)[1]

    def _run(
        self, a: int, limit: int, full: bool, until: int | None
    ) -> tuple[list[tuple], dict[str, str | None]]:
        ev: list[tuple] = []
        imm: dict[str, int] = {}
        val: dict[str, str | None] = {}
        sited = False
        for i in self._disasm(a, limit):
            if until is not None and i.address >= until:
                return ev, val
            mn, op = i.mnemonic, i.op_str
            if mn == "mov":
                m = re.fullmatch(r"(\w+), (0x[0-9a-f]+|\d+)", op)
                if m:
                    v = int(m.group(2), 0)
                    imm[m.group(1)] = v
                    val.pop(m.group(1), None)
                    name = self._site(v)
                    if name:
                        ev.append(("site", name, i.address))
                        sited = True
                    continue
                m = re.fullmatch(r"(\w+), qword ptr \[r13 - (0x[0-9a-f]+)\]", op)
                if m:
                    x = self._slot_str(int(m.group(2), 16))
                    imm.pop(m.group(1), None)
                    if x is not None:
                        val[m.group(1)] = x
                    else:
                        val.pop(m.group(1), None)
                    continue
                m = re.fullmatch(r"(\w+), (\w+)", op)
                if m:
                    if m.group(2) in val:
                        val[m.group(1)] = val[m.group(2)]
                    else:
                        val.pop(m.group(1), None)
                    continue
            if mn == "call" and op.startswith("0x"):
                t = int(op, 16)
                if t in self.h.loadreg:
                    reg = self.h.loadreg[t]
                    v = imm.get(ID_REG.get(reg, ""))
                    if v is not None:
                        val[reg] = self._string(v)
                        ev.append(("str", val[reg], i.address))
                elif join := self._join(t):
                    ids, order = join
                    e32 = {"eax": "rax", "esi": "rsi", "edx": "rdx", "ecx": "rcx"}
                    cur = {e32[r]: v for r, v in imm.items() if r in e32}
                    parts = [
                        (self._string(cur[r]) if r in cur else None) if r in ids else val.get(r)
                        for r in order
                    ]
                    while ev and ev[-1][0] in ("str", "dyn"):
                        ev.pop()
                    val = {}
                    if parts and all(isinstance(p, str) for p in parts):
                        val["rax"] = "".join(parts)  # type: ignore[arg-type]
                        ev.append(("str", val["rax"], i.address))
                    else:
                        ev.append(("dyn", None, i.address))
                else:
                    val = {}
                    if not sited and not self._is_alloc(t):
                        ev.append(("call", t, i.address))
                imm = {}
                sited = False
                continue
            if not full and (
                mn == "ret"
                or (mn == "jmp" and op.startswith("0x") and not a <= int(op, 16) < a + limit)
            ):
                break
        return ev, val

    @staticmethod
    def _segments(ev: list) -> list[list]:
        out, seg = [], []
        for e in ev:
            if e[0] == "call":
                out.append(seg)
                seg = []
            else:
                seg.append(e)
        return [*out, seg]

    @staticmethod
    def _segment_description(seg: list) -> str | None:
        strings = [e[1] for e in seg if e[0] == "str"]
        sites = [e[1] for e in seg if e[0] == "site"]
        if any(e[0] == "dyn" for e in seg):
            return None
        if len(strings) == 1 and (not sites or "describe" in sites):
            return strings[0]
        return None

    def _describe(self, a: int) -> str | None:
        """The top-level description of a thunk: its last segment."""
        return self._segment_description(self._segments(self._body(a))[-1])

    def describe(self, a: int) -> str | None:
        """The describe() text of the thunk or closure body at a, or None."""
        return self._describe(a)

    def _description_at(self, ev: list, addr: int, lo: int = 0) -> str | None:
        """The description of the value made by the call at addr: the segment that ends at that
        call and starts after lo, the call that made the previous value."""
        seg: list = []
        for e in ev:
            if e[2] <= lo:
                continue
            if e[2] >= addr:
                break
            if e[0] == "call":
                seg = []
            else:
                seg.append(e)
        sites = [e[1] for e in seg if e[0] == "site"]
        return self._segment_description(seg) if "describe" in sites else None

    # --- reach ---

    def _reach(self, f: int, span: int = 0x8000) -> dict[int, int]:
        """Instruction address -> size, for the instructions reachable from f by jumps. A return
        or a jump outside [f, f+span) ends a path (a tail call)."""
        if f in self._ranges:
            return self._ranges[f]
        seen: dict[int, int] = {}
        todo = [f]
        while todo:
            a = todo.pop()
            if a in seen or not f <= a < f + span:
                continue
            start, nxt = a, None
            for i in self._disasm(a, 0x800):
                nxt = i.address + i.size
                if (i.address in seen and i.address != start) or i.address >= f + span:
                    nxt = None
                    break
                seen[i.address] = i.size
                if i.mnemonic.startswith("j") and i.op_str.startswith("0x"):
                    todo.append(int(i.op_str, 16))
                    if i.mnemonic == "jmp":
                        nxt = None
                        break
                elif i.mnemonic in ("jmp", "ret", "ud2", "hlt", "int3"):
                    nxt = None
                    break
            if nxt:
                todo.append(nxt)  # a straight run longer than one window goes on
        self._ranges[f] = seen
        return seen

    def _body_reach(self, f: int) -> tuple[list, dict[int, int]]:
        """The events of the reachable instructions, run by run, in address order."""
        reach = self._reach(f)
        runs, start, prev = [], None, None
        for k in sorted(reach):
            if prev is not None and k == prev + reach[prev]:
                prev = k
                continue
            if start is not None and prev is not None:
                runs.append((start, prev + reach[prev]))
            start = prev = k
        if start is not None and prev is not None:
            runs.append((start, prev + reach[prev]))
        ev: list = []
        for lo, hi in runs:
            ev += self._body(lo, hi - lo, full=True)
        return ev, reach

    def _slot_closures(self, d: int) -> list[int]:
        """Closures created right before a store of rax into module slot d
        ("pwn = memo(() => u({...}))"): "mov edi,fid; call CREATOR" within 0x40 bytes before
        "mov [r13+d],rax"."""
        out, c, va = [], self.c, self.va
        for m in re.finditer(rb"(?s)\x49\x89\x85" + re.escape(struct.pack("<i", d)), c):
            st = m.start()
            for k in range(st - 0x40, st):
                if c[k] == 0xBF and c[k + 5] == 0xE8:
                    t = va + k + 10 + struct.unpack("<i", c[k + 6 : k + 10])[0]
                    if self._is_creator(t):
                        fc = function_code(
                            self.image, self.code, struct.unpack("<I", c[k + 1 : k + 5])[0]
                        )
                        if fc:
                            out.append(fc)
        return out

    def _follows(self, reach: dict[int, int], calls: bool = True) -> list[int]:
        """Functions that a body reaches by tail jumps, calls through module slots, and the
        closures it creates ("mov edi,fid; call CREATOR")."""
        out: list[int] = []
        for k in sorted(reach):
            for i in self._disasm(k, reach[k]):
                mn, op = i.mnemonic, i.op_str
                if (
                    calls
                    and mn == "jmp"
                    and op.startswith("0x")
                    and int(op, 16) not in reach
                    and int(op, 16) >= self.user0
                ):
                    out.append(int(op, 16))  # a tail call into user code
                m = (
                    re.fullmatch(r"r8, qword ptr \[r13 - (0x[0-9a-f]+)\]", op)
                    if mn == "mov"
                    else None
                )
                if calls and m:
                    out += self._slot_closures(-int(m.group(1), 16))
                if mn == "call" and op.startswith("0x") and self._is_creator(int(op, 16)):
                    p = list(self._disasm(k - 5, 5))
                    m = (
                        re.fullmatch(r"edi, (0x[0-9a-f]+)", p[0].op_str)
                        if p and p[0].mnemonic == "mov"
                        else None
                    )
                    fc = function_code(self.image, self.code, int(m.group(1), 16)) if m else None
                    if fc:
                        out.append(fc)
        return out

    # --- the chain base ---

    def _type_name(self, t: int) -> str | None:
        """The first container or method type string in the body at t."""
        if t not in self._tnames:
            self._tnames[t] = None
            for e in self._body(t, 0x400, full=True):
                if e[0] == "str" and e[1] in CONTAINERS | METHODS:
                    self._tnames[t] = e[1]
                    break
        return self._tnames[t]

    def _class_kinds(self) -> dict[int, str]:
        """Class shape id -> schema kind: the one string that the class's type getter returns
        (JS "get type(){return "record"}")."""
        out: dict[int, str] = {}
        for sh, fid in type_getters(self.image).items():
            fc = function_code(self.image, self.code, fid)
            if fc:
                _, end = self._function_at(fc)
                strings = [e[1] for e in self._body(fc, end - fc) if e[0] == "str"]
                if len(strings) == 1:
                    out[sh] = strings[0]
        return out

    def _constructs(self, t: int) -> set[str]:
        """The schema kinds whose class shape id the body at t compares."""
        if t not in self._ctor_kinds:
            _, end = self._function_at(t)
            kinds = set()
            for i in self._disasm(t, min(end - t, 0x400)):
                m = SHAPE_CHECK.fullmatch(i.op_str) if i.mnemonic == "cmp" else None
                if m:
                    kind = self.class_kinds.get(0x100000000 - int(m.group(1), 16))
                    if kind:
                        kinds.add(kind)
            self._ctor_kinds[t] = kinds
        return self._ctor_kinds[t]

    def _chain_ok(self, a: int) -> bool:
        """A shape that the JS lane would descend into: built into a z.object, at the base of a
        method chain, and not a record value. A second construct (preprocess, passthrough)
        cannot be told apart from a method, so it passes."""
        r = self._base(a)
        return r[0] != "no z.object" and r[1] not in CONTAINERS

    def _base(self, a: int) -> tuple:
        if a not in self._bases:
            self._bases[a] = self._find_base(a)
        return self._bases[a]

    def _find_base(self, a: int) -> tuple:
        """a: the alloc call of a shape object. The shape pointer is followed through registers
        and stack slots to the store "mov [rax+0x48],X" that builds z.object(X). After the store,
        the next call with a type string in its body decides: a container means the shape is an
        argument, a method means it is the chain base. The object is then followed as the chain
        value: a call that takes it returns the next chain value. If a record constructor takes
        it, the shape is a record value."""
        f, end = self._function_at(a)
        hold: set[str] = set()
        pend: dict[str, set[str]] = {}
        st = last = base = verdict = None
        chain: set[str] = set()
        prev_site = False
        for i in self._disasm(a, end - a):
            if i.address <= a:
                continue
            mn, op = i.mnemonic, i.op_str
            if base is None:
                m = re.fullmatch(rf"qword ptr \[({STACK})\], (\w+)", op) if mn == "mov" else None
                if m:
                    pend.setdefault(m.group(2), set()).add(m.group(1))
                    continue
                m = (
                    re.fullmatch(r"(?:q|d)word ptr \[(\w+) \+ 0x[0-9a-f]+\], .*", op)
                    if mn == "mov"
                    else None
                )
                if m and m.group(1) not in ("rbp", "rsp", "r13"):
                    base = m.group(1)
                    hold = {base} | pend.get(base, set())
                continue
            if st is None:
                if mn == "mov":
                    m = re.fullmatch(r"qword ptr \[rax \+ 0x48\], (\w+)", op)
                    if m and m.group(1) in hold:
                        st = i.address
                        chain = {"rax"}
                        continue
                    m = re.fullmatch(rf"qword ptr \[({STACK})\], (\w+)", op)
                    if m:
                        if m.group(2) in hold:
                            hold.add(m.group(1))
                        else:
                            hold.discard(m.group(1))
                        continue
                    m = re.fullmatch(rf"(\w+), (?:qword ptr \[)?({STACK}|\w+)\]?", op)
                    if m:
                        if m.group(2) in hold:
                            hold.add(m.group(1))
                        else:
                            hold.discard(m.group(1))
                        continue
                if mn == "call" and op.startswith("0x"):
                    last = int(op, 16)
                    hold.discard("rax")
                continue
            # after the construct
            if mn == "ret" or (mn == "jmp" and op.startswith("0x") and int(op, 16) < f):
                return verdict or (True, "returned")
            # Follow the chain value through register and stack copies. A call that takes it (in
            # an argument register, or in rax after a property-site load into r10d) returns the
            # next chain value in rax. The chain ends when nothing holds it.
            if mn == "mov":
                m = re.fullmatch(
                    r"(?:qword ptr \[)?([\w +-x0-9]+?)\]?, (?:qword ptr \[)?([\w +-x0-9]+?)\]?", op
                )
                if m and not op.startswith("dword") and ", dword" not in op:
                    if m.group(2) in chain:
                        chain.add(m.group(1))
                    else:
                        chain.discard(m.group(1))
            elif mn == "lea" or (
                mn in ("xor", "add", "sub", "and", "or", "movzx", "pop")
                and op.split(",")[0] in chain
            ):
                chain.discard(op.split(",")[0].strip())
            if mn == "call" and op.startswith("0x"):
                t = int(op, 16)
                took = bool(chain & (ARG_REGS | ({"rax"} if prev_site else set())))
                if took and "record" in self._constructs(t):
                    return (False, "record")
                chain -= CALLER_SAVED
                if took:
                    chain.add("rax")
                if not chain:
                    return verdict or (True, "unused")
            prev_site = (
                mn == "mov"
                and op.startswith("r10d, 0x")
                and self._site(int(op.split(", ")[1], 16)) is not None
            ) or (prev_site and mn != "call" and not op.startswith("r10"))
            if verdict:
                continue
            if mn == "call" and op.startswith("0x"):
                t = int(op, 16)
                if t == last:
                    verdict = (False, "second construct")
                else:
                    name = self._type_name(t)
                    if name in CONTAINERS:
                        return (False, name)
                    if name in METHODS:
                        verdict = (True, name)
                    elif self._is_creator(t):
                        verdict = (True, "closure")
        return ("no z.object", None) if st is None else (verdict or (None, "end"))

    # --- keys ---

    def _shape(self, oa: str) -> bool:
        """A schema shape holds at least one built value. A record of only strings and numbers
        (the {description} record of an inlined describe) is not one."""
        keys = self.objects[oa]["k"]
        if [k for k, v, _ in keys if v] == ["description"]:
            return False
        return any(v and v[0] not in ("s", "i") for _, v, _ in keys)

    def _nested(self, f: int, prefix: str, out: dict, depth: int = 0) -> None:
        """The keys of the shape objects built in the code reachable from f, as prefix.key, and
        deeper through their values. Depth 0 is a key thunk, 1 a closure that it creates, 2 the
        function that the closure tail-calls ("fe(() => Fi(e))"): shapes come from the thunk or
        the factory, never from the closure."""
        if depth > 4:
            return
        objects, fs = self.objects, self.functions
        j = bisect.bisect_right(fs, f)
        self._ranges.pop(f, None)
        self._reach(f, min(fs[j] - f if j < len(fs) else 0x8000, 0x8000))
        ev, reach = self._body_reach(f)
        inner = [hex(x) for x in self._object_addrs if x in reach]

        def calls_of(oa):
            for k, v, _ in objects[oa]["k"]:
                if v and v[0] == "C" and len(v) > 3:
                    yield k, v, int(v[3], 16)

        # A shape object belongs to the key whose value call is the first call after the object's
        # allocation. If that key is the object's own, the object is a root. The corpus loses
        # the shape argument of an inlined z.object, so references alone miss such links.
        calls = sorted(
            (at, oa, k)
            for oa in inner
            if self._shape(oa)
            for k, _, at in calls_of(oa)
            if at in reach
        )
        starts = [c[0] for c in calls]
        by_position: dict[tuple, list[str]] = {}
        parent: dict[str, str] = {}
        for x in inner:
            if not self._shape(x):
                continue
            i = bisect.bisect_right(starts, int(x, 16))
            if i < len(calls) and calls[i][1] != x:
                by_position.setdefault((calls[i][1], calls[i][2]), []).append(x)
                parent[x] = calls[i][1]
        # A reference back to the position parent is a stale register, not a child link.
        child = {
            r
            for oa in inner
            for _, v, _ in objects[oa]["k"]
            for r in _object_refs(v)
            if r != oa and parent.get(oa) != r
        }
        value_calls = sorted({at for oa in inner for _, _, at in calls_of(oa)})

        def slot_factories(c: int) -> list[int]:
            # A value made by a memo slot ("network: Nw().optional()"): "mov r8,[r13-d]" just
            # before the call.
            found: list[int] = []
            for a in sorted(x for x in reach if c - 0x30 <= x < c):
                i = next(iter(self._disasm(a, reach[a])), None)
                m = (
                    re.fullmatch(r"r8, qword ptr \[r13 - (0x[0-9a-f]+)\]", i.op_str)
                    if i and i.mnemonic == "mov"
                    else None
                )
                if m:
                    found += self._slot_closures(-int(m.group(1), 16))
            return found

        def description(v: Any) -> str | None:
            if not (v and v[0] == "C" and len(v) > 3):
                return None
            at = int(v[3], 16)
            lo = max([c for c in value_calls if c < at], default=0)
            desc = self._description_at(ev, at, lo)
            if desc is None:
                # An inlined describe: a {description} record built in the same segment, then a
                # call.
                seg = [e for e in ev if e[2] < at]
                lo = max([e[2] for e in seg if e[0] == "call"], default=0)
                recs = [
                    x
                    for x in inner
                    if lo < int(x, 16) < at
                    and [k2 for k2, v2, _ in objects[x]["k"] if v2] == ["description"]
                ]
                if len(recs) == 1:
                    strings = [e[1] for e in seg if e[2] > lo and e[0] == "str"]
                    dv = next(v2 for k2, v2, _ in objects[recs[0]]["k"] if k2 == "description")
                    desc = dv[1] if dv[0] == "s" else (strings[0] if len(strings) == 1 else None)
            return desc

        def walk(oa: str, pre: str, d: int, path_: tuple = ()) -> None:
            if oa in path_ or not self._shape(oa):
                return
            for k, v, _ in objects[oa]["k"]:
                if k == "..." or v is None:
                    continue
                path = pre + "." + k if pre else k
                out.setdefault(path, description(v))
                if d >= 4:
                    continue
                refs = [
                    r
                    for r in _object_refs(v)
                    if r in objects and r in inner and parent.get(oa) != r
                ]
                for r in refs or by_position.get((oa, k), []):
                    if self._chain_ok(int(r, 16)):
                        walk(r, path, d + 1, (*path_, oa))
                if v[0] == "C" and len(v) > 3 and depth < 4:
                    for g in dict.fromkeys(slot_factories(int(v[3], 16))):
                        self._nested(g, path, out, max(depth, 2) + 1)

        roots = (
            [
                oa
                for oa in inner
                if oa not in child
                and oa not in parent
                and self._shape(oa)
                and (prefix == "" or self._chain_ok(int(oa, 16)))
            ]
            if depth != 1
            else []
        )
        for oa in roots:
            walk(oa, prefix, 0)
        # A body that calls a container is not followed into its factory:
        # "allowedMcpServers: () => fe(() => P(qFi()))" builds the object in qFi and wraps it here.
        wraps = any(
            i.mnemonic == "call"
            and i.op_str.startswith("0x")
            and self._type_name(int(i.op_str, 16)) in CONTAINERS
            for k in reach
            for i in self._disasm(k, reach[k])
        )
        if not roots and depth < 2 and not wraps:
            for g in dict.fromkeys(self._follows(reach, calls=depth == 1)):
                self._nested(g, prefix, out, depth + 1)

    def keys(self) -> dict[str, str | None]:
        """Key path -> description. Gated fragments first, then nested keys, then the top-level
        keys of the settings object, each later source overriding an earlier one."""
        objects = self.objects
        best = None
        for a, o in objects.items():
            thunks = [e for e in o["k"] if e[1] and e[1][0] == "F"]
            if any(e[0] == "$schema" for e in o["k"]) and (
                best is None or len(thunks) > len(best[1])
            ):
                best = (a, thunks, o)
        if best is None:
            raise AotFormatError("no settings object: no object holds the key $schema")
        addr, thunks, settings = best
        # Every key is a thunk with a known address, or a spread of another object. A key that
        # the corpus could not read would vanish from the output and read as a removal.
        for key, value, _ in settings["k"]:
            spread = key == "..." and value and value[0] == "o"
            if not spread and not (value and value[0] == "F" and value[1]):
                raise AotFormatError(f"settings object {addr}: key {key} is no readable thunk")
        self._object_addrs = sorted(int(k, 16) for k in objects if not k.startswith("d"))
        top = {e[0]: self._describe(int(e[1][1], 16)) for e in thunks}
        nested: dict[str, str | None] = {}
        for e in thunks:
            self._nested(int(e[1][1], 16), e[0], nested)
        # Gated fragments: {buildGate, shape: () => ({...})}. The shape objects give top keys.
        gated: dict[str, str | None] = {}
        for a, o in objects.items():
            d = {k: v for k, v, _ in o["k"]}
            if "buildGate" not in d:
                continue
            shape = d.get("shape")
            if not (shape and shape[0] == "F" and shape[1]):
                raise AotFormatError(f"gated fragment {a}: its shape is no readable function")
            self._nested(int(shape[1], 16), "", gated)
        return {**gated, **nested, **top}

    def records(self) -> list[dict]:
        """config_key records as extractBundleSymbols makes them, sorted by symbol."""
        out = []
        for path, description in sorted(self.keys().items()):
            record = {
                "symbol": path,
                "type": "config_key",
                "category": "settings-internal" if _internal(description) else "settings",
                "evidence": "settings-schema",
            }
            if description:
                record["description"] = description
            out.append(record)
        return out


def type_getters(image: Image) -> dict[int, int]:
    """Class shape id -> the function id of the class's "type" getter. A class shape (kind 1)
    lists its methods after its keys, as (name word, reference) pairs. The high byte of the name
    word marks a method (0x20) or a getter (0x21), and its low 24 bits are the name record. A
    reference minus subheader word 0x38 is the function id."""
    sub = image.subheader
    shapes, count = sub + image.u32(sub + SHAPES), image.u32(sub + SHAPE_COUNT)
    base = image.u32(sub + FUNCTION_BASE)
    out: dict[int, int] = {}
    for sh in range(count):
        d = sub + image.u32(shapes + 4 * sh)
        if image.u32(d) & 0xF != CLASS_KIND:
            continue
        p = d + KEYS_AT + KEY_SIZE * (image.u32(d + 0x10) & 0xFFFF)
        while image.u32(p) >> 24 in METHOD_TAGS:
            word = image.u32(p)
            if word >> 24 == GETTER and image.record(word & 0xFFFFFF) == "type":
                out[sh] = image.u32(p + 4) - base
            p += 8
    return out


def _object_refs(v: Any) -> list[str]:
    """The template object addresses inside a value tree."""
    out: list[str] = []
    if isinstance(v, list):
        if len(v) == 2 and v[0] == "o" and isinstance(v[1], str) and not v[1].startswith("d"):
            out.append(v[1])
        else:
            for x in v:
                out += _object_refs(x)
    return out
