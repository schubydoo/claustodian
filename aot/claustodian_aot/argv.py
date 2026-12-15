"""CLI flags that the code compares against its arguments by hand.

A port of the JS argv rules in scripts/extract-bundle.ts and scripts/argv-scopes.ts. The JS lane
reads them in the bundle text:

- "argv-switch": a "case "--flag":" label in a hand-written parser. Its scope is the usage banner
  ("Usage: claude self-hosted-runner [options]") of the module that holds the parser.
- "argv": "process.argv.includes("--flag")" or ".indexOf".

The machine code keeps no "case" and no module. A compare of a string with a literal compiles to
one of three forms, and this reader collects the literals of all three:

- Chunk compares: an 8-byte load of the string compared with an 8-byte constant, once per chunk.
  The last chunk can overlap the one before it, and a tail can be an immediate. Literals that
  share a prefix share their head compares.
- Short compares: a 5 to 8 byte literal as one or two immediates.
- Helper compares: a call with the literal's pool offset to a helper that checks the length.

The machine code does not keep "case" apart from "===", so a flag is bound by context. A function
is bound to a banner when it loads the banner string, or reads a module slot that the banner code
fills. A compare function takes the banners of itself and of its direct callers. A flag-grammar
literal that a bound function compares is an argv-switch flag. Its scope is the union of the
banners of every function that compares it. If one of them has no banner, the scope is withheld,
because a partial scope reads as a complete one.

An "argv" flag is a string load with an "argv" property site in the 0x40 bytes before it and an
"includes" or "indexOf" site in the 0x20 bytes after it.
"""

from __future__ import annotations

import bisect
import collections
import re
import struct

from .flags import FLAG_GRAMMAR, PropertySites
from .image import AotFormatError, Image
from .shapes import REG64, Code, Helpers, find_helpers, table_slot

# The flag grammar of the compare rule. FLAG_GRAMMAR filters the records.
COMPARED = re.compile(r"--[a-z][a-z0-9-]*")
BANNER = re.compile(r"Usage:\s*claude\s+([a-z][a-z0-9 -]*?)\s*(?:\[|\\n|\n|`)")
PRINTABLE = re.compile(rb"^[\x20-\x7e]+$")
WIDTH = {"byte": 1, "word": 2, "dword": 4}
MEM = r"(\w+), (byte|word|dword) ptr \[(\w+)(?: \+ (0x[0-9a-f]+|\d+))?\]"
IMM = r"(\w+), (0x[0-9a-f]+|\d+)"
# "mov edi|esi|edx|r10d,site". The matches overlap: the scan starts at no instruction boundary,
# and a 0xba byte inside a call offset would otherwise hide the next site (2.1.347 does this).
SITE_IMM = re.compile(rb"(?s)(?=(?:\xbf|\xbe|\xba|\x41\xba)(....))")
# The cell is the same register, so the compare chain is a one-register walk.
MAX_DEPTH = 4


class Argv:
    """The argv flags of one build."""

    def __init__(self, image: Image, code: Code | None = None, helpers: Helpers | None = None):
        self.image = image
        self.code = code or Code(image)
        self.h = helpers or find_helpers(image, self.code)
        self.c, self.va = self.code.bytes, self.code.va
        self.sites = PropertySites(image)

    # --- the three compare forms ---

    def _fail_jump(self, p: int) -> tuple[int, int] | None:
        """(next unit, fail target) of the jump at p. Either "jne fail", or "je next" with a
        fall-through block of at most three moves that ends in "jmp fail"."""
        c = self.c
        if c[p] == 0x75:
            return p + 2, p + 2 + struct.unpack("<b", c[p + 1 : p + 2])[0]
        if c[p : p + 2] == b"\x0f\x85":
            return p + 6, p + 6 + struct.unpack("<i", c[p + 2 : p + 6])[0]
        if c[p] == 0x74:
            nxt, q = p + 2 + struct.unpack("<b", c[p + 1 : p + 2])[0], p + 2
        elif c[p : p + 2] == b"\x0f\x84":
            nxt, q = p + 6 + struct.unpack("<i", c[p + 2 : p + 6])[0], p + 6
        else:
            return None
        for x in list(self.code.disasm(self.va + q, 32))[:4]:
            if x.mnemonic == "jmp" and x.op_str.startswith("0x"):
                return nxt, int(x.op_str, 16) - self.va
            if x.mnemonic != "mov" or ("ptr [r" not in x.op_str and ", " not in x.op_str):
                return None
        return None

    def _chunk(self, p: int):
        """ "mov rX,[R+k]; cmp rX,[rip+C]; jne": (next, R, k, the 8 constant bytes, fail)."""
        c = self.c
        b = c[p : p + 12]
        if len(b) < 4 or b[0] not in (0x48, 0x49, 0x4C, 0x4D) or b[1] != 0x8B:
            return None
        mod, rm = b[2] >> 6, b[2] & 7
        rx = ((b[2] >> 3) & 7) + (8 if b[0] & 4 else 0)
        if mod == 1 and rm != 4:
            rb, k, q = rm + (8 if b[0] & 1 else 0), struct.unpack("<b", b[3:4])[0], p + 4
        elif mod == 0 and rm not in (4, 5):
            rb, k, q = rm + (8 if b[0] & 1 else 0), 0, p + 3
        elif len(b) >= 5 and b[0] in (0x49, 0x4D) and rm == 4 and b[3] == 0x24 and mod in (0, 1):
            # base r12 with a SIB byte
            rb = 12
            k, q = (0, p + 4) if mod == 0 else (struct.unpack("<b", b[4:5])[0], p + 5)
        else:
            return None
        d = c[q : q + 7]
        if len(d) < 7 or d[0] not in (0x48, 0x4C) or d[1] != 0x3B or (d[2] & 0xC7) != 0x05:
            return None
        if ((d[2] >> 3) & 7) + (8 if d[0] & 4 else 0) != rx:
            return None
        o = self.image.offset_of(self.va + q + 7 + struct.unpack("<i", d[3:7])[0])
        if o is None:
            return None
        j = self._fail_jump(q + 7)
        if not j:
            return None
        return j[0], REG64[rb], k, bytes(self.image.data[o : o + 8]), j[1]

    def _immediate(self, p: int, base: str):
        """ "cmp dword/word/byte [base+k],imm; jne": (next, k, bytes, fail)."""
        b = self.c[p : p + 10]
        pre, w = (1, 2) if b[0] == 0x66 else (0, None)
        rex = b[pre] == 0x41
        i = pre + (1 if rex else 0)
        op, m = b[i], b[i + 1]
        rb = (m & 7) + (8 if rex else 0)
        if op == 0x81:
            w = w or 4
        elif op == 0x80:
            w = 1
        else:
            return None
        if (m >> 3) & 7 != 7 or ((m & 7) == 4 and rb != 12):
            return None
        j = i + 2
        if (m & 7) == 4:
            if b[j] != 0x24:
                return None
            j += 1
        mod = m >> 6
        if mod == 0:
            k = 0
        elif mod == 1:
            k = struct.unpack("<b", b[j : j + 1])[0]
            j += 1
        else:
            return None
        if REG64[rb] != base:
            return None
        imm = self.c[p + j : p + j + w]
        r = self._fail_jump(p + j + w)
        return (r[0], k, imm, r[1]) if r else None

    def _register(self, p: int, base: str):
        """ "movzx/mov reg,[base+k]; cmp reg,imm; jne" (or je with a fail block)."""
        xs = list(self.code.disasm(self.va + p, 24))[:3]
        if len(xs) < 3 or xs[0].mnemonic not in ("movzx", "mov") or xs[1].mnemonic != "cmp":
            return None
        if xs[2].mnemonic not in ("jne", "je"):
            return None
        m, m2 = re.fullmatch(MEM, xs[0].op_str), re.fullmatch(IMM, xs[1].op_str)
        if not m or not m2 or m.group(3) != base or m2.group(1) != m.group(1):
            return None
        w, imm = WIDTH[m.group(2)], int(m2.group(2), 0)
        if imm >= 1 << (8 * w):
            return None
        k = int(m.group(4) or "0", 0)
        if xs[2].mnemonic == "je":
            j = self._fail_jump(xs[2].address - self.va)
            return (j[0], k, imm.to_bytes(w, "little"), j[1]) if j else None
        fail = int(xs[2].op_str, 16) - self.va
        return xs[2].address + xs[2].size - self.va, k, imm.to_bytes(w, "little"), fail

    def _terminal(self, p: int, base: str):
        """ "mov rX,[base+k]; cmp rX,[rip+C]; je SUCCESS": the last chunk, with the fail path
        falling through."""
        xs = list(self.code.disasm(self.va + p, 24))[:3]
        if len(xs) < 3 or (xs[0].mnemonic, xs[1].mnemonic, xs[2].mnemonic) != ("mov", "cmp", "je"):
            return None
        m = re.fullmatch(r"(\w+), qword ptr \[(\w+)(?: \+ (0x[0-9a-f]+|\d+))?\]", xs[0].op_str)
        if not m or m.group(2) != base:
            return None
        m2 = re.fullmatch(r"(\w+), qword ptr \[rip \+ (0x[0-9a-f]+)\]", xs[1].op_str)
        if not m2 or m2.group(1) != m.group(1):
            return None
        o = self.image.offset_of(xs[1].address + xs[1].size + int(m2.group(2), 16))
        if o is None:
            return None
        return int(m.group(3) or "0", 0), bytes(self.image.data[o : o + 8])

    def _step(self, p: int, base: str):
        v = self._chunk(p)
        if v and v[1] == base:
            return v[0], v[2], v[3], v[4]
        if p + 10 < len(self.c):
            w = self._immediate(p, base)
            if w:
                return w
        return self._register(p, base)

    def chunk_compares(self) -> dict[str, list[int]]:
        """Literal -> the addresses of its compare chains."""
        out: dict[str, list[int]] = collections.defaultdict(list)

        def emit(parts: list, at: int) -> None:
            if any(k < 0 for k, _ in parts):
                return
            n = max(k + len(b) for k, b in parts)
            text, have = bytearray(n), [False] * n
            for k, b in parts:
                for x, byte in enumerate(b):
                    if have[k + x] and text[k + x] != byte:
                        return
                    text[k + x], have[k + x] = byte, True
            if not all(have):
                return
            try:
                t = text.decode("ascii")
            except UnicodeDecodeError:
                return
            if t.isprintable() and at not in out[t]:
                out[t].append(at)

        def walk(p: int, base: str, parts: list, at: int, depth: int) -> None:
            # A fail target that starts another compare at the same offset is a sibling branch
            # of the prefix tree. It shares the parts before the failing unit.
            while True:
                u = self._step(p, base)
                if not u:
                    break
                if depth < MAX_DEPTH and u[1] > 0:
                    alt = self._step(u[3], base)
                    if alt and alt[1] == u[1]:
                        walk(u[3], base, list(parts), at, depth + 1)
                parts.append((u[1], u[2]))
                p = u[0]
            t = self._terminal(p, base)
            if t:
                parts.append(t)
            if parts:
                emit(parts, at)

        for h in re.finditer(rb"(?s)[\x48\x4c]\x3b[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]", self.c):
            q = h.start()
            for back in (3, 4, 5):
                u = self._chunk(q - back)
                if u and u[0] > q:
                    break
            else:
                continue
            if u[2] == 0:
                walk(q - back, u[1], [], self.va + q - back, 0)
        return out

    def short_compares(self) -> dict[str, list[int]]:
        """5 to 8 byte literals: "movabs r10,imm64; call", or "cmp dword [R],imm32; jne; cmp
        dword [R+k],imm32" where the two reads overlap."""
        c, va = self.c, self.va
        out: dict[str, list[int]] = collections.defaultdict(list)
        for h in re.finditer(rb"(?s)(?=\x49\xba(.{8})\xe8)", c):
            if PRINTABLE.match(h.group(1)):
                out[h.group(1).decode()].append(va + h.start())
        pair = re.compile(
            rb"(?s)(?=(\x41)?\x81([\x38-\x3b\x3e\x3f])(.{4})\x0f?[\x75\x85].{1,4}?"
            rb"(\x41)?\x81([\x78-\x7b\x7e\x7f])([\x01-\x03])(.{4}))"
        )
        for h in pair.finditer(c):
            if (h.group(1) is None) != (h.group(4) is None):
                continue
            if (h.group(2)[0] & 7) != (h.group(5)[0] & 7):
                continue
            a, k, b = h.group(3), h.group(6)[0], h.group(7)
            if a[k:] != b[: 4 - k]:
                continue
            t = a + b[4 - k :]
            if PRINTABLE.match(t):
                out[t.decode()].append(va + h.start())
        return out

    def helper_compares(self) -> dict[str, list[int]]:
        """ "mov edi,pool offset; call H", where H checks "cmp dword [R+4],length" and adds
        the pool base slot to edi: "mov r10d,edi; add r10,[r13+P]". The literal is
        pool[offset:offset+length]. P is read from the code, because a release can move it
        (2.1.347 moved it from 0x1ab0 to 0x18a8)."""
        c, va = self.c, self.va
        pool_slot = f"{table_slot(c, rb'(?s)\x41\x89\xfa\x4d\x03\x95(....)', 'pool base'):#x}]"
        calls: dict[int, list] = collections.defaultdict(list)
        for m in re.finditer(rb"(?s)(?=([\xb8-\xbf])(....)\xe8(....))", c):
            t = va + m.start() + 10 + struct.unpack("<i", m.group(3))[0]
            if va <= t < va + len(c):
                calls[t].append(
                    (va + m.start(), m.group(1)[0] - 0xB8, struct.unpack("<I", m.group(2))[0])
                )
        out: dict[str, list[int]] = collections.defaultdict(list)
        data, pool = self.image.data, self.image.pool
        helpers = 0
        for t, sites in calls.items():
            if len(sites) < 2:
                continue
            ins = list(self.code.disasm(t, 120))[:16]
            if pool_slot not in " ; ".join(f"{i.mnemonic} {i.op_str}" for i in ins):
                continue
            helpers += 1
            length = None
            for i in ins:
                m = re.fullmatch(r"dword ptr \[r\w+ \+ 4\], (0x[0-9a-f]+|\d+)", i.op_str)
                if i.mnemonic == "cmp" and m:
                    length = int(m.group(1), 0)
                    break
            if length is None:
                raise AotFormatError(f"compare helper at {t:#x} checks no length")
            for site, reg, imm in sites:
                if REG64[reg] != "rdi":
                    continue
                raw = bytes(data[pool + imm : pool + imm + length])
                try:
                    out[raw.decode("ascii")].append(site)
                except UnicodeDecodeError:
                    continue
        if not helpers:
            raise AotFormatError(f"no compare helper adds the pool base slot {pool_slot[:-1]}")
        return out

    # --- banners ---

    def _graph(self) -> None:
        c, va = self.c, self.va
        starts = {va + m.start() for m in re.finditer(rb"\x55\x48\x89\xe5", c)}
        starts |= {
            va + m.start() + 1
            for m in re.finditer(rb"[\xc3\xf4]\x55", c)
            if self.code.decodes(va + m.start() + 1)
        }
        self.anchors = sorted(starts)
        self.callers: dict[int, set[int]] = collections.defaultdict(set)
        for m in re.finditer(rb"(?s)(?=\xe8(....))", c):
            t = va + m.start() + 5 + struct.unpack("<i", m.group(1))[0]
            if t in starts:
                self.callers[t].add(self._function(va + m.start()))

    def _function(self, a: int) -> int:
        return self.anchors[bisect.bisect_right(self.anchors, a) - 1]

    def _banners(self) -> dict[int, set[str]]:
        """Function -> the banners it loads, or reads from a module slot."""
        c, va = self.c, self.va
        found: dict[int, set[str]] = collections.defaultdict(set)
        slots: dict[int, set[str]] = collections.defaultdict(set)
        for i in range(self.image.constant_count):
            try:
                t = self.image.constant(i).text
            except (IndexError, AotFormatError):
                continue
            if "Usage:" not in t:
                continue
            names = {m.group(1) for m in BANNER.finditer(t)}
            if not names:
                continue
            for h in re.finditer(re.escape(struct.pack("<I", i)), c):
                p = h.start()
                if 0xB8 <= c[p - 1] < 0xC0 or (c[p - 2] == 0x41 and 0xB8 <= c[p - 1] < 0xC0):
                    found[self._function(va + p)] |= names
                # The banner init code stores the string into a module slot: mov [r13+d],R.
                m = re.search(
                    rb"(?s)[\x49\x4d]\x89[\x85\x8d\x95\x9d\xa5\xad\xb5\xbd](....)", c[p : p + 48]
                )
                if m:
                    slots[struct.unpack("<i", m.group(1))[0]] |= names
        for d, names in slots.items():
            pat = rb"(?s)[\x49\x4d]\x8b[\x85\x8d\x95\x9d\xa5\xad\xb5\xbd]" + re.escape(
                struct.pack("<i", d)
            )
            for h in re.finditer(pat, c):
                found[self._function(va + h.start())] |= names
        if not found:
            raise AotFormatError("no function loads a usage banner")
        return found

    def switch_flags(self) -> dict[str, list[str] | None]:
        """argv-switch flag -> its scopes, or None when one compare function has no banner."""
        self._graph()
        banners = self._banners()

        def scope(f: int) -> set[str]:
            own = set(banners.get(f, set()))
            for caller in self.callers.get(f, ()):
                own |= banners.get(caller, set())
            return own

        compared: dict[str, set[int]] = collections.defaultdict(set)
        for literals in (self.chunk_compares(), self.short_compares(), self.helper_compares()):
            for text, sites in literals.items():
                if COMPARED.fullmatch(text):
                    compared[text].update(self._function(a) for a in sites)
        if not compared:
            raise AotFormatError("no flag-grammar literal is compared")
        out: dict[str, list[str] | None] = {}
        for flag, fns in compared.items():
            scopes = [scope(f) for f in fns]
            if not any(scopes):
                continue
            out[flag] = sorted(set().union(*scopes)) if all(scopes) else None
        return out

    # --- argv.includes ---

    def includes_flags(self) -> set[str]:
        c, va = self.c, self.va

        def names(lo: int, hi: int) -> list[str | None]:
            return [
                self.sites.name(struct.unpack("<I", m.group(1))[0])
                for m in SITE_IMM.finditer(c[lo - va : hi - va])
            ]

        loaders = set(self.h.loadreg)
        found = set()
        for m in re.finditer(rb"(?s)(?=[\xb8-\xbf](....)\xe8(....))", c):
            a = va + m.start()
            if a + 10 + struct.unpack("<i", m.group(2))[0] not in loaders:
                continue
            try:
                text = self.image.constant(struct.unpack("<I", m.group(1))[0]).text
            except (IndexError, AotFormatError):
                continue
            if not COMPARED.fullmatch(text) or text in found:
                continue
            if "argv" in names(a - 0x40, a) and any(
                n in ("includes", "indexOf") for n in names(a, a + 0x20)
            ):
                found.add(text)
        return found

    def records(self) -> list[dict]:
        """The argv and argv-switch records, sorted by symbol. A flag with both labels is argv,
        as in the JS rule, where a switch case never relabels a flag. Registration (flags.py)
        outranks both, which the caller applies."""
        argv = {f for f in self.includes_flags() if FLAG_GRAMMAR.fullmatch(f)}
        switch = {f: s for f, s in self.switch_flags().items() if FLAG_GRAMMAR.fullmatch(f)}
        out = []
        for flag in sorted(argv | set(switch)):
            record: dict[str, object] = {"symbol": flag, "type": "cli_flag", "category": "cli"}
            if flag in argv:
                record["evidence"] = "argv"
            else:
                record["evidence"] = "argv-switch"
                if switch[flag]:
                    record["scopes"] = switch[flag]
            out.append(record)
        return out
