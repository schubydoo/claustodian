import struct
from types import SimpleNamespace

import pytest

from claustodian_aot import control
from claustodian_aot.control import Control, ControlError

from .fake_image import FakeCode

VA = 0x1000
LOADER, CREATOR = 0x1F00, 0x1F80
LIT = "0xe03b60c"
TEXTS = ["Messages the agent loop originates.", "Requests a client sends to drive the loop.", "x"]
BODIES = {0: 0x1300, 1: 0x1400, 2: 0x1500, 3: 0x1580}
STARTS = [0x1000, 0x1100, 0x1180, 0x1200, 0x1300, 0x1400, 0x1500, 0x1580, 0x1600, 0x1700]


def call(at, target):
    return b"\xe8" + struct.pack("<i", target - (at + 5))


def member_read(slot):
    return b"\x4d\x8b\x85" + struct.pack("<i", slot) + b"\x49\x83\xf8\x0a\x0f\x86\x00\x00\x00\x00"


def put(code, at, blob):
    code[at - VA : at - VA + len(blob)] = blob


def build(unions=None, stores=None, loads=None):
    """Union 0x1000 reads slots -0x10 and -0x18 and loads the cli_to_host marker. Union 0x1100
    reads slot -0x20 and loads the host_to_cli marker. Init 0x1200 fills the slots with the
    closures of functions 0, 1 and 2."""
    code = bytearray(0x1000)
    unions = unions or {0x1000: [-0x10, -0x18], 0x1100: [-0x20]}
    loads = loads or {0x1040: 0, 0x1140: 1}
    stores = stores or {-0x10: 0, -0x18: 1, -0x20: 2}
    for f, slots in unions.items():
        for k, slot in enumerate(slots):
            put(code, f + 0x10 * k, member_read(slot))
    for at, i in loads.items():
        i, target = i if isinstance(i, tuple) else (i, LOADER)
        put(code, at, b"\xbf" + struct.pack("<I", i) + call(at + 5, target))
    for k, (slot, fid) in enumerate(stores.items()):
        at = 0x1200 + 0x30 * k
        # The closure is the last one created before the store: function 3 builds no schema.
        put(code, at, b"\xbf\x03\x00\x00\x00" + call(at + 5, CREATOR))
        put(code, at + 10, b"\xbf" + struct.pack("<I", fid) + call(at + 15, CREATOR))
        # A call that creates no closure, between the closure and the store, does not count.
        put(code, at + 20, b"\xbf\x03\x00\x00\x00" + call(at + 25, 0x1E00))
        put(code, at + 30, b"\x4d\x89\x85" + struct.pack("<i", slot))
    return bytes(code)


def subtype(*names):
    if len(names) == 1:
        return ["f", LIT, names[0]]
    return ["C", "0x0", [["f", LIT, n] for n in names], "0x9"]


OBJECTS = {
    "0x1310": {"k": [["subtype", subtype("initialize"), False]]},
    "0x1410": {"k": [["subtype", subtype("interrupt"), False]]},
    # Two outer objects: the one allocated last is the schema. The nested one is a field.
    "0x1508": {"k": [["subtype", subtype("old_name"), False]]},
    # An object that refers to itself is not nested in itself.
    "0x1510": {
        "k": [
            ["subtype", subtype("can_use_tool"), False],
            ["x", ["o", "0x1520"], False],
            ["self", ["o", "0x1510"], False],
        ]
    },
    "0x1520": {"k": [["subtype", subtype("nested_field"), False]]},
    "0x1710": {"k": [["subtype", ["s", "keep_alive"], False]]},
}
# Compared literals that are no subtype names do not count toward the switch.
COMPARES = {
    "initialize": [0x1610],
    "interrupt": [0x1620],
    "keep_alive": [0x1630],
    "Not A Name": [0x1660],
    "x-y": [0x1670],
}
DESCRIPTIONS = {0x1300: "Starts.", 0x1400: None}


def reader(monkeypatch, code=None, objects=None, compares=None):
    monkeypatch.setattr(control, "MIN_SCHEMAS", 1)
    monkeypatch.setattr(control, "MIN_MEMBERS", 1)
    monkeypatch.setattr(control, "function_code", lambda _i, _c, fid: BODIES.get(fid))
    c = Control.__new__(Control)
    c.image = SimpleNamespace(
        constant_count=len(TEXTS), constant=lambda i: SimpleNamespace(text=TEXTS[i])
    )
    c.objects = OBJECTS if objects is None else objects
    c.settings = SimpleNamespace(describe=DESCRIPTIONS.get)
    c.compares = COMPARES if compares is None else compares
    c.code = SimpleNamespace(bytes=code or build(), va=VA)
    c.h = SimpleNamespace(closure={CREATOR: "rax"}, loadreg={LOADER: "rax"})
    c.starts = STARTS
    return c


def record(symbol, direction, description, evidence, admitted):
    return {
        "symbol": symbol,
        "family": "control_request",
        "direction": direction,
        "description": description,
        "evidence": evidence,
        "admittedBy": admitted,
    }


def test_records_read_unions_slots_and_the_switch(monkeypatch):
    assert reader(monkeypatch).records() == [
        record("can_use_tool", "host_to_cli", "", "schema", "union"),
        record("initialize", "cli_to_host", "Starts.", "schema", "both"),
        record("interrupt", "cli_to_host", "", "schema", "both"),
        record("keep_alive", None, "", "call_site", "dispatch"),
    ]


def test_a_dispatch_only_name_has_dispatch_evidence(monkeypatch):
    compares = {**COMPARES, "can_use_tool": [0x1650], "end_session": [0x1640]}
    names = {r["symbol"]: r for r in reader(monkeypatch, compares=compares).records()}
    assert names["end_session"] == record("end_session", None, "", "dispatch", "dispatch")


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"unions": {0x1000: [-0x10, -0x28], 0x1100: [-0x20]}}, "want one subtype"),
        ({"loads": {0x1040: 0, 0x1050: 1, 0x1140: 1}}, "both direction descriptions"),
        ({"loads": {0x1040: 0}}, "one union per direction"),
        ({"unions": {0x1000: [-0x10, -0x18], 0x1100: [-0x20, -0x10]}}, "both direction unions"),
        ({"stores": {-0x10: 0, -0x18: 1, -0x20: 3}}, "want one subtype"),
        # A positive offset is no module slot, so a closure stored there names nothing.
        (
            {
                "unions": {0x1000: [-0x10, -0x18, 0x30], 0x1100: [-0x20]},
                "stores": {-0x10: 0, -0x18: 1, -0x20: 2, 0x30: 0},
            },
            "want one subtype",
        ),
        # A marker string that no string loader loads marks nothing.
        ({"loads": {0x1040: 0, 0x1060: (1, 0x1E00), 0x1140: 1}}, None),
    ],
)
def test_unreadable_unions_throw(monkeypatch, kwargs, message):
    if message is None:
        assert len(reader(monkeypatch, build(**kwargs)).records()) == 4
        return
    with pytest.raises(ControlError, match=message):
        reader(monkeypatch, build(**kwargs)).records()


def test_the_switch_must_be_one_function_of_mostly_members(monkeypatch):
    other = {"a_name": [0x1610], "b_name": [0x1620], "c_name": [0x1630]}
    with pytest.raises(ControlError, match="no function compares"):
        reader(monkeypatch, compares={"initialize": [0x1610], **other}).records()
    two = {"initialize": [0x1610, 0x1710], "interrupt": [0x1620, 0x1720]}
    with pytest.raises(ControlError, match="two candidate control switches"):
        reader(monkeypatch, compares=two).records()


def test_floors_throw(monkeypatch):
    c = reader(monkeypatch)
    monkeypatch.setattr(control, "MIN_MEMBERS", 4)
    with pytest.raises(ControlError, match="hold 3 members"):
        c.records()
    monkeypatch.setattr(control, "MIN_SCHEMAS", 9)
    with pytest.raises(ControlError, match="no literal schema function"):
        c.records()


def test_a_ret_push_inside_a_call_starts_no_function(monkeypatch):
    # c3 55 53 c3: a real start at +1. e8 c3 55 61 ff: a call whose offset holds c3 55 at +5.
    monkeypatch.setattr(control, "function_table", lambda _i: (0, 0))
    code = bytes.fromhex("c35553c3" "e8c35561ff" "c3")  # fmt: skip
    c = Control(None, {"objects": {}}, None, {}, FakeCode(VA, code), SimpleNamespace())
    assert c.starts == [VA + 1]
