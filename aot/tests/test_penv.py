import struct
from types import SimpleNamespace

import pytest

from claustodian_aot import penv
from claustodian_aot.penv import ProcessEnv, ProcessEnvError

from .fake_image import FakeCode

VA = 0x10000
SLOT, OTHER, K = 0xF1C, 0xF46, 0x369
GETPATH1, GETPATH2, NOPATH = 0x11F00, 0x11F10, 0x11F20
BYVAL, ESIGET, R10REC, SITEGET, PURE, OPAQUE, LOADER, SLOW = (
    0x11900, 0x11920, 0x11940, 0x11960, 0x11980, 0x119A0, 0x119C0, 0x119E0,
)  # fmt: skip
SITES = {0x7000: "EDI_SITE_NAME", 0x7002: "R10_SITE_NAME"}
RECORDS = {
    0x200: "ESI_NAME",
    0x201: "R10REC_NAME",
    0x300: "STUB_NAME",
    0x301: "PARAM_NAME",
    0x302: "SLOW_NAME",
    0x303: "STACK_NAME",
    0x304: "MODULE_NAME",
    0x305: "OTHER_SLOT_NAME",
    0x306: "lower_name",
    0x307: "NOT_A_GET",
    0x308: "BRANCH_NAME",
    0x309: "LATE_NAME",
    0x30A: "SHARED_VAR_NAME",
}
CONSTANTS = {
    1: "BYVAL_NAME",
    2: "ARG_READER_NAME",
    3: "CALL_NAME",
    4: "VAR_NAME",
    5: "TWICE_NAME",
    6: "MIXED_NAME",
    7: "READER_VAR_NAME",
    8: "TAIL_NAME",
}
# Module variables that hold a string constant: offset -> constant.
STRING_VARS = {-0x200: 4, -0x210: 5, -0x220: 6}
STUBS = {  # record -> (stub address, get path)
    0x300: (0x11800, GETPATH1),
    0x301: (0x11810, GETPATH1),
    0x302: (0x11820, GETPATH1),
    0x303: (0x11830, GETPATH2),
    0x304: (0x11840, GETPATH2),
    0x305: (0x11850, GETPATH2),
    0x306: (0x11860, GETPATH2),
    0x308: (0x11870, GETPATH1),
    0x309: (0x11890, GETPATH1),
    0x30A: (0x118A0, GETPATH1),
    0x307: (0x11880, NOPATH),
}
TEXT = (
    b"x process.env.TEXT_NAME y process.env[ 'TEXT_BRACKET']"
    b" w process.env[`TEXT_TICK`] z process.env.lower"
)

# mov r12,[r13+0x32a8], the slot of 2.1.347. Older builds use 0x3498, and the reader learns it.
TABLE = b"\x4d\x8b\xa5\xa8\x32\x00\x00"
PROLOGUE = b"\x55\x48\x89\xe5"
WRITES_RCX = b"\x48\xc7\xc1\x01\x00\x00\x00\xc3"  # mov rcx,1; ret


def imm32(v):
    return struct.pack("<I", v)


def load_var(d):
    """mov rsi,[r13+d]; mov rax,rbx"""
    return b"\x49\x8b\xb5" + struct.pack("<i", d) + b"\x48\x89\xd8"


class Asm:
    def __init__(self, code, at):
        self.code, self.at = code, at

    def emit(self, blob):
        self.code[self.at - VA : self.at - VA + len(blob)] = blob
        self.at += len(blob)
        return self

    def rel(self, op, target):
        return self.emit(op + struct.pack("<i", target - (self.at + 5)))

    def call(self, target):
        return self.rel(b"\xe8", target)

    def slot_value(self, slot, into=b"\x49\x8b\x1c\xc4"):
        # mov rbx,[r12+rax*8] after the table load and the index
        return self.emit(TABLE + b"\xb8" + imm32(slot) + into)


def build(functions):
    code = bytearray(0x2000)
    for rec, (at, path) in STUBS.items():
        Asm(code, at).emit(b"\x41\xba" + imm32(rec)).rel(b"\xe9", path)
    Asm(code, BYVAL).emit(b"\x49\x89\xf0\x49\x09\xc0\xc3")
    Asm(code, ESIGET).emit(b"\x49\x85\x45\x68\x0f\x85\x00\x00\x00\x00\x4c\x8d\x04\x76\xc3")
    Asm(code, R10REC).emit(
        b"\x41\x81\xfa\xff\xff\x00\x00\x0f\x87\x00\x00\x00\x00\x49\x85\x45\x68" + WRITES_RCX
    )
    Asm(code, SITEGET).emit(b"\x48\x89\xc2\xc3")
    Asm(code, PURE).emit(b"\x49\x89\xc3\xc3")  # mov r11,rax; ret
    # A helper that writes more than r11 is no pure leaf: the walk handles its call.
    for at in (OPAQUE, LOADER, SLOW, GETPATH1, GETPATH2, NOPATH):
        Asm(code, at).emit(WRITES_RCX)
    a = Asm(code, VA)
    for f in functions:
        f(a)
    assert a.at < 0x11800
    return bytes(code)


F3, F4, F5 = 0x10600, 0x10640, 0x10680


def main_reads(a):
    a.emit(PROLOGUE).slot_value(SLOT)
    # The slow path right after the index: it pairs the slot with its id, and returns the value.
    a.emit(b"\xb8" + imm32(0x3000000 | (SLOT + K))).call(SLOW).call(STUBS[0x302][0])
    a.emit(b"\x48\x89\xd8").call(STUBS[0x300][0])  # mov rax,rbx; stub get
    a.emit(b"\x48\x89\xd8").call(STUBS[0x306][0])
    a.emit(b"\xbe" + imm32(1)).call(LOADER).emit(b"\x48\x89\xd8").call(BYVAL)
    a.emit(b"\x48\x89\xd8\xbe" + imm32(0x200)).call(ESIGET)
    a.emit(b"\x48\x89\xd8\x41\xba" + imm32(0x201)).call(R10REC)
    a.emit(b"\x48\x89\xd8\xbf" + imm32(0x7000)).call(SITEGET)
    a.emit(b"\x48\x89\xd8\x41\xba" + imm32(0x7002)).call(OPAQUE)
    # Through a stack slot, past a call that changes rcx.
    a.emit(b"\x48\x89\xd9\x48\x89\x4d\xf8").call(OPAQUE)
    a.emit(b"\x48\x8b\x45\xf8").call(STUBS[0x303][0])
    # A pure helper keeps rax.
    a.emit(b"\x48\x89\xd8").call(PURE).call(STUBS[0x308][0])
    # Into a module variable, into a callee, and into a two-argument reader.
    a.emit(b"\x49\x89\x9d\x00\xff\xff\xff")
    a.emit(b"\x48\x89\xdf").call(F3)
    a.emit(b"\xbe" + imm32(2)).call(LOADER).emit(b"\x48\x89\xdf").call(F4)
    # A stub that is no get path names nothing.
    a.emit(b"\x48\x89\xd8").call(STUBS[0x307][0])
    # Keyed by a string variable, by one with a second write, and MIXED_NAME by both forms.
    for d in STRING_VARS:
        a.emit(load_var(d)).call(BYVAL)
    a.emit(b"\xbe" + imm32(6)).call(LOADER).emit(b"\x48\x89\xd8").call(BYVAL)
    a.emit(b"\xc3")
    # The module variable alone, with no table load in the function.
    a.emit(PROLOGUE + b"\x49\x8b\x85\x00\xff\xff\xff").call(STUBS[0x304][0]).emit(b"\xc3")
    a.emit(PROLOGUE).slot_value(OTHER).emit(b"\x48\x89\xd8").call(STUBS[0x305][0])
    # The callee that reads PARAM_NAME also gets the other slot.
    a.emit(b"\x48\x89\xdf").call(F3).emit(b"\xc3")
    # A caller of the reader on the slot, with the key as a string constant.
    a.emit(PROLOGUE + b"\xbe" + imm32(3)).call(LOADER).call(F5).emit(b"\xc3")
    # And with the key in a string variable.
    a.emit(PROLOGUE + b"\x49\x8b\xb5" + struct.pack("<i", -0x230)).call(F5).emit(b"\xc3")
    # And as a tail jump: return f ? read("A") : read("B") in 2.1.339.
    a.emit(PROLOGUE + b"\xbe" + imm32(8)).call(LOADER).emit(b"\x41\x5b").rel(b"\xe9", F5)
    a.at = F3
    a.emit(PROLOGUE + b"\x48\x89\xf8").call(STUBS[0x301][0]).emit(b"\xc3")
    a.at = F4
    a.emit(PROLOGUE + b"\x48\x89\xf8").call(BYVAL).emit(b"\xc3")
    a.at = F5
    a.emit(PROLOGUE).slot_value(SLOT, b"\x49\x8b\x04\xc4").call(BYVAL).emit(b"\xc3")
    # Module init, which no walk visits: each string into its variable, then a second write.
    a.emit(PROLOGUE)
    for d, i in (*STRING_VARS.items(), (-0x230, 7)):
        a.emit(b"\xbe" + imm32(i)).call(LOADER).emit(b"\x49\x89\xb5" + struct.pack("<i", d))
    a.emit(b"\x49\xc7\x85" + struct.pack("<i", -0x210) + imm32(0))
    # A stack store at the same offset is no write to the variable: mov [rbp-0x200],rax
    a.emit(b"\x48\x89\x85" + struct.pack("<i", -0x200) + b"\xc3")
    # A read further past the table load than WALK_TAIL, before the next function starts.
    a.emit(PROLOGUE).slot_value(SLOT).emit(b"\x90" * (penv.WALK_TAIL + 0x10))
    a.emit(b"\x48\x89\xd8").call(STUBS[0x309][0]).emit(b"\xc3" + PROLOGUE + b"\xc3")
    # A tail jump ends the walk of no function, so it runs into the next one and sees its store.
    a.emit(PROLOGUE).slot_value(SLOT).rel(b"\xe9", OPAQUE)
    a.emit(PROLOGUE).slot_value(SLOT).emit(b"\x49\x89\x9d" + struct.pack("<i", -0x180) + b"\xc3")
    a.emit(PROLOGUE + b"\x49\x8b\x85" + struct.pack("<i", -0x180))
    a.call(STUBS[0x30A][0]).emit(b"\xc3")


def reader(monkeypatch, code=None, text=TEXT):
    monkeypatch.setattr(penv, "MIN_SLOT_NAMES", 3)
    monkeypatch.setattr(penv, "SLOT_LEAD", 2)
    monkeypatch.setattr(penv, "function_table", lambda _i: (0, 0))
    monkeypatch.setattr(ProcessEnv, "_site_table", lambda _s: None)
    code = code or build([main_reads])
    image = SimpleNamespace(
        record_count=0x1000,
        record=lambda r: RECORDS.get(r, ""),
        constant_count=16,
        constant=lambda i: SimpleNamespace(text=CONSTANTS.get(i)),
        data=text,
    )
    p = ProcessEnv(
        image,
        FakeCode(VA, code),
        SimpleNamespace(loadreg={LOADER: "rsi"}),
    )
    p.site = SITES.get
    return p


def test_every_read_form_names_the_variable(monkeypatch):
    p = reader(monkeypatch)
    assert p.k == K
    assert p.names() == [
        "ARG_READER_NAME",
        "BRANCH_NAME",
        "BYVAL_NAME",
        "CALL_NAME",
        "EDI_SITE_NAME",
        "ESI_NAME",
        "LATE_NAME",
        "MIXED_NAME",
        "MODULE_NAME",
        "PARAM_NAME",
        "R10REC_NAME",
        "R10_SITE_NAME",
        "READER_VAR_NAME",
        "SHARED_VAR_NAME",
        "SLOW_NAME",
        "STACK_NAME",
        "STUB_NAME",
        "TAIL_NAME",
        "TEXT_BRACKET",
        "TEXT_NAME",
        "TEXT_TICK",
        "VAR_NAME",
    ]


def test_a_read_through_a_parameter_or_a_reader_is_indirect(monkeypatch):
    p = reader(monkeypatch)
    direct, indirect = p.split()
    assert indirect == [
        "ARG_READER_NAME",
        "CALL_NAME",
        "PARAM_NAME",
        "READER_VAR_NAME",
        "TAIL_NAME",
        "VAR_NAME",
    ]
    assert sorted(direct + indirect) == p.names()


def test_a_string_variable_must_have_one_write(monkeypatch):
    # The JS lane finds a read keyed by a variable after the env registry, so it is indirect.
    # A literal read of the same name elsewhere keeps it direct.
    p = reader(monkeypatch)
    assert p.strings == {-0x200: "VAR_NAME", -0x220: "MIXED_NAME", -0x230: "READER_VAR_NAME"}
    direct, _ = p.split()
    assert "MIXED_NAME" in direct


def test_a_direct_read_outranks_an_indirect_one(monkeypatch):
    p = reader(monkeypatch)
    text = p.text_names()
    monkeypatch.setattr(p, "text_names", lambda: text | {"PARAM_NAME", "ARG_READER_NAME"})
    direct, indirect = p.split()
    assert {"PARAM_NAME", "ARG_READER_NAME"} <= set(direct)
    assert indirect == ["CALL_NAME", "READER_VAR_NAME", "TAIL_NAME", "VAR_NAME"]


def test_a_get_on_the_slot_wins_over_an_argument_receiver():
    events = {
        1: [("p", "rdi", "rsi"), ("env", OTHER, "rdx"), ("env", SLOT, "rdx"), ("env", SLOT, "rcx")],
        2: [("env", OTHER, "rsi"), ("p", "rdx", "rsi"), ("p", "rcx", "rsi")],
    }
    assert ProcessEnv.readers(events, SLOT) == ({1: "rdx"}, {2: ("rdx", "rsi")})


def test_the_slot_must_lead(monkeypatch):
    p = reader(monkeypatch)
    monkeypatch.setattr(penv, "MIN_SLOT_NAMES", 3)
    assert p._pick_slot({SLOT: {"A_B", "C_D", "E_F", "lower"}, OTHER: {"X_Y"}}) == SLOT
    with pytest.raises(ProcessEnvError, match="no lazy slot reads 3 env names"):
        p._pick_slot({SLOT: {"A_B", "C_D", "lower"}})
    with pytest.raises(ProcessEnvError, match="two lazy slots"):
        p._pick_slot({SLOT: {"A_B", "C_D", "E_F"}, OTHER: {"X_Y", "Z_W"}})


def test_no_slow_path_id_throws(monkeypatch):
    def plain(a):
        a.emit(PROLOGUE).slot_value(SLOT).emit(b"\xc3")

    with pytest.raises(ProcessEnvError, match="no lazy slot load has a slow-path id"):
        reader(monkeypatch, build([plain]))


def test_a_stop_inside_a_call_starts_no_reader(monkeypatch):
    # c3 53 c3: a real start at +1. e8 c3 53 61 ff: a call whose offset holds "ret; push rbx".
    base = build([main_reads])
    p = reader(monkeypatch, base + bytes.fromhex("c353c3" "e8c35361ff"))  # fmt: skip
    at = VA + len(base)
    assert at + 1 in p.reader_starts
    assert at + 5 not in p.reader_starts
