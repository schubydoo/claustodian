from types import SimpleNamespace

import pytest

from claustodian_aot import mods
from claustodian_aot.mods import ModError

RUN = {"t": 2, "k": [["check", None, False], ["run", None, False]]}
EVENTS = [f"ns.event{n}" for n in range(8)]


def s(text):
    return ["s", text]


def corpus(table_keys=None, extra=None, darrays=None):
    objects = {"0xr": RUN}
    keys = table_keys if table_keys is not None else [f"ui.m{n}" for n in range(10)]
    objects["0xt"] = {"t": 1, "k": [[k, ["o", "0xr"], False] for k in keys]}
    objects.update(extra or {})
    default = {"0xe": [["...", ["g", "0x1"]], *(s(e) for e in EVENTS), s("PreToolUse")]}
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


def test_events_are_the_dotted_literals_of_the_list():
    assert mods.events(corpus()) == sorted(EVENTS)


@pytest.mark.parametrize(
    ("darrays", "message"),
    [
        ({"0xe": [["...", None], *(s(e) for e in EVENTS), None]}, "no events"),
        ({"0xe": [["...", None], *(s(e) for e in EVENTS), s("not an event")]}, "no events"),
        ({"0xe": [["...", None], *(s(e) for e in EVENTS[:7])]}, "0 arrays"),
        ({"0xe": [s(e) for e in EVENTS]}, "0 arrays"),
        ({k: [["...", None], *(s(e) for e in EVENTS)] for k in ("0xe", "0xf")}, "2 arrays"),
    ],
)
def test_event_lists_the_rule_cannot_read_throw(darrays, message):
    with pytest.raises(ModError, match=message):
        mods.events(corpus(darrays=darrays))


def test_records_prefix_methods_and_mentions():
    image = SimpleNamespace(
        constant_count=1,
        constant=lambda i: SimpleNamespace(text="ui.old"),
        record_count=0,
        record=None,
    )
    got = mods.records(image, corpus())
    assert got["modMethods"][0] == "$.ui.m0"
    assert got["modMentions"] == ["$.ui.old"]
    assert got["modEvents"] == sorted(EVENTS)
