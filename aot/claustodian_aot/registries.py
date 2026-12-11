"""Hook events, models and beta headers from the object corpus.

Ports of the JS rules in scripts/hook-lane.ts, scripts/model-lane.ts and scripts/beta-lane.ts.
The JS rules read array and object literals in the bundle text. Here the same literals come from
the corpus (see corpus.py). Each reader keeps the JS floors: a short or empty result throws,
because downstream it reads as names removed.

Every native build is later than the JS REGISTRY_FLOOR (2.1.195) and BETA_FLOOR (2.1.124). So the
model reader reads only the registry, and the beta reader always applies.
"""

from __future__ import annotations

import re
from typing import Any

import capstone

from .image import Image
from .shapes import Code, norm
from .templates import Templates

HOOK_EVENT_NAME = re.compile(r"[A-Z][A-Za-z]*")
# The hook runner gives these names to the statusLine and fileSuggestion commands. No hook can
# be registered for them.
RUNNER_LABELS = frozenset({"StatusLine", "FileSuggestion"})

MODEL_ID = re.compile(r"claude-[a-z0-9]+(?:-[a-z0-9]+)*")
DATE = re.compile(r"[A-Z][a-z]+ \d{1,2}, \d{4}")
MIN_REGISTRY_ENTRIES = 10

HEADER = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)+")
BETA_NAME = re.compile(r"[a-z][a-z0-9_]*")
MIN_BETA_HEADERS = 12

# JavaScriptCore encodes null as the immediate 2.
JS_NULL = 2
# A key that an object does not have. An unreadable value is None.
MISSING = object()
REG64_SET = frozenset(
    {"rax", "rbx", "rcx", "rdx", "rsi", "rdi", "rbp", "rsp"} | {f"r{i}" for i in range(8, 16)}
)
STORE = re.compile(r"\w+ ptr \[rax \+ (0x[0-9a-f]+)\], (\w+)$")
# The 8-bit and 16-bit names of the legacy registers. norm() covers the 32-bit names.
LEGACY = {
    **{r: "r" + r for r in ("ax", "bx", "cx", "dx", "si", "di", "bp", "sp")},
    **{r + "l": "r" + r + "x" for r in "abcd"},
    **{r + "h": "r" + r + "x" for r in "abcd"},
    **{r + "l": "r" + r for r in ("si", "di", "bp", "sp")},
}
STOP_GROUPS = (capstone.CS_GRP_JUMP, capstone.CS_GRP_CALL, capstone.CS_GRP_RET)


class RegistryError(ValueError):
    """A construct that the rule cannot read. Skipping it could publish a removal."""


def _string(value: Any) -> str | None:
    return value[1] if isinstance(value, list) and value[:1] == ["s"] else None


def _fields(obj: dict) -> dict[str, Any]:
    """An object's keys and values. The first definition of a key wins."""
    out: dict[str, Any] = {}
    for key, value, _flag in obj["k"]:
        out.setdefault(key, value)
    return out


def hook_events(corpus: dict) -> list[str]:
    """hookEventsFrom: the largest array of event names only that names PreToolUse and
    PostToolUse. Every other array that names PreToolUse must name no event outside it."""
    lists: list[list[str]] = []
    others: list[list[str]] = []
    for collection in ("arrays", "cells", "darrays"):
        for items in corpus[collection].values():
            if not isinstance(items, list):
                continue
            # A cell holds plain strings. An array holds encoded values.
            values = [v if isinstance(v, str) else _string(v) for v in items]
            if "PreToolUse" not in values:
                continue
            events = [v for v in values if v is not None and HOOK_EVENT_NAME.fullmatch(v)]
            labelled = any(e in RUNNER_LABELS for e in events)
            if len(events) == len(items) and "PostToolUse" in events and not labelled:
                lists.append(events)
            else:
                others.append([e for e in events if e not in RUNNER_LABELS])
    if not lists:
        raise RegistryError("no hook event list. Zero events would read as all removed")
    size = max(len(set(x)) for x in lists)
    largest = [x for x in lists if len(set(x)) == size]
    events = set(largest[0])
    if any(set(x) != events for x in largest):
        raise RegistryError(f"{len(largest)} hook event lists of {size} names disagree")
    outside = {e for x in lists + others for e in x} - events
    if outside:
        raise RegistryError(f"{sorted(outside)} are named beside PreToolUse, not in the list")
    return sorted(events)


def models(corpus: dict) -> list[dict[str, str]]:
    """modelsFrom, registry entries only: provider_ids.first_party is the id, and display_name
    is the name."""
    objects = corpus["objects"]
    names: dict[str, str | None] = {}
    for addr, obj in objects.items():
        fields = _fields(obj)
        providers = fields.get("provider_ids", MISSING)
        display = fields.get("display_name", MISSING)
        first_party: Any = MISSING
        if isinstance(providers, list) and providers[:1] == ["o"] and providers[1] in objects:
            first_party = _fields(objects[providers[1]]).get("first_party", MISSING)
        if first_party is MISSING:
            # The schema object has provider_ids too, but its display name is a call. An entry
            # whose display name is a string, or cannot be read, must give its id.
            if providers is not MISSING and (display is None or _string(display) is not None):
                raise RegistryError(f"registry entry {addr} has no readable first-party id")
            continue
        model = _string(first_party)
        if first_party == ["i", JS_NULL] or (model and DATE.fullmatch(model)):
            continue
        if model is None or not MODEL_ID.fullmatch(model):
            raise RegistryError(f"registry entry {addr} has the first-party id {first_party!r}")
        name = _string(display)
        if display is not MISSING and name is None:
            raise RegistryError(f"the display name of {model} is {display!r}")
        known = names.get(model)
        if name is not None and known is not None and known != name:
            raise RegistryError(f"{model} has two display names, {known!r} and {name!r}")
        names[model] = known or name
    if len(names) < MIN_REGISTRY_ENTRIES:
        raise RegistryError(f"{len(names)} model registry entries, fewer than the floor")
    return [{"id": m, **({"name": n} if n else {})} for m, n in sorted(names.items())]


class Betas:
    """betasFrom. The build inlines the factory, function A(e,n){return
    Object.freeze({name:e,header:n})}, so each registration is a {name, header} object.
    Two other functions build the same shape and are skipped on positive evidence:
    kr(e) builds {name:e,header:null}, and Kol(e) builds {name:e,header:e} for an unknown
    name. Any other unreadable object throws."""

    def __init__(self, image: Image, corpus: dict, code: Code | None = None) -> None:
        self.image = image
        self.corpus = corpus
        self.code = code or Code(image)
        self.templates = Templates(image)
        self.md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
        self.md.detail = True

    def _same_register(self, addr: str, template: int) -> bool:
        """True when the straight-line code after the allocation stores one register value into
        both slots. A store is tagged with its register and the count of writes to that
        register so far, so a register that changes between the stores does not match. The
        walk ends at a branch, a call, a return, or a write to rax, the object pointer."""
        slots = {k.offset: k.name for k in self.templates[template].keys}
        start = int(addr, 16)
        lo = start - self.code.va
        writes: dict[str, int] = {}
        last: dict[str, tuple] = {}
        for n, insn in enumerate(self.md.disasm(self.code.bytes[lo : lo + 0x60], start)):
            if n == 0:
                continue  # the allocation call
            if any(insn.group(g) for g in STOP_GROUPS):
                break
            m = STORE.match(insn.op_str) if insn.mnemonic == "mov" else None
            if m and int(m[1], 16) in slots:
                reg = LEGACY.get(m[2], norm(m[2]))
                # A store of an immediate gets a tag that matches nothing.
                tag = (reg, writes.get(reg, 0)) if reg in REG64_SET else ("imm", n)
                last[slots[int(m[1], 16)]] = tag
            elif "[rax + " in insn.op_str and insn.mnemonic != "mov":
                return False  # a write into the object that this walk does not model
            written = {LEGACY.get(r, norm(r)) for r in map(insn.reg_name, insn.regs_access()[1])}
            if "rax" in written:
                break
            for reg in written:
                writes[reg] = writes.get(reg, 0) + 1
        name, header = last.get("name"), last.get("header")
        return name is not None and name == header

    def records(self) -> list[dict[str, Any]]:
        got: dict[str, set[str]] = {}
        for addr, obj in self.corpus["objects"].items():
            if sorted(k for k, _v, _f in obj["k"]) != ["header", "name"]:
                continue
            fields = _fields(obj)
            header, name = _string(fields["header"]), _string(fields["name"])
            if header is not None and name is not None:
                if not HEADER.fullmatch(header) or not BETA_NAME.fullmatch(name):
                    raise RegistryError(f"beta {addr} registers {name!r} as {header!r}")
                got.setdefault(header, set()).add(name)
            elif fields["header"] == ["i", JS_NULL]:
                continue
            elif addr.startswith("d") or not self._same_register(addr, obj["t"]):
                raise RegistryError(f"beta {addr} has an unreadable name or header")
        if len(got) < MIN_BETA_HEADERS:
            raise RegistryError(f"{len(got)} beta headers, fewer than the floor")
        return [{"header": h, "names": sorted(n)} for h, n in sorted(got.items())]
