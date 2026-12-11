from types import SimpleNamespace

import capstone
import pytest

from claustodian_aot.registries import Betas, RegistryError, hook_events, models
from claustodian_aot.templates import Key

LIST = ["PreToolUse", "PostToolUse", "Stop"]


def corpus(arrays=None, cells=None, darrays=None, objects=None):
    return {
        "arrays": arrays or {},
        "cells": cells or {},
        "darrays": darrays or {},
        "objects": objects or {},
    }


def s(text):
    return ["s", text]


def test_hook_list_is_the_largest_array_of_event_names():
    c = corpus(
        cells={"0x1": LIST, "0x2": ["PreToolUse", "PostToolUse"], "0x3": list(LIST)},
        arrays={"0x4": [s("PreToolUse"), ["o", "0x9"]], "0x5": [s("Other")]},
        darrays={"0x6": [s("PreToolUse")]},
    )
    assert hook_events(c) == sorted(LIST)


def test_runner_labels_never_make_the_list():
    c = corpus(cells={"0x1": LIST, "0x2": [*LIST, "Extra", "StatusLine"]})
    with pytest.raises(RegistryError, match="Extra"):
        hook_events(c)
    c = corpus(cells={"0x1": LIST, "0x2": ["PreToolUse", "Stop", "StatusLine"]})
    assert hook_events(c) == sorted(LIST)


def test_hook_lists_that_disagree_or_are_missing_throw():
    with pytest.raises(RegistryError, match="disagree"):
        hook_events(corpus(cells={"0x1": LIST, "0x2": ["PreToolUse", "PostToolUse", "Start"]}))
    with pytest.raises(RegistryError, match="no hook event list"):
        hook_events(corpus(cells={"0x1": ["PreToolUse", "lower"]}))


ABSENT = object()


def entry(n, provider, display=ABSENT):
    keys = [["id", s(f"claude-m-{n}"), 0], ["provider_ids", provider, 0]]
    if display is not ABSENT:
        keys.append(["display_name", display, 0])
    return {"t": 1, "k": keys}


def registry(extra=None):
    objects = {}
    for n in range(10):
        objects[f"0x{n}1"] = entry(n, ["o", f"0x{n}2"], s(f"Model {n}"))
        objects[f"0x{n}2"] = {"t": 2, "k": [["first_party", s(f"claude-m-{n}"), 0]]}
    objects.update(extra or {})
    return corpus(objects=objects)


def test_models_read_the_registry():
    got = models(
        registry(
            {
                # The schema object: its display name is a call.
                "0xa1": entry("s", ["C", "0x1", [], "0x2"], ["C", "0x3", [], "0x4"]),
                # A null or a retirement date is no model.
                "0xb1": entry("n", ["o", "0xb2"]),
                "0xb2": {"t": 2, "k": [["first_party", ["i", 2], 0]]},
                "0xc1": entry("d", ["o", "0xc2"]),
                "0xc2": {"t": 2, "k": [["first_party", s("June 15, 2026"), 0]]},
                # Provider ids without a first-party id, and no display name.
                "0xe1": entry("e", ["o", "0xe2"]),
                "0xe2": {"t": 2, "k": [["bedrock", s("anthropic.claude-e"), 0]]},
                # A display name alone is no registry entry.
                "0xd1": {"t": 3, "k": [["display_name", s("Plain"), 0]]},
            }
        )
    )
    assert len(got) == 10
    assert got[0] == {"id": "claude-m-0", "name": "Model 0"}


@pytest.mark.parametrize(
    ("extra", "message"),
    [
        ({"0xa1": entry("x", ["C", "0x1", [], "0x2"], s("Lost"))}, "no readable first-party"),
        ({"0xa1": entry("x", None, s("Lost"))}, "no readable first-party"),
        ({"0xa1": entry("x", ["C", "0x1", [], "0x2"], None)}, "no readable first-party"),
        (
            {"0xa1": entry("x", ["o", "0xa2"]), "0xa2": {"t": 2, "k": [["first_party", None, 0]]}},
            "first-party id None",
        ),
        (
            {
                "0xa1": entry("x", ["o", "0xa2"], ["C", "0x1", [], "0x2"]),
                "0xa2": {"t": 2, "k": [["first_party", s("claude-m-1"), 0]]},
            },
            "display name",
        ),
        (
            {
                "0xa1": entry("x", ["o", "0xa2"], None),
                "0xa2": {"t": 2, "k": [["first_party", s("claude-m-1"), 0]]},
            },
            "display name",
        ),
        (
            {
                "0xa1": entry("x", ["o", "0xa2"], s("Other")),
                "0xa2": {"t": 2, "k": [["first_party", s("claude-m-1"), 0]]},
            },
            "two display names",
        ),
    ],
)
def test_unreadable_model_entries_throw(extra, message):
    with pytest.raises(RegistryError, match=message):
        models(registry(extra))


def test_a_short_model_registry_throws():
    c = registry()
    del c["objects"]["0x01"]
    with pytest.raises(RegistryError, match="floor"):
        models(c)


VA = 0x1000
# Each fixture object is an allocation call, then the stores into its slots.
ALLOC = "e800000000"
KOL = ALLOC + "48895818" + "c7400800000100" + "48895820" + "e800000000"  # rbx, rbx
OTHER = ALLOC + "48895818" + "48894820" + "e800000000"  # rbx, rcx
# The inlined form: an immediate first, then the register into both slots.
INLINED = ALLOC + "c7401000000000" + "488b7dc0" + "48897818" + "48c7402000000000" + "48897820"
CHANGED = {
    "a register written between the stores": ALLOC + "48895818" + "4889cb" + "48895820",
    "its 32-bit name written": ALLOC + "48895818" + "89cb" + "48895820",
    "a branch between the stores": ALLOC + "48895818" + "7500" + "48895820",
    "the object pointer replaced": ALLOC + "48895818" + "4889c8" + "48895820",
    "an immediate in both slots": ALLOC + "48c7401800000000" + "48c7402000000000",
}


def betas(extra=None, code=""):
    objects = {
        f"0x{n}": {"t": 7, "k": [["name", s(f"beta_{n}"), 0], ["header", s(f"h-{n}"), 0]]}
        for n in range(12)
    }
    objects["0xa0"] = {"t": 7, "k": [["name", s("beta_0"), 0], ["header", s("h-0"), 0]]}
    objects["0xb0"] = {"t": 7, "k": [["name", s("kr"), 0], ["header", ["i", 2], 0]]}
    objects.update(extra or {})
    data = bytes.fromhex(code)
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    md.detail = True
    reader = Betas.__new__(Betas)
    reader.corpus = corpus(objects=objects)
    reader.md = md
    reader.code = SimpleNamespace(bytes=data, va=VA)
    keys = (Key(0x18, "name", 0), Key(0x20, "header", 0))
    reader.templates = {7: SimpleNamespace(keys=keys)}
    return reader


def test_betas_pair_each_header_with_its_names():
    got = betas().records()
    assert len(got) == 12
    assert got[0] == {"header": "h-0", "names": ["beta_0"]}


def test_the_fallback_that_stores_one_register_twice_is_skipped():
    unknown = {"t": 7, "k": [["name", None, 0], ["header", ["i", 0], 0]]}
    assert len(betas({hex(VA): unknown}, KOL).records()) == 12
    assert len(betas({hex(VA): unknown}, INLINED).records()) == 12
    with pytest.raises(RegistryError, match="unreadable"):
        betas({hex(VA): unknown}, OTHER).records()
    with pytest.raises(RegistryError, match="unreadable"):
        betas({"d0x5": unknown}, KOL).records()


def test_bad_beta_shapes_throw():
    with pytest.raises(RegistryError, match="registers"):
        betas({"0xc0": {"t": 7, "k": [["name", s("Bad"), 0], ["header", s("h-x"), 0]]}}).records()
    reader = betas()
    for n in range(2):
        del reader.corpus["objects"][f"0x{n}"]
    with pytest.raises(RegistryError, match="floor"):
        reader.records()


@pytest.mark.parametrize("code", CHANGED.values(), ids=CHANGED.keys())
def test_two_stores_of_different_values_throw(code):
    unknown = {"t": 7, "k": [["name", None, 0], ["header", None, 0]]}
    with pytest.raises(RegistryError, match="unreadable"):
        betas({hex(VA): unknown}, code).records()
