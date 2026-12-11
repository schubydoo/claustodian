"""CLI flags that commander registers: the flag names, their descriptions and the hidden flags.

A port of the JS rules in scripts/extract-bundle.ts (extractFlags for the registration label,
extractFlagDescriptions and extractHiddenFlags). The JS rules read the calls in the bundle text:
".option(spec, description)", ".requiredOption(...)", ".addOption(new Option(spec, description))"
and ".hideHelp()". Here the same calls are read from the machine code:

- A spec is a string constant with the flag grammar of a commander spec ("-p, --print <text>").
  A string load of a spec counts when an option-family property site, an option-family method
  stub or the Option constructor follows within the next three string loads.
- The Option constructor is the call that most often follows a spec load and comes before an
  "addOption" site.
- The description is the next string load after the spec, when it loads before the first real
  call. ".requiredOption" gives no description, as in the JS rule.
- ".option(...pair)" passes a constant [spec, description] cell. A module slot holds the cell.
- A hidden Option stores true at one field of the new Option ("hideHelp" inlined), or calls a
  method through a "hideHelp" site. The field is the one that the stores of true after the
  constructor name most often.
- A flag gets a description only when all its registrations agree on one text. A description
  built at run time ("`Effort level (${levels})`") can differ from every constant one, so a flag
  with one gets no description, as in the JS rule. The constructor takes its description in
  rdx, so a run-time value there is seen. A method call (".option") passes its arguments in
  registers that vary by call site. So an option-family registration whose description this
  reader cannot read also withholds the description. "requiredOption" gives none in any case.
"""

from __future__ import annotations

import bisect
import collections
import re
import struct

from .image import AotFormatError, Image
from .shapes import Code, Helpers, find_helpers, norm

# The JS OPTION_SPEC grammar: flags separated by commas or spaces, an alias in brackets
# ("--allowedTools, [--allowed-tools]"), then an optional argument placeholder.
SPEC = re.compile(
    r"^-{1,2}[A-Za-z][A-Za-z0-9-]*(?:(?:\s*,\s*|\s+)\[?\s*-{1,2}[A-Za-z][A-Za-z0-9-]*\s*\]?)*"
    r"(?:\s+[<[][^>\]]*[>\]])?$"
)
FAMILY = frozenset({"option", "requiredOption", "addOption"})
FLAG_GRAMMAR = re.compile(r"--[a-z][a-z0-9-]+")
# A description that starts like a flag is the next spec, not a description.
FLAG_LIKE = re.compile(r"^-{1,2}[a-z]")
# The JS FLAG_TOKEN: every long flag in the spec.
TOKEN = re.compile(r"--[A-Za-z][A-Za-z0-9-]*")
# The window after a spec load that its own calls fall into.
WINDOW = 0x80
# A spec load and the next one are at most this far apart in one registration.
SPAN = 400
SLOT_READ = re.compile(rb"(?s)\x49\x8b[\x85\x8d\x95\x9d\xb5\xbd](....)")
STACK_STORE = re.compile(r"qword ptr \[(rbp|rsp) ([+-]) (0x[0-9a-f]+|\d+)\], (\w+)")
STACK_LOAD = re.compile(r"(\w+), qword ptr \[(rbp|rsp) ([+-]) (0x[0-9a-f]+|\d+)\]")
STORE_TRUE = re.compile(r"qword ptr \[(\w+) \+ (0x[0-9a-f]+)\], 7")
SPILL_LOAD = re.compile(r"rsi, qword ptr \[(rbp - (?:0x[0-9a-f]+|\d+))\]")
ID32 = {"eax": "rax", "ebx": "rbx", "ecx": "rcx", "edx": "rdx", "esi": "rsi", "edi": "rdi"}
CALLER_SAVED = ("rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11")
# JavaScriptCore keeps undefined as the immediate 10, and r14 holds 0.
UNDEFINED = "edx, [r14 + 0xa]"


def spec_flags(spec: str) -> list[str]:
    """The long flags of a spec, bracketed aliases included."""
    return TOKEN.findall(spec)


class Flags:
    """The registered flags of one build."""

    def __init__(self, image: Image, code: Code | None = None, helpers: Helpers | None = None):
        self.image = image
        self.code = code or Code(image)
        self.h = helpers or find_helpers(image, self.code)
        self.c, self.va = self.code.bytes, self.code.va
        self.sites = PropertySites(image)
        self._consts: dict[int, str | None] = {}
        self._leaf: dict[int, bool] = {}
        self.loaders = set(self.h.loadreg)
        if not self.loaders:
            raise AotFormatError("no string loader found")
        self._scan_calls()

    # --- strings, calls and sites ---

    def _const(self, i: int) -> str | None:
        if i not in self._consts:
            try:
                self._consts[i] = self.image.constant(i).text
            except (IndexError, AotFormatError):
                self._consts[i] = None
        return self._consts[i]

    def _is_spec(self, i: int) -> bool:
        t = self._const(i)
        return isinstance(t, str) and bool(SPEC.match(t))

    def _scan_calls(self) -> None:
        c, va = self.c, self.va
        # "mov r32,imm32; call rel32": string loads and property site loads.
        movcall = []
        for m in re.finditer(rb"(?s)(\x41?)([\xb8-\xbf])(....)\xe8(....)", c):
            imm = int.from_bytes(m.group(3), "little")
            t = va + m.end() + int.from_bytes(m.group(4), "little", signed=True)
            movcall.append((va + m.start(), imm, t))
        n = self.image.constant_count
        self.strload = sorted((a, i) for a, i, t in movcall if t in self.loaders and i < n)
        self.load_addrs = [a for a, _ in self.strload]
        self.next_load = {
            a: self.strload[k + 1][0] if k + 1 < len(self.strload) else a + SPAN
            for k, (a, _) in enumerate(self.strload)
        }
        # Per-record stubs: "mov r10d,record; jmp". A call to one calls that method by name.
        self.stub = {}
        for m in re.finditer(rb"(?s)\x41\xba(....)\xe9(....)", c):
            self.stub[va + m.start()] = self._record(int.from_bytes(m.group(1), "little"))
        self.calls = [
            (va + m.start(), va + m.end() + int.from_bytes(m.group(1), "little", signed=True))
            for m in re.finditer(rb"(?s)\xe8(....)", c)
        ]
        self.call_addrs = [a for a, _ in self.calls]
        self.sitemov = [(a, name) for a, i, _ in movcall if (name := self.sites.name(i))]
        self.site_addrs = [a for a, _ in self.sitemov]

    def _record(self, r: int) -> str | None:
        try:
            return self.image.record(r)
        except (IndexError, AotFormatError):
            return None

    def _calls_in(self, a: int, b: int) -> list[tuple[int, int]]:
        i, j = bisect.bisect_left(self.call_addrs, a), bisect.bisect_left(self.call_addrs, b)
        return self.calls[i:j]

    def _sites_in(self, a: int, b: int) -> list[tuple[int, str]]:
        i, j = bisect.bisect_left(self.site_addrs, a), bisect.bisect_left(self.site_addrs, b)
        return self.sitemov[i:j]

    def _real_calls(self, a: int, b: int) -> list[tuple[int, int]]:
        """Calls after the load at a, into the code section, that load no string. The call list
        is a byte scan, so an e8 byte inside the load's immediate is a phantom call."""
        end = self.va + len(self.c)
        return [
            x
            for x in self._calls_in(a + 5, b)
            if x[1] not in self.loaders and self.va <= x[1] < end
        ]

    def _is_leaf(self, t: int) -> bool:
        """A helper that writes no rax and calls nothing before its return keeps rax."""
        if t not in self._leaf:
            ok = False
            for ins in self.code.disasm(t, 0x80):
                mn = ins.mnemonic
                if mn == "ret":
                    ok = True
                    break
                if mn in ("call", "jmp"):
                    break
                if mn.startswith("j") or mn in ("cmp", "test", "push"):
                    continue
                if mn == "pop":
                    if ins.op_str != "r11":
                        break
                    continue
                dest = ins.op_str.split(",")[0].strip()
                if dest in ("rax", "eax", "ax", "al") or mn in (
                    "xchg", "cmpxchg", "mul", "div", "imul", "cdq", "cqo"
                ):  # fmt: skip
                    break
            self._leaf[t] = ok
        return self._leaf[t]

    # --- the Option constructor and the constant cells ---

    def _constructor(self) -> int:
        votes: collections.Counter = collections.Counter()
        for a, i in self.strload:
            if not self._is_spec(i):
                continue
            end = min(self.next_load.get(self.next_load[a], a + SPAN), a + SPAN)
            cs = [x for x in self._calls_in(a + 5, end) if x[1] not in self.loaders]
            if cs and any(n == "addOption" for _, n in self._sites_in(cs[0][0], end + 0x40)):
                votes[cs[0][1]] += 1
        if not votes:
            raise AotFormatError("no Option constructor: no spec load is followed by addOption")
        return votes.most_common(1)[0][0]

    def _pairs(self) -> dict[int, list[tuple[str, str]]]:
        """Module slot -> the [spec, description] cells that "mov edi,c; call cell_loader;
        mov [r13+slot],rcx" stores there."""
        img, out = self.image, collections.defaultdict(list)
        sub = img.subheader
        table, base = sub + img.u32(sub + 0x214), img.u32(sub + 0x20C)
        for m in re.finditer(rb"(?s)\xbf(....)\xe8(....)\x49\x89\x8d(....)", self.c):
            t = self.va + m.start() + 10 + int.from_bytes(m.group(2), "little", signed=True)
            if t != self.h.cell_loader:
                continue
            cell = int.from_bytes(m.group(1), "little")
            el = self._cell(table, base, cell)
            if el and len(el) == 2 and all(isinstance(x, str) for x in el) and SPEC.match(el[0]):
                out[int.from_bytes(m.group(3), "little", signed=True)].append((el[0], el[1]))
        return out

    def _cell(self, table: int, base: int, cell: int) -> list | None:
        img = self.image
        if not 0 <= table + cell <= len(img.data) - 4:
            return None
        a = img.subheader + base + img.u32(table + cell) * 8
        if not 0 <= a <= len(img.data) - 16:
            return None
        n, tag, n2, n3 = struct.unpack_from("<IIII", img.data, a)
        if not (tag == 0x48 and n == n2 == n3 and 0 < n < 100000) or a + 16 + 8 * n > len(img.data):
            return None
        out = []
        for k in range(n):
            v = img.u64(a + 16 + 8 * k)
            out.append(self._const((v >> 3) - 1) if v and v & 7 == 0 else None)
        return out

    # --- registrations ---

    def _evidence(self, a: int, ctor: int) -> str | None:
        """How the spec load at a is registered, or None."""
        first = self._real_calls(a, a + WINDOW)[:1]
        if first and first[0][1] == ctor:
            # new Option(spec, description) directly: the constructor decides.
            return "new Option"
        k: int | None = a
        for _ in range(3):  # the spec load, the description load, then the call
            assert k is not None
            end = min(self.next_load.get(k, k + SPAN), k + SPAN) + 5
            for _, n in self._sites_in(k, end):
                if n in FAMILY:
                    return "call:" + n
            for _, t in self._calls_in(k, end):
                if self.stub.get(t) in FAMILY:
                    return "stub:" + str(self.stub[t])
                if t == ctor:
                    return "new Option"
            k = self.next_load.get(k)
            if k is None:
                break
        return None

    def _description(self, a: int, evidence: str) -> str | None:
        j = bisect.bisect_left(self.load_addrs, a)
        if j + 1 >= len(self.strload) or "requiredOption" in evidence:
            return None
        at, i = self.strload[j + 1]
        d = self._const(i)
        if not isinstance(d, str) or FLAG_LIKE.match(d):
            return None
        # The description is an argument, so it loads before the first real call.
        fc = self._real_calls(a, a + WINDOW)
        return None if fc and at > fc[0][0] else d

    def _description_argument(self, a: int, call: int) -> str:
        """What the constructor call at `call` takes as its description, the third argument
        (rdx): "constant", "undefined" (no description) or "runtime" (built at run time). The
        last write to rdx after the spec load at a decides. A string load, or a copy of one, is
        a constant. A copy of any other register, or a stack slot, is a run-time value. Any other
        write, or no write, throws."""
        strings: set[str] = set()
        state = None
        for ins in self.code.disasm(a, call - a):
            mn, o = ins.mnemonic, ins.op_str
            if mn == "call":
                t = int(o, 16) if o.startswith("0x") else None
                if t in self.loaders:
                    reg = self.h.loadreg[t]
                    strings.add(reg)
                    if reg == "rdx":
                        state = "constant"
                else:
                    strings.difference_update(CALLER_SAVED)
                    state = None if state is None else "call"
                continue
            dest = norm(o.split(",")[0].strip())
            if dest != "rdx":
                m = re.fullmatch(r"(\w+), (\w+)", o)
                if mn == "mov" and m:
                    src = norm(m.group(2))
                    (strings.add if src in strings else strings.discard)(norm(m.group(1)))
                elif mn in ("mov", "lea") and dest in strings:
                    strings.discard(dest)
                continue
            m = re.fullmatch(r"(\w+), (\w+)", o)
            if mn == "mov" and re.fullmatch(r"(?:rdx|edx), 0x[0-9a-f]+", o):
                state = "load-id"  # the id of the next string load
            elif mn == "mov" and m:
                state = "constant" if norm(m.group(2)) in strings else "runtime"
            elif mn == "lea" and o == UNDEFINED:
                state = "undefined"
            elif mn == "mov" and re.fullmatch(r"rdx, qword ptr \[(?:rbp|rsp)[^\]]*\]", o):
                state = "runtime"
            else:
                raise AotFormatError(
                    f"Option constructor at {call:#x}: unknown description write {mn} {o}"
                )
        if state not in ("constant", "undefined", "runtime"):
            raise AotFormatError(f"Option constructor at {call:#x}: no description argument found")
        return state

    def _hide(self, a: int, ctor: int, used: set[int], stores: collections.Counter):
        """How the Option built for the spec at a hides itself: "call", a field offset that
        receives true, or False. The constructor of this spec is the first real call after its
        string loads. A later one belongs to the next flag."""
        nspec = next(
            (
                x
                for x, i in self.strload[bisect.bisect_right(self.load_addrs, a) :]
                if self._is_spec(i)
            ),
            a + 0x400,
        )
        calls = self._real_calls(a, min(a + WINDOW, nspec))
        if not calls or calls[0][1] != ctor:
            return False
        used.add(calls[0][0])
        hid: object = False
        held = {"rax"}  # the registers and stack slots that hold the new Option
        for ins in self.code.disasm(calls[0][0] + 5, 0x200):
            mn, o = ins.mnemonic, ins.op_str
            if ins.address >= nspec or mn in ("ret", "jmp") or not held:
                break
            if mn == "call":
                if any(n == "hideHelp" for _, n in self._sites_in(ins.address - 8, ins.address)):
                    hid = "call"
                    continue
                t = int(o, 16) if o.startswith("0x") else None
                if t and self._is_leaf(t):
                    continue
                # A chained method (.choices, .argParser) returns the Option it was called on.
                if "rdi" in held:
                    held.add("rax")
                else:
                    held.discard("rax")
                continue
            m = STACK_STORE.fullmatch(o)
            if mn == "mov" and m:
                key = m.group(1) + m.group(2) + m.group(3)
                (held.add if m.group(4) in held else held.discard)(key)
                continue
            m = STACK_LOAD.fullmatch(o)
            if mn == "mov" and m:
                key = m.group(2) + m.group(3) + m.group(4)
                (held.add if key in held else held.discard)(m.group(1))
                continue
            m = STORE_TRUE.fullmatch(o) if mn == "mov" else None
            if m and m.group(1) in held:
                off = int(m.group(2), 16)
                stores[off] += 1
                hid = off
                continue
            m = re.fullmatch(r"(\w+), (\w+)", o)
            if mn == "mov" and m and m.group(2) in held:
                held.add(m.group(1))
                continue
            m = re.match(r"(\w+)", o)
            if (
                m
                and mn not in ("cmp", "test", "push")
                and not o.startswith(("qword ptr", "dword ptr", "byte ptr", "word ptr"))
            ):
                held.discard(m.group(1))
        return hid

    def _spilled(self, ctor: int, used: set[int]):
        """new Option(spec, description) whose spec is a stack reload ("mov rsi,[rbp-X]"),
        because the compiler loaded the literal once earlier in the function. The spec is the
        last spec load stored into that slot, with no other store to the slot before the call.
        Yields (constructor call, spec, description, hidden)."""
        for ca, ct in self.calls:
            if ct != ctor or ca in used:
                continue
            pre = list(self.code.disasm(ca - 0x18, 0x1D))
            if not pre or pre[-1].address != ca:
                continue
            slot = next(
                (
                    m.group(1)
                    for i in reversed(pre[:-1])
                    if i.mnemonic == "mov" and (m := SPILL_LOAD.fullmatch(i.op_str))
                ),
                None,
            )
            if not slot:
                continue
            spec = self._spill_source(ca, slot)
            if not spec:
                continue
            d = None
            if any(x[1] in self.loaders for x in self._calls_in(ca - 0x30, ca)):
                k = bisect.bisect_left(self.load_addrs, ca) - 1
                t = self._const(self.strload[k][1]) if k >= 0 else None
                d = t if isinstance(t, str) and not SPEC.match(t) else None
            hid: object = False
            if any(n == "hideHelp" for _, n in self._sites_in(ca + 5, ca + 0x18)):
                hid = "call"
            for ins in self.code.disasm(ca + 5, 0x20):
                m = re.fullmatch(r"qword ptr \[rax \+ (0x[0-9a-f]+)\], 7", ins.op_str)
                if ins.mnemonic == "mov" and m:
                    hid = int(m.group(1), 16)
                    break
                if ins.mnemonic == "call":
                    break
            yield ca, spec, d, hid

    def _spill_source(self, ca: int, slot: str) -> str | None:
        j = bisect.bisect_left(self.load_addrs, ca)
        for x, i in reversed(self.strload[max(0, j - 400) : j]):
            if ca - x > 0x4000:
                return None
            ins = list(self.code.disasm(x, 0x40))
            if len(ins) < 3 or ins[1].mnemonic != "call":
                continue
            # A loader returns in its input register: "mov edi,imm; call" gives rdi.
            r0 = ins[0].op_str.split(",")[0]
            held = {"rax", ID32.get(r0, r0[:-1] if r0.endswith("d") else r0)}
            store = None
            for k in ins[2:10]:
                m = re.fullmatch(r"(\w+), (\w+)", k.op_str)
                if (
                    k.mnemonic == "mov"
                    and k.op_str.startswith(f"qword ptr [{slot}], ")
                    and k.op_str.split(", ")[1] in held
                ):
                    store = k
                    break
                if k.mnemonic == "mov" and m and m.group(2) in held:
                    held.add(m.group(1))
                    continue
                if k.mnemonic in ("call", "ret", "jmp"):
                    break
            if store is None:
                continue
            t = self._const(i)
            if not (isinstance(t, str) and SPEC.match(t)):
                return None  # the slot held something else
            start = store.address + store.size
            body = list(self.code.disasm(start, ca - start))
            if (
                body
                and body[-1].address + body[-1].size == ca
                and not any(b.op_str.startswith(f"qword ptr [{slot}],") for b in body)
            ):
                return t
            return None
        return None

    def scan(self) -> tuple[dict[str, list], dict[str, set[str]], set[str]]:
        """(flag token -> its registrations, flag token -> its descriptions, hidden tokens). A flag
        with a registration whose description this reader cannot read has no descriptions."""
        ctor = self._constructor()
        regs: dict[str, list] = collections.defaultdict(list)
        descs: dict[str, set[str]] = collections.defaultdict(set)
        hides: dict[str, set] = collections.defaultdict(set)
        unknown: set[str] = set()  # flags with a description that this reader cannot read
        used: set[int] = set()
        stores: collections.Counter = collections.Counter()

        def add(spec: str, at: int, how: str, d: str | None, hid: object) -> None:
            for flag in spec_flags(spec):
                regs[flag].append((at, how))
                if d is not None:
                    descs[flag].add(d)
                if hid is not False:
                    hides[flag].add(hid)

        for a, i in self.strload:
            if not self._is_spec(i):
                continue
            ev = self._evidence(a, ctor)
            if ev is None:
                continue
            spec = self._const(i)
            assert spec is not None
            d = self._description(a, ev)
            first = self._real_calls(a, a + WINDOW)[:1]
            if first and first[0][1] == ctor:
                arg = self._description_argument(a, first[0][0])
                if arg == "runtime" or (arg == "constant" and d is None):
                    unknown.update(spec_flags(spec))
            elif d is None and "requiredOption" not in ev:
                # A method call passes its arguments in registers that vary by call site, so a
                # missing argument and a computed one look the same here.
                unknown.update(spec_flags(spec))
            # .option() makes no Option object, so it cannot hide.
            hid = (
                self._hide(a, ctor, used, stores)
                if ("addOption" in ev or ev == "new Option")
                else False
            )
            add(spec, a, ev, d, hid)
        # .option(...pair): an option-family site, then a read of a slot that holds a pair, with
        # no other site between them. The pair passes the description too.
        pairs = self._pairs()
        for a, n in self.sitemov:
            if n not in FAMILY:
                continue
            m = SLOT_READ.search(self.c, a - self.va, a - self.va + 0x60)
            if not m or self._sites_in(a + 1, self.va + m.start()):
                continue
            slot = int.from_bytes(m.group(1), "little", signed=True)
            for spec, d in set(pairs.get(slot, ())):
                keep = "requiredOption" not in n and not FLAG_LIKE.match(d)
                add(spec, a, "spread:" + n, d if keep else None, False)
        for ca, spec, d, hid in self._spilled(ctor, used):
            if d is None:
                unknown.update(spec_flags(spec))
            add(spec, ca, "new Option (spilled spec)", d, hid)
        if not stores:
            raise AotFormatError("no Option field receives true after the constructor")
        field = stores.most_common(1)[0][0]
        hidden = {f for f, s in hides.items() if field in s or "call" in s}
        for flag in unknown:
            descs[flag] = set()
        return regs, descs, hidden

    def records(self) -> list[dict]:
        """The registration records, sorted by symbol."""
        regs, descs, hidden = self.scan()
        out = []
        for flag in sorted(f for f in regs if FLAG_GRAMMAR.fullmatch(f)):
            record: dict[str, object] = {
                "symbol": flag,
                "type": "cli_flag",
                "category": "cli",
                "evidence": "registration",
            }
            d = descs.get(flag)
            if d and len(d) == 1:
                record["description"] = next(iter(d))
            if flag in hidden:
                record["hidden"] = True
            out.append(record)
        if not out:
            raise AotFormatError("no registered flag found")
        return out


class PropertySites:
    """The property site table. A site id names the property that a call reads by name."""

    def __init__(self, image: Image) -> None:
        self.image = image
        sub = image.subheader
        # The base of the site ids, as the runtime computes it from four subheader words.
        f = [image.u32(sub + k) for k in (0xC, 0x10, 0x14, 0x18)]
        x = (((f[0] * 4 + 0x60004) & 0x7FFFFFFF8) + 0x3FF8 + f[1] * 0x18) & 0x7FFFFFC000
        x += 0x3FF0 + f[2] * 0x10 + ((f[3] + 0x3FFF) & 0x1FFFFC000)
        self.base = x & 0xFFFFFFC000
        self.table = image.header + image.u32(image.header + 0xF0)
        self.count = image.u32(image.header + 0xF4) // 2

    def name(self, v: int) -> str | None:
        """The property name of site id v, or None if v is no site id."""
        if not self.base <= v < self.base + 2 * self.count:
            return None
        at = self.table + v - self.base
        prop = struct.unpack_from("<H", self.image.data, at)[0]
        if prop == 0xFFFF:
            prop = self.image.u32(at + 2)
        try:
            return self.image.record(prop)
        except (IndexError, AotFormatError):
            return None
