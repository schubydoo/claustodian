"""The stream-json control messages of a native build, ported from scripts/control-lane.ts.

A control union is a function that reads its members as lazy module slots:
"mov r8,[r13+D]; cmp r8,0xa; jbe". Module init code fills slot D with a memoized closure, and the
closure body builds the member's schema object, {subtype: LIT("name"), ...}. So a slot names one
member, and the function that reads the slots is the union.

- Direction: the union whose function loads a description with "the agent loop originates" is
  cli_to_host. The one with "a client sends to drive the loop" is host_to_cli, as in the JS rule.
- Description: the describe() text of the member's closure body (settings.py reads describe()).
- Dispatch: the AOT build cannot tell a switch case from an === compare. The control switch is the
  function whose compared subtype names are mostly union members, the largest one. Its names that
  no union holds are the dispatch-only names, as the JS routing table and handler compares give.
- Evidence: "schema" for a name that a LIT schema object holds, "call_site" for a name that only a
  plain {subtype: "name"} object holds, else "dispatch", as in the JS rule.

admittedBy is "both" for a union member that the switch also compares. The JS lane counts only the
handler compares there, so this value can differ for old names. It reaches the data only as the
admission at a symbol's first release.
"""

from __future__ import annotations

import bisect
import collections
import re
import struct
from typing import Any

from .image import Image
from .shapes import Code, Helpers, find_helpers, function_code, function_table

LOOP_ORIGINATES = "the agent loop originates"
CLIENT_SENDS = "a client sends to drive the loop"
SUBTYPE_NAME = re.compile(r"[a-z][a-z0-9_]+")
MIN_SCHEMAS = 20
MIN_MEMBERS = 50
MEMBER_READ = re.compile(rb"(?s)\x4d\x8b\x85(....)\x49\x83\xf8\x0a\x0f\x86")
SLOT_STORE = re.compile(rb"(?s)[\x49\x4d]\x89[\x85\x8d\x95\x9d\xa5\xad\xb5\xbd](....)")
CLOSURE_CALL = re.compile(rb"(?s)\xbf(....)\xe8(....)")
STRING_LOAD = re.compile(rb"(?s)(?=[\xb8-\xbf](....)\xe8(....))")
PROLOGUE = re.compile(rb"\x55\x48\x89\xe5")
AFTER_RET = re.compile(rb"[\xc3\xf4]\x55")


class ControlError(ValueError):
    pass


def _arms(v: Any) -> list:
    """A branch-merge union (a call value with target 0) read arm by arm."""
    if isinstance(v, list) and v[:2] == ["C", "0x0"]:
        return [x for a in v[2] for x in _arms(a)]
    return [v]


def _object_refs(v: Any, acc: set) -> set:
    if isinstance(v, list):
        if len(v) > 1 and v[0] == "o" and isinstance(v[1], str):
            acc.add(v[1])
        for x in v:
            _object_refs(x, acc)
    return acc


class Control:
    def __init__(
        self,
        image: Image,
        corpus: dict,
        settings: Any,
        compares: dict[str, list[int]],
        code: Code | None = None,
        helpers: Helpers | None = None,
    ) -> None:
        """compares: subtype-shaped literal -> the addresses that compare it (argv.py)."""
        self.image = image
        self.objects = corpus["objects"]
        self.settings = settings
        self.compares = compares
        self.code = code or Code(image)
        self.h = helpers or find_helpers(image, self.code)
        c, va = self.code.bytes, self.code.va
        _, count = function_table(image)
        entries = {a for a in (function_code(image, self.code, i) for i in range(count)) if a}
        # Many closure bodies have no push rbp prologue, so the closure table entries are function
        # starts too. Without them, neighbor bodies merge.
        self.starts = sorted(
            {va + m.start() for m in PROLOGUE.finditer(c)}
            | {
                va + m.start() + 1
                for m in AFTER_RET.finditer(c)
                if self.code.decodes(va + m.start() + 1)
            }
            | entries
        )

    def _start(self, a: int) -> int:
        return self.starts[bisect.bisect_right(self.starts, a) - 1]

    def _schemas(self) -> tuple[dict[int, set[str]], set[str], set[str]]:
        """The schema builder functions with their subtype names, every schema name, and every
        name that a plain {subtype: "name"} object holds."""
        literal = collections.Counter(
            v[1]
            for o in self.objects.values()
            for k, v, _f in o["k"]
            if k == "subtype" and isinstance(v, list) and v[:1] == ["f"]
        )
        if not literal or literal.most_common(1)[0][1] < MIN_SCHEMAS:
            raise ControlError("no literal schema function builds enough subtype values")
        lit = literal.most_common(1)[0][0]

        def names(v: Any) -> list[str]:
            return [a[2] for a in _arms(v) if isinstance(a, list) and a[:2] == ["f", lit]]

        schema: dict[str, set[str]] = {}
        plain: set[str] = set()
        for s, o in self.objects.items():
            for k, v, _f in o["k"]:
                if k != "subtype":
                    continue
                if names(v) and s.startswith("0x"):
                    schema[s] = set(names(v))
                plain |= {a[1] for a in _arms(v) if isinstance(a, list) and a[:1] == ["s"]}
        # A schema object stored inside another one in the same function is a nested field.
        # An object can refer to its own address, so a self-reference is not nesting.
        nested = {
            r
            for s in schema
            for k, v, _f in self.objects[s]["k"]
            if k != "subtype"
            for r in _object_refs(v, set())
            if r != s and r in schema and self._start(int(r, 16)) == self._start(int(s, 16))
        }
        # A function with several outer schema objects returns the one allocated last.
        last: dict[int, str] = {}
        for s in schema:
            if s in nested:
                continue
            f = self._start(int(s, 16))
            if f not in last or int(s, 16) > int(last[f], 16):
                last[f] = s
        every = {n for v in schema.values() for n in v}
        return {f: schema[s] for f, s in last.items()}, every, plain - every

    def _slots(self, builders: dict[int, set[str]]) -> tuple[dict[int, set[str]], dict[int, int]]:
        """Module slot -> the subtype names of its closure body, and -> the closure body. The
        closure is the last one created within 0x40 bytes before the store."""
        c, va = self.code.bytes, self.code.va
        names: dict[int, set[str]] = collections.defaultdict(set)
        body: dict[int, int] = {}
        for m in SLOT_STORE.finditer(c):
            d = struct.unpack("<i", m.group(1))[0]
            if d >= 0:
                continue
            lo = max(0, m.start() - 0x40)
            fids = [
                struct.unpack("<I", x.group(1))[0]
                for x in CLOSURE_CALL.finditer(c[lo : m.start()])
                if va + lo + x.start() + 10 + struct.unpack("<i", x.group(2))[0] in self.h.closure
            ]
            if not fids:
                continue
            at = function_code(self.image, self.code, fids[-1])
            if at is None:
                continue
            body[d] = at
            # Every closure entry is a function start, so the body is a builder or names nothing.
            names[d] |= builders.get(at, set())
        return names, body

    def _marked(self) -> dict[int, set[str]]:
        """Function -> the direction markers that the strings it loads hold."""
        marks = {LOOP_ORIGINATES: "cli_to_host", CLIENT_SENDS: "host_to_cli"}
        ids: dict[int, str] = {}
        for i in range(self.image.constant_count):
            text = self.image.constant(i).text or ""
            for mark, side in marks.items():
                if mark in text:
                    ids[i] = side
        out: dict[int, set[str]] = collections.defaultdict(set)
        c, va = self.code.bytes, self.code.va
        for m in STRING_LOAD.finditer(c):
            i = struct.unpack("<I", m.group(1))[0]
            if i not in ids:
                continue
            if va + m.start() + 10 + struct.unpack("<i", m.group(2))[0] in self.h.loadreg:
                out[self._start(va + m.start())].add(ids[i])
        return out

    def records(self) -> list[dict]:
        builders, schema_names, plain_names = self._schemas()
        slot_names, slot_body = self._slots(builders)
        unions: dict[int, list[int]] = collections.defaultdict(list)
        for m in MEMBER_READ.finditer(self.code.bytes):
            d = struct.unpack("<i", m.group(1))[0]
            unions[self._start(self.code.va + m.start())].append(d)

        def members(f: int) -> list[tuple[int, str]]:
            out = []
            for d in unions[f]:
                n = sorted(slot_names.get(d, ()))
                if len(n) != 1:
                    raise ControlError(f"union {f:#x}: slot {d:#x} names {n}, want one subtype")
                out.append((d, n[0]))
            return out

        marked = self._marked()
        side: dict[int, str] = {}
        for f in unions:
            found = marked.get(f, set())
            if len(found) > 1:
                raise ControlError(f"union {f:#x} loads both direction descriptions")
            if found:
                side[f] = next(iter(found))
        if sorted(side.values()) != ["cli_to_host", "host_to_cli"]:
            raise ControlError(f"want one union per direction, found {sorted(side.values())}")
        direction: dict[str, str] = {}
        body: dict[str, int] = {}
        for f, d in side.items():
            for slot, n in members(f):
                if direction.get(n, d) != d:
                    raise ControlError(f"{n} is in both direction unions")
                direction[n] = d
                body[n] = slot_body[slot]
        if len(direction) < MIN_MEMBERS:
            raise ControlError(f"the direction unions hold {len(direction)} members")
        union = set(direction)

        by_function: dict[int, set[str]] = collections.defaultdict(set)
        for name, sites in self.compares.items():
            if SUBTYPE_NAME.fullmatch(name):
                for a in sites:
                    by_function[self._start(a)].add(name)
        switches = sorted(
            (
                (len(xs & union), f)
                for f, xs in by_function.items()
                if len(xs & union) * 2 > len(xs)
            ),
            reverse=True,
        )
        if not switches:
            raise ControlError("no function compares mostly control union members")
        if len(switches) > 1 and switches[1][0] * 2 > switches[0][0]:
            raise ControlError(f"two candidate control switches: {switches[:2]}")
        dispatched = by_function[switches[0][1]]

        out = []
        for n in sorted(union | dispatched):
            description = (self.settings.describe(body[n]) or "") if n in body else ""
            evidence = (
                "schema" if n in schema_names else "call_site" if n in plain_names else "dispatch"
            )
            admitted = (
                "both" if n in union and n in dispatched else "union" if n in union else "dispatch"
            )
            out.append(
                {
                    "symbol": n,
                    "family": "control_request",
                    "direction": direction.get(n),
                    "description": description,
                    "evidence": evidence,
                    "admittedBy": admitted,
                }
            )
        return out
