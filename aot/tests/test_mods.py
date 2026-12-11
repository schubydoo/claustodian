from types import SimpleNamespace

import pytest

from claustodian_aot import mods
from claustodian_aot.corpus import cell_strings
from claustodian_aot.mods import ModError

RUN = {"t": 2, "k": [["check", None, False], ["run", None, False]]}
EVENTS = [f"ns.event{n}" for n in range(8)]
# The real spread: a call over the constant list of hook events, with an unknown arm.
HOOKS = ["...", ["C", "0x9", [None, ["g", "0x100"]], "0x8"]]
LISTS = {0x100: ["PreToolUse", "Stop"], 0x200: ["PreToolUse", "prompt.change"], 0x300: None}


def s(text):
    return ["s", text]


def corpus(table_keys=None, extra=None, darrays=None):
    objects = {"0xr": RUN}
    keys = table_keys if table_keys is not None else [f"ui.m{n}" for n in range(10)]
    objects["0xt"] = {"t": 1, "k": [[k, ["o", "0xr"], False] for k in keys]}
    objects.update(extra or {})
    default = {"0xe": [HOOKS, *(s(e) for e in EVENTS), s("PreToolUse")]}
    return {
        "objects": objects,
        "arrays": {},
        "cells": {"0xc": EVENTS},  # no spread, so no candidate
        "darrays": default if darrays is None else darrays,
    }


def test_table_keys_are_the_methods():
    c = corpus()
    c["objects"]["0xt"]["k"].append(["...", ["o", "0xs"], False])
    c["objects"]["0xs"] = {"t": 3, "k": [["ui.m1", None, False]]}
    # A look-alike whose values hold no run member is no table.
    c["objects"]["0xh"] = {"t": 4, "k": [[f"x.m{n}", None, False] for n in range(20)]}
    assert mods.table(c) == sorted(f"ui.m{n}" for n in range(10))


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda c: c["objects"]["0xt"]["k"].append(["type", None, False]), "no method keys"),
        (
            lambda c: (
                c["objects"]["0xt"]["k"].append(["...", ["o", "0xs"], False]),
                c["objects"].update({"0xs": {"t": 3, "k": [["ui.hidden", None, False]]}}),
            ),
            "spread key",
        ),
        (lambda c: c["objects"].update({"0xu": dict(c["objects"]["0xt"])}), "2 objects"),
        (lambda c: c["objects"].pop("0xt"), "0 objects"),
    ],
)
def test_tables_the_rule_cannot_read_throw(change, message):
    c = corpus()
    change(c)
    with pytest.raises(ModError, match=message):
        mods.table(c)


def test_mentions_are_other_names_in_a_table_namespace():
    got = mods.mentions(["ui.toast", "fs.read"], ["ui.toast", "ui.old", "fs.gone", "x.y", "ui"])
    assert got == ["fs.gone", "ui.old"]


def test_strings_read_constants_records_and_compares():
    image = SimpleNamespace(
        constant_count=2,
        constant=lambda i: SimpleNamespace(text=["ui.a", "plain"][i]),
        record_count=2,
        record=lambda r: ["fs.b", ""][r],
    )
    assert mods.strings(image, ["agent.c", "agent."]) == {"ui.a", "fs.b", "agent.c"}


def events(c):
    return mods.events(c, LISTS.get)


def test_events_are_the_dotted_literals_of_the_list():
    assert events(corpus()) == sorted(EVENTS)


@pytest.mark.parametrize(
    ("darrays", "message"),
    [
        ({"0xe": [HOOKS, *(s(e) for e in EVENTS), None]}, "no events"),
        ({"0xe": [HOOKS, *(s(e) for e in EVENTS), s("not an event")]}, "no events"),
        ({"0xe": [HOOKS, *(s(e) for e in EVENTS[:7])]}, "0 arrays"),
        ({"0xe": [s(e) for e in EVENTS]}, "0 arrays"),
        ({k: [HOOKS, *(s(e) for e in EVENTS)] for k in ("0xe", "0xf")}, "2 arrays"),
        # Spreads that could carry events: an inline list, an array literal, no list at all.
        ({"0xe": [["...", ["g", "0x200"]], *(s(e) for e in EVENTS)]}, "constant list at 0x200"),
        ({"0xe": [["...", ["g", "0x300"]], *(s(e) for e in EVENTS)]}, "constant list at 0x300"),
        ({"0xe": [["...", ["a", "0x5"]], *(s(e) for e in EVENTS)]}, "a spread of"),
        ({"0xe": [["...", ["C", "0x9", [None], "0x8"]], *(s(e) for e in EVENTS)]}, "no constant"),
    ],
)
def test_event_lists_the_rule_cannot_read_throw(darrays, message):
    with pytest.raises(ModError, match=message):
        events(corpus(darrays=darrays))


def image_with_list(texts, listed):
    """A byte image: "mov esi, 8" at 0x1000, cell 8 pointing at a constant list of the first
    `listed` texts. Every text is a string constant."""
    sub, cells, base = 0x40, 0x80, 0x100
    data = bytearray(0x400)
    data[0x10:0x15] = bytes.fromhex("be08000000")
    data[sub + 0x214 : sub + 0x218] = (cells - sub).to_bytes(4, "little")
    data[sub + 0x20C : sub + 0x210] = (base - sub).to_bytes(4, "little")
    data[cells + 8 : cells + 12] = (0).to_bytes(4, "little")
    n = listed
    data[base : base + 16] = b"".join(x.to_bytes(4, "little") for x in (n, 0x48, n, n))
    for k in range(n):
        data[base + 16 + 8 * k : base + 24 + 8 * k] = ((k + 1) << 3).to_bytes(8, "little")
    return SimpleNamespace(
        data=bytes(data),
        subheader=sub,
        u32=lambda a: int.from_bytes(data[a : a + 4], "little"),
        u64=lambda a: int.from_bytes(data[a : a + 8], "little"),
        constant_count=len(texts),
        constant=lambda i: SimpleNamespace(text=texts[i]),
        record_count=0,
        record=None,
        offset_of=lambda v: v - 0xFF0 if 0x1000 <= v < 0x1400 else None,
    )


def test_constant_lists_are_read_from_the_cell_behind_the_site():
    image = image_with_list(["PreToolUse", "Stop"], 2)
    assert cell_strings(image, 8) == ["PreToolUse", "Stop"]
    read = mods.constant_list(image)
    assert read(0x1000) == ["PreToolUse", "Stop"]
    assert read(0x1001) is None  # no "mov esi" there
    assert read(0x2000) is None  # outside the file


def test_records_prefix_methods_and_mentions():
    image = image_with_list(["PreToolUse", "Stop", "ui.old"], 2)
    c = corpus(darrays={"0xe": [["...", ["g", "0x1000"]], *(s(e) for e in EVENTS)]})
    got = mods.records(image, c)
    assert got["modMethods"][0] == "$.ui.m0"
    assert got["modMentions"] == ["$.ui.old"]
    assert got["modEvents"] == sorted(EVENTS)
