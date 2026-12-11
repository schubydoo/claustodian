"""The mods API methods, their mentions, and the mods events, from the object corpus.

A port of the JS rules in scripts/mod-lane.ts (collectModEvidence, modEvidenceFrom and
modEventsFrom). Every native build is later than the JS MOD_METHOD_FLOOR (2.1.242), so the floors
always apply: no table or no event list throws.

The dispatch table. The JS rule takes the object literal with at least MIN_TABLE_KEYS dotted keys,
of which at least half hold an object with a run member. Here the same object comes from the
corpus. Its template shape lists every key, the keys of its spreads included: the compiler folds
a spread that it can resolve into the shape, and copies the values at run time (the "..." entries
of the corpus). So the keys of the shape are the methods. A spread of a corpus object must add no
key outside the shape. A spread that the compiler could not fold would add keys at run time that
this rule cannot see. Their names stay in the string tables, so they publish as mentions, which
keep a method from reading as removed.

Mentions. Every string shaped like a method key: the string constants, the string records, and the
literals that the code compares inline (see argv.py), which the string tables do not hold. A
mention is a name in the namespace of a table key that is not a table key.

The event list. The array with at least one spread and at least MIN_EVENT_LITERALS dotted literals.
Each dotted literal is an event. A bare capitalized literal is a settings hook event and is
skipped. Any other element throws.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

from .image import Image

METHOD_KEY = re.compile(r"[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*")
HOOK_EVENT_NAME = re.compile(r"[A-Z][A-Za-z]*")
MIN_TABLE_KEYS = 10
MIN_EVENT_LITERALS = 8
SPREAD = "..."


class ModError(ValueError):
    """A construct that the rule cannot read. Skipping it could publish a removal."""


def _string(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    return value[1] if isinstance(value, list) and value[:1] == ["s"] else None


def _keys(obj: dict) -> list[str]:
    return [key for key, _value, _flag in obj["k"]]


def _runs(objects: dict, value: Any) -> bool:
    """True when the value is an object with a run member."""
    if not (isinstance(value, list) and value[:1] == ["o"] and value[1] in objects):
        return False
    return "run" in _keys(objects[value[1]])


def table(corpus: dict) -> list[str]:
    """The dispatch table's keys, sorted, without the "$." prefix."""
    objects = corpus["objects"]
    tables = []
    for addr, obj in objects.items():
        keys = [k for k, v, _f in obj["k"] if METHOD_KEY.fullmatch(k)]
        runs = sum(1 for k, v, _f in obj["k"] if METHOD_KEY.fullmatch(k) and _runs(objects, v))
        if len(keys) >= MIN_TABLE_KEYS and runs * 2 >= len(keys):
            tables.append(addr)
    if len(tables) != 1:
        raise ModError(f"{len(tables)} objects look like the mods API dispatch table, want 1")
    obj = objects[tables[0]]
    keys = {k for k in _keys(obj) if k != SPREAD}
    unreadable = sorted(k for k in keys if not METHOD_KEY.fullmatch(k))
    for key, value, _flag in obj["k"]:
        if key == SPREAD and isinstance(value, list) and value[:1] == ["o"]:
            source = objects.get(value[1])
            unreadable += [f"spread key {k!r}" for k in _keys(source or {"k": []}) if k not in keys]
    if unreadable:
        raise ModError(f"the dispatch table holds {unreadable}, which are no method keys")
    return sorted(keys)


def mentions(methods: Iterable[str], strings: Iterable[str]) -> list[str]:
    """Method-shaped strings in a table namespace that are not table keys, sorted."""
    keys = set(methods)
    namespaces = {k.split(".")[0] for k in keys}
    return sorted(
        {
            s
            for s in strings
            if METHOD_KEY.fullmatch(s) and s not in keys and s.split(".")[0] in namespaces
        }
    )


def strings(image: Image, compared: Iterable[str] = ()) -> set[str]:
    """Every method-shaped string of the build: constants, records, and compared literals."""
    texts = {image.constant(i).text for i in range(image.constant_count)}
    texts |= {image.record(r) for r in range(image.record_count)}
    texts |= set(compared)
    return {t for t in texts if METHOD_KEY.fullmatch(t)}


def events(corpus: dict) -> list[str]:
    """modEventsFrom: the dotted literals of the one event list, sorted."""
    found = []
    for collection in ("arrays", "cells", "darrays"):
        for items in corpus[collection].values():
            if not isinstance(items, list):
                continue
            spreads = sum(1 for v in items if isinstance(v, list) and v[:1] == [SPREAD])
            names = [_string(v) for v in items]
            dotted = [n for n in names if n is not None and METHOD_KEY.fullmatch(n)]
            if spreads and len(dotted) >= MIN_EVENT_LITERALS:
                found.append((items, names, dotted))
    if len(found) != 1:
        raise ModError(f"{len(found)} arrays look like the mods event list, want 1")
    items, names, dotted = found[0]
    unreadable = [
        repr(v)[:60]
        for v, n in zip(items, names, strict=True)
        if not (isinstance(v, list) and v[:1] == [SPREAD])
        and not (n is not None and (METHOD_KEY.fullmatch(n) or HOOK_EVENT_NAME.fullmatch(n)))
    ]
    if unreadable:
        raise ModError(f"the mods event list holds {unreadable}, which are no events")
    return sorted(set(dotted))


def records(image: Image, corpus: dict, compared: Iterable[str] = ()) -> dict[str, list[str]]:
    """The cache fields, as the JS lane writes them: methods and mentions with the "$." prefix."""
    methods = table(corpus)
    return {
        "modMethods": ["$." + m for m in methods],
        "modMentions": ["$." + m for m in mentions(methods, strings(image, compared))],
        "modEvents": events(corpus),
    }
