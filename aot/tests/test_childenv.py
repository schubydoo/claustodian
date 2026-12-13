from types import SimpleNamespace

import pytest

from claustodian_aot import shapes
from claustodian_aot.envs import ChildEnvError, child_env_names
from claustodian_aot.image import AotFormatError
from claustodian_aot.shapes import copy_helpers, user_code_start

USER0, RUNTIME, COPY = 0x5000, 0x100, 0x200


def obj(*keys, t=1):
    return {"t": t, "k": [[k, v, False] for k, v in keys]}


def ref(a):
    return ["o", a]


def call(target, *args):
    return ["C", hex(target), list(args), "0x9"]


CORPUS = {
    "objects": {
        # Env sites, each reaching a literal by another path.
        "0x1": obj(("env", ref("0x10"))),
        "0x2": obj(("childEnv", call(USER0 + 8, ref("0x11")))),
        "0x3": obj(("env", call(COPY, ref("0x12")))),
        "0x4": obj(("env", call(0, ref("0x13"), ref("0x14")))),
        "0x5": obj(("env", ["K", "0x700", 0x10])),
        "0x6": obj(("env", call(RUNTIME, ref("0x15")))),
        "0x7": obj(("environment", ref("0x16")), ("ENV", ref("0x16"))),
        "0x8": obj(("env", ref("0x20"))),
        "0x9": obj(("env", ref("0x30"))),
        # The literals.
        "0x10": obj(("LITERAL_NAME", ["s", "x"]), ("lower", ["s", "x"]), ("NO", ["s", "x"])),
        "0x11": obj(("USER_CALL_NAME", None)),
        "0x12": obj(("COPY_NAME", None)),
        "0x13": obj(("UNION_ONE", None)),
        "0x14": obj(("UNION_TWO", None)),
        "0x15": obj(("RUNTIME_NAME", None)),
        "0x16": obj(("NOT_A_SITE", None)),
        "0x17": obj(("CAPTURED_NAME", None)),
        "0x18": obj(("ASSIGNED_NAME", None)),
        "0x19": obj(("SPREAD_NAME", None)),
        "0x1a": obj(("DEEP_SPREAD", None)),
        # A spread chain: 0x20 spreads 0x21, which spreads 0x19 and 0x22 ...
        "0x20": obj(("...", ref("0x21"))),
        "0x21": obj(("...", ref("0x19")), ("...", ref("0x22"))),
        "0x22": obj(("...", ref("0x23"))),
        "0x23": obj(("...", ref("0x1a"))),
        # The global process.env shape lists every key, so only a stored value counts.
        "0x30": obj(("NODE_ENV", None), ("TZ", None), ("STORED_NAME", ["s", "x"]),
                    ("LISTED", None), t=9),
        "0x31": obj(("NODE_ENV", None), ("TZ", None), t=9),
        "0x32": obj(("NODE_ENV", None), ("TZ", None), ("LITERAL_COPY", None), t=8),
        "0x33": obj(("env", ref("0x32"))),
        # A dynamic object is never the process.env shape, however many keys it has.
        "0x34": {"t": "dyn", "k": [[k, None, False] for k in ("NODE_ENV", "TZ", "A", "B", "C")]},
    },
    "caps": {"0x700": {"16": [ref("0x17")]}},
    "assigns": {"0x800": ["env", ref("0x18")], "0x801": ["name", ref("0x16")]},
    "returns": {},
}  # fmt: skip


def test_the_keys_of_each_object_that_reaches_an_env_site():
    assert child_env_names(CORPUS, USER0, {COPY}) == [
        "ASSIGNED_NAME",
        "CAPTURED_NAME",
        "COPY_NAME",
        "LITERAL_COPY",
        "LITERAL_NAME",
        "NODE_ENV",
        "SPREAD_NAME",
        "STORED_NAME",
        "UNION_ONE",
        "UNION_TWO",
        "USER_CALL_NAME",
    ]


def test_value_depth_is_bounded():
    def nest(value, depth):
        for _ in range(depth):
            value = call(USER0, value)
        return value

    # 2.1.339: env: {...f(x)} is a union, then a copy helper, then the call of f. f returns a
    # union, then a copy helper, then the object.
    helper = hex(USER0 + 0x40)
    corpus = {"objects": {"0x1": obj(("env", nest(ref("0x11"), 7))),
                          "0x11": obj(("DEEP_NAME", None)),
                          "0x2": obj(("env", nest(ref("0x12"), 6))),
                          "0x12": obj(("LIMIT_NAME", None)),
                          "0x3": obj(("env", call(0, call(COPY, call(USER0 + 0x40))))),
                          "0x13": obj(("SPREAD_RETURN_NAME", None))},
              "caps": {}, "assigns": {},
              "returns": {helper: [call(0, call(COPY, ref("0x13")))]}}  # fmt: skip
    assert child_env_names(corpus, USER0, {COPY}) == ["LIMIT_NAME", "SPREAD_RETURN_NAME"]


def test_no_env_site_throws():
    corpus = {
        "objects": {"0x1": obj(("env", ref("0x2"))), "0x2": obj(("lower", None))},
        "caps": {},
        "assigns": {},
        "returns": {},
    }
    with pytest.raises(ChildEnvError, match="no object reaches an env site"):
        child_env_names(corpus, USER0, set())


def test_user_code_starts_after_the_largest_gap(monkeypatch):
    entries = [0x100, 0x180, 0x200, 0x5000, 0x5040, 0x5100]
    monkeypatch.setattr(shapes, "function_table", lambda _i: (0, len(entries) + 1))
    monkeypatch.setattr(shapes, "function_code", lambda _i, _c, i: [*entries, None][i])
    assert user_code_start(None, None) == 0x5000
    monkeypatch.setattr(shapes, "function_table", lambda _i: (0, 1))
    with pytest.raises(AotFormatError, match="fewer than two"):
        user_code_start(None, None)


SPREAD = bytes.fromhex("498575680f85000000004989ca4109d20f8500000000807e0561")
INTO = bytes.fromhex("498555687401c331c94531c04531c9e9") + (0x40).to_bytes(4, "little")
FAMILY = bytes.fromhex("498555687500807a05027500458b9c8500000600")


def code(*blobs):
    out = bytearray()
    at = {}
    for name, blob in blobs:
        at.setdefault(name, []).append(0x1000 + len(out))
        out += blob + b"\x90" * 8
    return SimpleNamespace(bytes=bytes(out), va=0x1000), at


def test_copy_helpers_by_shape():
    c, at = code(("spread", SPREAD), ("spread", SPREAD), ("into", INTO), *[("family", FAMILY)] * 7)
    into_target = at["into"][0] + len(INTO) + 0x40
    assert copy_helpers(c) == {at["spread"][0], into_target, *at["family"]}
    c, _ = code(("spread", SPREAD), ("into", INTO), *[("family", FAMILY)] * 7)
    with pytest.raises(AotFormatError, match="1 spread-copy, 1 copy-into and 7 family"):
        copy_helpers(c)


def test_the_objects_that_a_called_user_function_returns():
    getter = hex(USER0 + 0x40)
    corpus = {
        "objects": {
            "0x1": obj(("env", ["R", hex(USER0 + 0xC0), "0x9"])),
            "0x2": obj(("env", call(USER0 + 0x40, ref("0x11")))),
            "0x3": obj(("env", ["R", hex(RUNTIME), "0x9"])),
            "0x10": obj(("RETURNED_NAME", None)),
            "0x11": obj(("ARGUMENT_NAME", None)),
            "0x12": obj(("NESTED_RETURN", None)),
            "0x13": obj(("RETURNED_ARGUMENT", None)),
            "0x14": obj(("CAPTURED_IN_RETURN", None)),
            "0x15": obj(("RUNTIME_RETURN", None)),
            "0x16": obj(("RESULT_NAME", None)),
        },
        "caps": {"0x700": {"16": [ref("0x14")]}},
        "assigns": {},
        # A return gives its objects and call arguments, but no variable and no further return.
        "returns": {
            getter: [ref("0x10"), call(USER0, ref("0x13")), ["R", hex(USER0 + 0x80), "0x9"],
                     ["K", "0x700", 16]],
            hex(USER0 + 0x80): [ref("0x12")],
            hex(RUNTIME): [ref("0x15")],
            hex(USER0 + 0xC0): [ref("0x16")],
        },
    }  # fmt: skip
    assert child_env_names(corpus, USER0, set()) == [
        "ARGUMENT_NAME",
        "RESULT_NAME",
        "RETURNED_ARGUMENT",
        "RETURNED_NAME",
    ]
