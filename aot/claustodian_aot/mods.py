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
skipped. Any other element throws. The JS rule reads no spread, but refuses one that is not a bare
name, because an inlined array could carry events. Here a spread is a call over constant lists
(the "g" values of the corpus): the settings hook events, mapped to "classic.<Name>". So a spread
must reach a constant list, every such list must hold bare hook event names only, and the spread
may hold nothing but calls and unknown arms. An inline array of events compiles to a constant list
with dotted names or to an array literal, and either throws.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from typing import Any

from .corpus import cell_strings
from .image import Image

METHOD_KEY = re.compile(r"[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*")
HOOK_EVENT_NAME = re.compile(r"[A-Z][A-Za-z]*")
MIN_TABLE_KEYS = 10
MIN_EVENT_LITERALS = 8
RENDER_SITE_NAME = re.compile(r"[A-Z][A-Za-z]*")
ELEMENT_NAME = re.compile(r"[A-Za-z]+")
MIN_ELEMENTS = 4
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
    """Every method-shaped string of the build: constants, records, and compared literals. Pass
    Argv.helper_compares() as `compared`. The chunk and short compares give only fragments of
    method names (a cut-off "tool.che", a doubled-letter "fs.ccopy") and no whole name."""
    texts = {image.constant(i).text for i in range(image.constant_count)}
    texts |= {image.record(r) for r in range(image.record_count)}
    texts |= set(compared)
    return {t for t in texts if METHOD_KEY.fullmatch(t)}


def constant_list(image: Image) -> Callable[[int], list | None]:
    """The reader of a "g" value: the site of "mov esi, CELL" before the call that builds the
    constant list. None if the site is no such instruction or the cell is no string list."""

    def read(site: int) -> list | None:
        at = image.offset_of(site)
        if at is None or image.data[at] != 0xBE:
            return None
        return cell_strings(image, image.u32(at + 1))

    return read


def _spread_problems(value: Any, lists: Callable[[int], list | None]) -> list[str]:
    """Why a spread of the event list could carry events this rule does not read."""
    problems: list[str] = []
    sites: list[int] = []

    def walk(v: Any) -> None:
        if v is None:
            return  # an arm the scan could not follow
        if isinstance(v, list) and v[:1] == ["C"]:
            for arg in v[2]:
                walk(arg)
        elif isinstance(v, list) and v[:1] == ["g"]:
            sites.append(int(v[1], 16))
        else:
            problems.append(f"a spread of {v!r:.60}")

    walk(value)
    if not sites:
        problems.append("a spread that reaches no constant list")
    for site in sites:
        names = lists(site)
        if not names or not all(n and HOOK_EVENT_NAME.fullmatch(n) for n in names):
            problems.append(f"a spread of the constant list at {site:#x}: {names!r:.80}")
    return problems


def events(corpus: dict, lists: Callable[[int], list | None]) -> list[str]:
    """modEventsFrom: the dotted literals of the one event list, sorted. `lists` reads the
    constant list behind a "g" value (see constant_list)."""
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
    for v in items:
        if isinstance(v, list) and v[:1] == [SPREAD]:
            unreadable += _spread_problems(v[1], lists)
    if unreadable:
        raise ModError(f"the mods event list holds {unreadable}, which are no events")
    return sorted(set(dotted))


def _single(found: list, what: str) -> Any:
    """The one value in found. Equal copies count as one: 2.1.347 builds a copy of a constant
    object at each place that uses it."""
    distinct: list = []
    for value in found:
        if value not in distinct:
            distinct.append(value)
    if len(distinct) != 1:
        raise ModError(f"{len(distinct)} constant objects look like the {what}, want 1")
    return distinct[0]


def _is_site(value: Any) -> bool:
    return (
        isinstance(value, list)
        and value[:1] == ["o"]
        and sorted(k for k, _v in value[2]) == ["drawnBy", "isShared"]
    )


def render_sites(aggregates: dict[int, Any]) -> list[str]:
    """The keys of the one constant object whose every value is a {drawnBy, isShared} object.
    The JS rule reads the described zod enum and the render-hook calls. In 2.1.337 the keys of
    this registry equal exactly the sites that the JS rule found, and the native build keeps the
    registry as a constant object. It is the whole list, as the enum is."""
    found = [
        v
        for v in aggregates.values()
        if v[0] == "o" and v[2] and all(_is_site(x) for _k, x in v[2])
    ]
    names = [k for k, _v in _single(found, "render-site registry")[2]]
    bad = [n for n in names if not RENDER_SITE_NAME.fullmatch(n)]
    if bad:
        raise ModError(f"the render-site registry holds {bad}, which are no site names")
    return sorted(set(names))


def elements(aggregates: dict[int, Any]) -> list[str]:
    """modElementsFrom: the union of the per-app element lists, the one constant object with a
    terminal key whose every value is an array of strings, with at least MIN_ELEMENTS names."""
    found = []
    for v in aggregates.values():
        if v[0] != "o" or "terminal" not in [k for k, _x in v[2]]:
            continue
        lists = [x for _k, x in v[2]]
        if not all(isinstance(x, list) and x[:1] == ["a"] for x in lists):
            continue
        if not all(isinstance(e, list) and e[:1] == ["s"] for x in lists for e in x[1]):
            continue
        names = {e[1] for x in lists for e in x[1]}
        if len(names) >= MIN_ELEMENTS:
            found.append(names)
    names = _single(found, "per-app element lists")
    bad = sorted(n for n in names if not ELEMENT_NAME.fullmatch(n))
    if bad:
        raise ModError(f"the element lists hold {bad}, which are no element names")
    return sorted(names)


def records(image: Image, corpus: dict, compared: Iterable[str] = ()) -> dict[str, list[str]]:
    """The cache fields, as the JS lane writes them: methods and mentions with the "$." prefix."""
    methods = table(corpus)
    return {
        "modMethods": ["$." + m for m in methods],
        "modMentions": ["$." + m for m in mentions(methods, strings(image, compared))],
        "modEvents": events(corpus, constant_list(image)),
    }
