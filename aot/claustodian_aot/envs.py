"""The env-registry entries of a native build and their declared types, ported from the JS
rule in scripts/extract-bundle.ts.

The JS bundle builds every registry entry from one builder object: U.str(), U.rawStr(), U.bool(),
U.triBool() and U.int() return five shared descriptor objects, and U.int(n), U.triBoolOr(),
U.names() and U.enum() build a fresh one. The native build inlines the builder methods, so a type
comes from the value that module init code stores into the entry's slot:

1. Key to slot. An ALL-CAPS key of an export map has a getter closure "mov rax,[r13+D]; ret".
2. Slot to value. Each store "mov [r13+D],R" is found by its bytes. A forward walk over the
   storing function gives the value that R holds there: a module slot load, a string, a new
   object or a call result.
3. Shared descriptors. The five most used module slots hold str, rawStr, bool, triBool and int, in
   source order, as one run of 8-byte steps.
4. Fresh descriptors. A new {parse} object follows "mov edi,FID; call CREATOR" twice: first the
   inner closure, then the shared parse wrapper. The wrapper is the closure that most {parse}
   allocations create last. The inner closures follow it in source order: wrapper + 1 is int,
   + 2 triBoolOr, + 3 names and + 4 enum.

A key whose value is neither a shared nor a fresh descriptor belongs to another export map.

accessor_names ports the accessor-map rule: the getter keys of an export map that holds a proven
env name. child_env_names ports the child-env rule of scripts/child-env.ts: the keys of an object
that reaches an env site.
"""

from __future__ import annotations

import bisect
import collections
import itertools
import re
import struct
from collections.abc import Callable
from typing import Any

from .image import Image
from .shapes import Code, Helpers, norm

ENV_NAME = re.compile(r"[A-Z][A-Z0-9_]{2,}")
GETTER = re.compile(r"rax, qword ptr \[r13 ([-+]) (0x[0-9a-f]+)\]")
SLOT = re.compile(r"qword ptr \[r13 ([-+]) (0x[0-9a-f]+)\]")
# A stack slot, of any width. The address text is the key, so a write of any width replaces it.
STACK = re.compile(r"(?:\w+ ptr )?(\[(?:rsp|rbp)[^\]]*\])")
# "mov [r13+D],R": REX 49 or 4d, 89, a modrm byte with mod 10 and rm 101.
SLOT_STORE = re.compile(rb"(?s)([\x49\x4d])\x89([\x85\x8d\x95\x9d\xa5\xad\xb5\xbd])(....)")
PROLOGUE = re.compile(rb"\x55\x48\x89\xe5")
# "mov edi,FID; call", with at most one 3-byte register move between them. The search is by
# bytes, because a decode that starts in the middle of an instruction loses sync.
CREATE = re.compile(rb"(?s)\xbf(....)(?:[\x48\x49\x4c\x4d][\x89\x8b][\xc0-\xff])?\xe8")
CREATE_WINDOW = 0x70
REG64 = ("rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
         "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15")  # fmt: skip
CALLER_SAVED = ("rax", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11")
SHARED_TYPES = ("str", "rawStr", "bool", "triBool", "int")
FRESH_TYPES = ("int", "triBoolOr", "names", "enum")
MIN_SHARED_USES = 10


class EnvRegistryError(ValueError):
    pass


class AccessorMapError(ValueError):
    pass


class ChildEnvError(ValueError):
    pass


ENV_SITE = re.compile(r"env|[a-z][A-Za-z0-9]*Env")
# How far the walk follows a value through call arguments and captures, and spreads through their
# sources. A native build wraps values that the JS source does not wrap: a union of the paths of
# a branch, and a copy helper for a spread. So one JS call can cost three levels: 2.1.339 reaches
# its env objects at a depth of up to 6, and a deeper limit finds no more names.
VALUE_DEPTH = 6
SPREAD_DEPTH = 3


def child_env_names(corpus: dict, user0: int, copy: set[int]) -> list[str]:
    """The ALL-CAPS keys of each object that reaches an env site: a key named env (or fooEnv) of
    an object, or an assignment X.env = value. The walk follows spreads, both arms of a union,
    captured values, and the arguments of a call into user code or into a copy helper. A runtime
    helper such as a property get is no call in the source, so the walk does not enter it.

    user0 is the first closure function of user code (shapes.user_code_start). copy holds the
    copy helpers (shapes.copy_helpers).

    Not ported: the JS rule that takes every key of an object that spreads a non-process env
    member ({...e.env, NAME: v}). The corpus does not keep the property name of a get."""
    objects, caps, returns = corpus["objects"], corpus["caps"], corpus["returns"]
    # The global shape of process.env: the largest template that starts NODE_ENV, TZ. It lists
    # every key that the program writes into process.env, so a key counts only with a value.
    penv_sizes: dict = {}
    for o in objects.values():
        if o["t"] != "dyn" and [k[0] for k in o["k"][:2]] == ["NODE_ENV", "TZ"]:
            penv_sizes[o["t"]] = max(penv_sizes.get(o["t"], 0), len(o["k"]))
    penv_shape = max(penv_sizes, key=lambda t: penv_sizes[t]) if penv_sizes else None

    def reached(v: Any, depth: int, out: set[str], returned: bool = False) -> set[str]:
        """returned: v is what a called function returns. As in the JS rule, a returned value
        gives its objects and call arguments, but no variable and no further return."""
        if not v or depth > VALUE_DEPTH:
            return out
        if v[0] == "o" and v[1] in objects:
            out.add(v[1])
        elif v[0] in ("C", "R"):
            t = int(v[1], 16)
            if v[0] == "C" and (t == 0 or t >= user0 or t in copy):
                for a in v[2]:
                    reached(a, depth + 1, out, returned)
            if t >= user0 and not returned:
                for a in returns.get(v[1], []):
                    reached(a, depth + 1, out, True)
        elif v[0] == "K" and not returned:
            for a in caps.get(v[1], {}).get(str(v[2]), []):
                reached(a, depth + 1, out)
        return out

    def keys(obs: set[str], depth: int) -> set[str]:
        out: set[str] = set()
        for ob in obs:
            o = objects[ob]
            literal = o["t"] != penv_shape
            out |= {
                k for k, v, _f in o["k"] if ENV_NAME.fullmatch(k) and (v is not None or literal)
            }
            if depth < SPREAD_DEPTH:
                for k, v, _f in o["k"]:
                    if k == "...":
                        out |= keys(reached(v, 0, set()), depth + 1)
        return out

    found: set[str] = set()
    for o in objects.values():
        for k, v, _f in o["k"]:
            if ENV_SITE.fullmatch(k):
                found |= keys(reached(v, 0, set()), 0)
    for name, v in corpus["assigns"].values():
        if ENV_SITE.fullmatch(name):
            found |= keys(reached(v, 0, set()), 0)
    if not found:
        raise ChildEnvError("no object reaches an env site")
    return sorted(found)


def accessor_names(corpus: dict, proven: set[str]) -> list[str]:
    """The ALL-CAPS keys with a closure value (the JS NAME:()=>ref) of each object that holds at
    least one such key in proven. proven is the process-env and env-registry names. The getter
    shape is the export map of any module, so a proven name is what makes a map the env map.

    The JS rule also requires isAccessorEvidenceEnv of each name. That is policy in TypeScript, so
    the caller applies it to these names."""
    found: set[str] = set()
    for o in corpus["objects"].values():
        keys = {
            k
            for k, v, _f in o["k"]
            if ENV_NAME.fullmatch(k) and isinstance(v, list) and v[:1] == ["F"]
        }
        if keys & proven:
            found |= keys
    if not found:
        raise AccessorMapError("no export map holds a proven env name")
    return sorted(found)


class EnvRegistry:
    def __init__(
        self,
        image: Image,
        corpus: dict,
        code: Code,
        helpers: Helpers,
        clobbers: Callable[[int], set | None],
    ) -> None:
        """clobbers: the registers that a call to an address changes (Corpus.clobbers)."""
        self.image = image
        self.objects = corpus["objects"]
        self.code = code
        self.h = helpers
        self.clobbers = clobbers

    def _getter_slots(self) -> dict[str, set[int]]:
        out: dict[str, set[int]] = collections.defaultdict(set)
        for o in self.objects.values():
            for k, v, _f in o["k"]:
                if not (ENV_NAME.fullmatch(k) and isinstance(v, list) and v[:1] == ["F"] and v[1]):
                    continue
                at = int(v[1], 16)
                x = next(iter(self.code.disasm(at, 16)), None)
                if x is not None and x.mnemonic == "mov":
                    m = GETTER.fullmatch(x.op_str)
                    if m:
                        out[k].add(int(m.group(2), 16) * (-1 if m.group(1) == "-" else 1))
        return out

    def _definitions(self, slots: set[int]) -> dict[int, str]:
        """Store address -> the value its register holds there."""
        c, va = self.code.bytes, self.code.va
        stores: dict[int, tuple[int, str]] = {}
        for m in SLOT_STORE.finditer(c):
            d = struct.unpack("<i", m.group(3))[0]
            if d in slots:
                r = ((m.group(2)[0] >> 3) & 7) + (8 if m.group(1)[0] & 4 else 0)
                stores[va + m.start()] = (d, REG64[r])
        starts = sorted(va + m.start() for m in PROLOGUE.finditer(c))

        def start(a: int) -> int:
            return starts[bisect.bisect_right(starts, a) - 1]

        by_function: dict[int, int] = {}
        for a in stores:
            f = start(a)
            by_function[f] = max(by_function.get(f, 0), a + 8)
        defs: dict[int, str] = {}
        for f, end in sorted(by_function.items()):
            val: dict[str, str] = {}
            p = f
            while p < end:
                q = p
                for x in self.code.disasm(p, end - p):
                    q = x.address + x.size
                    if x.address in stores:
                        defs[x.address] = val.get(stores[x.address][1], "?")
                    self._step(x, val)
                # A byte that does not decode: skip it and go on.
                p = q + 1 if q == p else q
        self.stores = stores
        return defs

    def _step(self, x: Any, val: dict[str, str]) -> None:
        mn, ops = x.mnemonic, x.op_str
        if mn == "call":
            t = int(ops, 16) if ops.startswith("0x") else None
            if t in self.h.alloc:
                val[self.h.alloc[t]] = f"ALLOC@{x.address:#x}"
            else:
                changed = self.clobbers(t) if t else None
                for r in CALLER_SAVED if changed is None else changed:
                    val[r] = f"CALL@{x.address:#x}"
            return
        if ", " not in ops or mn in ("cmp", "test"):
            return
        dst, src = ops.split(", ", 1)
        ds = STACK.fullmatch(dst)
        if ds:
            # Any write replaces the slot. Only a move of a known register keeps a value.
            val.pop(ds.group(1), None)
            if mn == "mov" and norm(src) in val:
                val[ds.group(1)] = val[norm(src)]
            return
        if dst.startswith(("qword", "dword", "byte", "word")):
            return
        dst = norm(dst)
        if mn == "mov":
            ms = SLOT.fullmatch(src)
            if ms:
                val[dst] = "M:" + ("-" if ms.group(1) == "-" else "") + ms.group(2)
                return
            ss = STACK.fullmatch(src)
            if ss:
                val[dst] = val.get(ss.group(1), "?stack")
                return
            if norm(src) in val:
                val[dst] = val[norm(src)]
                return
        val[dst] = "?" + mn

    def _created(self, alloc: int) -> list[int]:
        """The closure ids created in the bytes before an allocation, in order."""
        lo = alloc - self.code.va - CREATE_WINDOW
        window = self.code.bytes[lo : alloc - self.code.va]
        out = []
        for m in CREATE.finditer(window):
            at = alloc - CREATE_WINDOW + m.end()
            target = at + 4 + struct.unpack("<i", window[m.end() : m.end() + 4])[0]
            # Only a call to a closure creator creates one. A string loader also takes edi.
            if target in self.h.closure or target in self.h.capture_closure:
                out.append(struct.unpack("<I", m.group(1))[0])
        return out

    def types(self) -> dict[str, str]:
        """Each registry entry -> its declared type."""
        key_slots = self._getter_slots()
        defs = self._definitions({d for s in key_slots.values() for d in s})
        by_slot: dict[int, list[int]] = collections.defaultdict(list)
        for a, (d, _r) in self.stores.items():
            by_slot[d].append(a)
        values = {
            k: {defs.get(a, "?") for d in ds for a in by_slot.get(d, ())}
            for k, ds in key_slots.items()
        }

        used = collections.Counter(v for vs in values.values() for v in vs if v.startswith("M:"))
        top = used.most_common(len(SHARED_TYPES))
        if len(top) < len(SHARED_TYPES) or top[-1][1] < MIN_SHARED_USES:
            raise EnvRegistryError(f"want {len(SHARED_TYPES)} shared descriptor slots, found {top}")
        run = sorted(int(v[2:], 16) for v, _n in top)
        if [b - a for a, b in itertools.pairwise(run)] != [8] * (len(run) - 1):
            raise EnvRegistryError(
                f"the shared descriptor slots are not one run: {[hex(d) for d in run]}"
            )
        shared = {
            f"M:{'-' if d < 0 else ''}{abs(d):#x}": t
            for d, t in zip(run, SHARED_TYPES, strict=True)
        }

        allocs = [
            int(v[6:], 16)
            for vs in values.values()
            if len(vs) == 1
            for v in vs
            if v.startswith("ALLOC@")
        ]
        last = collections.Counter(f[-1] for f in map(self._created, allocs) if f)
        if not last:
            raise EnvRegistryError("no fresh descriptor allocation creates a closure")
        wrapper = last.most_common(1)[0][0]
        fresh = {wrapper + 1 + i: t for i, t in enumerate(FRESH_TYPES)}

        def typed(v: str) -> str | None:
            if v in shared:
                return shared[v]
            if v.startswith("ALLOC@"):
                # The wrapper is the last closure created, and the inner one comes right before
                # it. A closure further back belongs to the allocation before this one.
                f = self._created(int(v[6:], 16))
                if len(f) > 1 and f[-1] == wrapper:
                    return fresh.get(f[-2])
            return None

        out: dict[str, str] = {}
        for k, vs in sorted(values.items()):
            ts = {t for v in vs if (t := typed(v))}
            if len(ts) > 1:
                raise EnvRegistryError(f"{k} has several declared types: {sorted(ts)}")
            if ts:
                out[k] = ts.pop()
        if not set(out.values()) & {t for t in FRESH_TYPES if t != "int"}:
            raise EnvRegistryError(f"no key has a fresh descriptor of closure {wrapper:#x}")
        return out
