import struct
from types import SimpleNamespace

import capstone
import pytest

from claustodian_aot import envs
from claustodian_aot.envs import AccessorMapError, EnvRegistry, EnvRegistryError, accessor_names

VA = 0x1000
CREATOR, ALLOC, LOADER, KEEP = 0x1F00, 0x1F40, 0x1F80, 0x1FC0
WRAP = 0xC90
SHARED = [-0x100, -0xF8, -0xF0, -0xE8, -0xE0]  # str, rawStr, bool, triBool, int
REGS = {"rax": 0, "rcx": 1, "rdx": 2, "rsi": 6, "rdi": 7, "r12": 12}


def slot_op(opcode, reg, d):
    r = REGS[reg]
    rex = 0x49 | (4 if r >= 8 else 0)
    return bytes([rex, opcode, 0x80 | (r & 7) << 3 | 5]) + struct.pack("<i", d)


def load(reg, d):
    return slot_op(0x8B, reg, d)


def store(reg, d):
    return slot_op(0x89, reg, d)


class Asm:
    def __init__(self, at):
        self.at = at
        self.out = bytearray()

    def emit(self, blob):
        self.out += blob

    def call(self, target):
        here = self.at + len(self.out)
        self.out += b"\xe8" + struct.pack("<i", target - (here + 5))

    def create(self, fid, between=b""):
        self.out += b"\xbf" + struct.pack("<I", fid) + between
        self.call(CREATOR)


def build(shared=SHARED, fresh=True, others=True):
    """Init function 0x1000 stores a value into each key's slot. Key i reads slot -0x1000 - 8i."""
    keys = {}
    a = Asm(VA)
    a.emit(b"\x55\x48\x89\xe5")

    def key(name):
        d = -0x1000 - 8 * len(keys)
        keys[name] = d
        return d

    # Two keys per shared descriptor, and one key from a slot that no other key uses.
    for i, t in enumerate(("STR", "RAW_STR", "BOOL", "TRI_BOOL", "INT")):
        for n in (1, 2):
            a.emit(load("rcx", shared[i]) + store("rcx", key(f"{t}_{n}")))
    a.emit(load("rcx", -0x400) + store("rcx", key("OTHER_SLOT")))
    # Through a stack slot and a call that changes only rax.
    a.emit(load("rcx", shared[2]) + b"\x48\x89\x4d\xf8")
    a.call(KEEP)
    a.emit(b"\x48\x8b\x55\xf8" + store("rdx", key("VIA_STACK")))
    # A register that a call keeps, past a compare.
    a.emit(load("rcx", shared[3]))
    a.call(KEEP)
    a.emit(b"\x48\x83\xf9\x00" + store("rcx", key("VIA_KEEP")))
    # A stack slot that a later write replaces, by an immediate or with another width.
    for name, overwrite in (
        ("STACK_IMMEDIATE", b"\x48\xc7\x45\xf0\x00\x00\x00\x00"),
        ("STACK_DWORD", b"\xc7\x45\xf0\x00\x00\x00\x00"),
        ("STACK_UNKNOWN", b"\x48\x89\x5d\xf0"),
        ("STACK_ADD", b"\x48\x01\x4d\xf0"),
    ):
        a.emit(load("rcx", shared[1]) + b"\x48\x89\x4d\xf0" + overwrite)
        a.emit(b"\x48\x8b\x55\xf0" + store("rdx", key(name)))
    # A value that goes through memory is not followed.
    a.emit(load("rcx", shared[0]) + b"\x48\x89\x08\x48\x8b\x10" + store("rdx", key("VIA_MEMORY")))
    # A call that may change every caller-saved register.
    a.emit(load("rsi", shared[0]))
    a.call(CREATOR)
    a.emit(store("rsi", key("AFTER_CALL")))
    # A string value.
    a.emit(b"\xbf\x01\x00\x00\x00")
    a.call(LOADER)
    a.emit(store("rax", key("A_STRING")))
    if fresh:
        for name, inner, between in (
            ("FRESH_INT", WRAP + 1, b""),
            ("FRESH_ENUM", WRAP + 4, b""),
            ("FRESH_NAMES", WRAP + 3, b"\x4c\x89\xe0"),
        ):
            a.create(inner, between)
            a.create(WRAP)
            # A string loader also takes an id in edi. It creates no closure.
            a.emit(b"\xbf\x05\x00\x00\x00")
            a.call(LOADER)
            a.call(ALLOC)
            a.emit(store("rax", key(name)))
    # An allocation without the wrapper, and one where the wrapper is the only closure. Both
    # come after a fresh descriptor, whose closures are still inside the search window.
    if others:
        a.create(WRAP + 1)
        a.create(0x77)
        a.call(ALLOC)
        a.emit(store("rax", key("NO_WRAPPER")))
        a.create(WRAP)
        a.call(ALLOC)
        a.emit(store("rax", key("WRAPPER_ONLY")))
    a.emit(b"\xc3")
    code = bytearray(0x1000)
    code[: len(a.out)] = a.out
    assert len(a.out) < 0x800
    getters = {}
    for i, (name, d) in enumerate(keys.items()):
        at = 0x1800 + 0x10 * i
        code[at - VA : at - VA + 8] = load("rax", d) + b"\xc3"
        getters[name] = at
    return bytes(code), getters


def registry(monkeypatch, code_and_getters=None, extra=()):
    monkeypatch.setattr(envs, "MIN_SHARED_USES", 2)
    code, getters = code_and_getters or build()
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    keys = [[n, ["F", hex(at)], False] for n, at in getters.items()]
    objects = {"0x5000": {"k": keys + list(extra)}}
    return EnvRegistry(
        SimpleNamespace(),
        {"objects": objects},
        SimpleNamespace(
            bytes=code, va=VA, disasm=lambda s, n: md.disasm(code[s - VA : s - VA + n], s)
        ),
        SimpleNamespace(alloc={ALLOC: "rax"}, closure={CREATOR: "rax"}, capture_closure={}),
        lambda t: {"rax"} if t == KEEP else None,
    )


def test_types_come_from_shared_and_fresh_descriptors(monkeypatch):
    assert registry(monkeypatch).types() == {
        "BOOL_1": "bool",
        "BOOL_2": "bool",
        "FRESH_ENUM": "enum",
        "FRESH_INT": "int",
        "FRESH_NAMES": "names",
        "INT_1": "int",
        "INT_2": "int",
        "RAW_STR_1": "rawStr",
        "RAW_STR_2": "rawStr",
        "STR_1": "str",
        "STR_2": "str",
        "TRI_BOOL_1": "triBool",
        "TRI_BOOL_2": "triBool",
        "VIA_KEEP": "triBool",
        "VIA_STACK": "bool",
    }


def test_keys_without_a_slot_getter_are_skipped(monkeypatch):
    code, getters = build()
    code = bytearray(code)
    # "mov rcx,[r13+D]; ret" and "cmp rax,[r13+D]; ret" are no getters.
    code[0x1F00 - VA : 0x1F08 - VA] = load("rcx", -0x1000) + b"\xc3"
    code[0x1F10 - VA : 0x1F18 - VA] = slot_op(0x3B, "rax", -0x1000) + b"\xc3"
    extra = [
        ["lower_case", ["F", hex(getters["STR_1"])], False],
        ["NO_CODE", ["F", None], False],
        ["NOT_A_CLOSURE", ["s", "x"], False],
        ["WRONG_GETTER", ["F", "0x1f00"], False],
        ["COMPARE_GETTER", ["F", "0x1f10"], False],
    ]
    types = registry(monkeypatch, (bytes(code), getters), extra).types()
    assert not {"lower_case", "NO_CODE", "NOT_A_CLOSURE", "WRONG_GETTER", "COMPARE_GETTER"} & set(
        types
    )


def test_two_types_for_one_key_throw(monkeypatch):
    code, getters = build()
    extra = [["STR_1", ["F", hex(getters["BOOL_1"])], False]]
    with pytest.raises(EnvRegistryError, match="STR_1 has several declared types"):
        registry(monkeypatch, (code, getters), extra).types()


def test_unreadable_descriptors_throw(monkeypatch):
    with pytest.raises(EnvRegistryError, match="not one run"):
        registry(monkeypatch, build(shared=[-0x100, -0xF8, -0xF0, -0xE8, -0xD0])).types()
    with pytest.raises(EnvRegistryError, match="no fresh descriptor allocation"):
        registry(monkeypatch, build(fresh=False, others=False)).types()
    with pytest.raises(EnvRegistryError, match="no key has a fresh descriptor"):
        registry(monkeypatch, build(fresh=False)).types()
    r = registry(monkeypatch)
    monkeypatch.setattr(envs, "MIN_SHARED_USES", 3)
    with pytest.raises(EnvRegistryError, match="want 5 shared descriptor slots"):
        r.types()


def test_accessor_names_come_from_maps_that_hold_a_proven_name():
    getter = ["F", "0x1000", None]
    corpus = {
        "objects": {
            "env": {"k": [["PROVEN_NAME", getter, False], ["OTHER_NAME", getter, False],
                          ["lowerName", getter, False], ["NO", getter, False],
                          ["STRING_VALUE", ["s", "x"], False]]},
            "unproven": {"k": [["NEVER", getter, False], ["CLAUDE_UNPROVEN", getter, False]]},
            "not_a_getter": {"k": [["PROVEN_NAME", ["s", "x"], False],
                                   ["CLAUDE_CONSTANT", None, False]]},
        }
    }  # fmt: skip
    assert accessor_names(corpus, {"PROVEN_NAME"}) == ["OTHER_NAME", "PROVEN_NAME"]
    with pytest.raises(AccessorMapError, match="no export map holds a proven env name"):
        accessor_names(corpus, {"STRING_VALUE", "CLAUDE_CONSTANT"})
