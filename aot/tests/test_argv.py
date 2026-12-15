import struct
from types import SimpleNamespace

import pytest

from claustodian_aot.argv import Argv
from claustodian_aot.image import AotFormatError

from .fake_image import FakeCode

VA = 0x10000
BANNER_ID, OTHER_BANNER_ID, FLAG_ID = 0x1201, 0x1202, 0x1203
TEXTS = {
    BANNER_ID: "Usage: claude runner [options]",
    OTHER_BANNER_ID: "Usage: claude runner orchestrator\n",
    FLAG_ID: "--inc-flag",
}
SITE_ARGV, SITE_INCLUDES = 0x7000001, 0x7000002
SITES = {SITE_ARGV: "argv", SITE_INCLUDES: "includes"}
SLOT = 0x2000


class Asm:
    """Machine code with labels: rel32 calls, rip-relative operands and short jumps."""

    def __init__(self):
        self.out, self.labels, self.fixups = bytearray(), {}, []

    def raw(self, hexbytes):
        self.out += bytes.fromhex(hexbytes)

    def label(self, name):
        self.labels[name] = VA + len(self.out)

    def rel32(self, prefix, name):
        """An instruction that ends with a rel32 to a label (call, cmp reg,[rip+X])."""
        self.out += bytes.fromhex(prefix)
        self.fixups.append(("rel32", len(self.out), name))
        self.out += b"\0\0\0\0"

    def jne(self, name):
        self.out += b"\x75\0"
        self.fixups.append(("rel8", len(self.out) - 1, name))

    def imm32(self, prefix, value):
        self.out += bytes.fromhex(prefix) + struct.pack("<I", value)

    def text(self, name, data):
        self.label(name)
        self.out += data

    def finish(self):
        for kind, at, name in self.fixups:
            if kind == "rel32":
                self.out[at : at + 4] = struct.pack("<i", self.labels[name] - (VA + at + 4))
            else:
                self.out[at] = (self.labels[name] - (VA + at + 1)) & 0xFF
        return bytes(self.out)


def chunks(a, text, fail):
    """Compare [r12] with text in 8-byte chunks. The last chunk overlaps the one before."""
    offsets = [*range(0, len(text) - 8, 8), len(text) - 8]
    for n, k in enumerate(offsets):
        a.raw("498b3c24" if k == 0 else f"498b7c24{k:02x}")  # mov rdi, [r12 + k]
        a.rel32("483b3d", f"{text}@{n}")  # cmp rdi, [rip + chunk]
        a.jne(fail)
    return [(f"{text}@{n}", text[k : k + 8].encode()) for n, k in enumerate(offsets)]


def short(a, text, fail):
    """Compare a 7-byte literal as two overlapping dwords: cmp [rdi]; jne; cmp [rdi+3]."""
    a.imm32("813f", struct.unpack("<I", text[:4].encode())[0])
    a.jne(fail)
    a.imm32("817f03", struct.unpack("<I", text[3:7].encode())[0])
    a.jne(fail)


def fixture(pool_add_in_helper=True):
    a, constants = Asm(), []
    # F_main loads the runner banner, calls F_cmp and compares --delta-mode through the helper.
    a.label("F_main")
    a.raw("554889e5")
    a.imm32("bf", BANNER_ID)
    a.rel32("e8", "LOADER")
    a.rel32("e8", "F_cmp")
    a.label("main_delta")
    a.imm32("bf", 0)  # mov edi, pool offset of --delta-mode
    a.rel32("e8", "HELPER")
    a.raw("c3")
    # F_cmp has no banner of its own. Its caller F_main gives it one.
    a.label("F_cmp")
    a.raw("554889e5")
    constants += chunks(a, "--alpha-flag", "F_cmp_fail")
    a.raw("c3")  # the success path leaves the chain
    a.label("F_cmp_fail")
    # A register tail: an 8-byte head, then movzx eax,word [r12+8]; cmp eax,"ns"; jne.
    a.raw("498b3c24")
    a.rel32("483b3d", "dry@0")
    a.jne("F_dry_fail")
    a.raw("410fb7442408")
    a.imm32("3d", struct.unpack("<H", b"ns")[0])
    a.jne("F_dry_fail")
    a.raw("c3")
    a.label("F_dry_fail")
    constants.append(("dry@0", b"--dry-ru"))
    # The last chunk ends in "je SUCCESS", and the fail path falls through.
    a.raw("498b3c24")
    a.rel32("483b3d", "proxy@0")
    a.jne("F_proxy_fail")
    a.raw("498b7c2408")
    a.rel32("483b3d", "proxy@1")
    a.raw("7401")  # je over the ret
    a.label("F_proxy_fail")
    a.raw("c3")
    constants += [("proxy@0", b"--proxy-"), ("proxy@1", b"auth-cmd")]
    # Two literals with a shared head: the host tail fails over to the port tail.
    a.raw("498b3c24")
    a.rel32("483b3d", "health@0")
    a.jne("F_health_fail")
    a.raw("498b7c2405")
    a.rel32("483b3d", "health@host")
    a.jne("F_health_port")
    a.raw("c3")
    a.label("F_health_port")
    a.raw("498b7c2405")
    a.rel32("483b3d", "health@port")
    a.jne("F_health_fail")
    a.label("F_health_fail")
    a.raw("c3")
    constants += [
        ("health@0", b"--health"),
        ("health@host", b"lth-host"),
        ("health@port", b"lth-port"),
    ]
    # An 8-byte literal as one immediate: movabs r10, "--json-x"; call.
    a.raw("49ba" + b"--json-x".hex())
    a.rel32("e8", "HELPER2")
    short(a, "--gamma", "F_cmp_end")
    a.label("F_cmp_end")
    a.raw("c3")
    # F_other has no banner and no caller: --gamma loses its scope.
    a.label("F_other")
    a.raw("554889e5")
    short(a, "--gamma", "F_other_end")
    a.label("F_other_end")
    a.raw("c3")
    # F_init stores the orchestrator banner into a module slot.
    a.label("F_init")
    a.raw("554889e5")
    a.imm32("bf", OTHER_BANNER_ID)
    a.rel32("e8", "LOADER")
    a.imm32("498985", SLOT)  # mov [r13 + SLOT], rax
    a.raw("c3")
    # F_slot reads the slot that holds the orchestrator banner.
    a.label("F_slot")
    a.raw("554889e5")
    a.imm32("498b85", SLOT)  # mov rax, [r13 + SLOT]
    a.label("slot_delta")
    a.imm32("bf", 0)
    a.rel32("e8", "HELPER")
    a.raw("c3")
    # process.argv.includes("--inc-flag"). The site window reads the 0x40 bytes before the load.
    a.raw("90" * 0x40)
    a.label("F_inc")
    a.raw("554889e5")
    # A 0xba byte inside the instruction before the site load. 2.1.347 has one in a call offset.
    a.raw("b8ba000000")  # mov eax, 0xba
    a.imm32("bf", SITE_ARGV)
    a.rel32("e8", "LOADER")
    a.imm32("be", FLAG_ID)
    a.rel32("e8", "LOADER")
    a.imm32("bf", SITE_INCLUDES)
    a.rel32("e8", "LOADER")
    a.raw("c3")
    # The compare helper checks the length, then adds the pool base slot. 0x18a8 is the slot of
    # 2.1.347. Older builds use 0x1ab0.
    a.label("HELPER")
    a.raw("488b4708")  # mov rax, [rdi + 8]
    a.imm32("817804", len("--delta-mode"))  # cmp dword ptr [rax + 4], 12
    pool_add = "4189fa4d0395a8180000"  # mov r10d, edi; add r10, [r13 + 0x18a8]
    a.raw(pool_add if pool_add_in_helper else "90" * 10)
    a.raw("c3")
    a.label("LOADER")
    a.raw("c3")
    a.label("HELPER2")
    a.raw("c3")
    a.raw("90" * 32)
    if not pool_add_in_helper:
        a.raw(pool_add)  # far past the helper's first 16 instructions
    for name, data in constants:
        a.text(name, data)
    a.text("POOL", b"--delta-mode")
    code = a.finish()

    def constant(i):
        if i not in TEXTS:
            raise IndexError(i)
        return SimpleNamespace(text=TEXTS[i])

    image = SimpleNamespace(
        data=code,
        pool=a.labels["POOL"] - VA,
        constant=constant,
        constant_count=max(TEXTS) + 1,
        offset_of=lambda v: v - VA if VA <= v < VA + len(code) else None,
    )
    argv = Argv.__new__(Argv)
    argv.image = image
    argv.code = FakeCode(VA, code)
    argv.h = SimpleNamespace(loadreg={a.labels["LOADER"]: "rax"})
    argv.c, argv.va = code, VA
    argv.sites = SimpleNamespace(name=SITES.get)
    return argv, a.labels


def test_each_compare_form_gives_its_literal():
    argv, labels = fixture()
    # A chunk chain, a register tail, a final je chunk and two siblings with a shared head.
    assert set(argv.chunk_compares()) == {
        "--alpha-flag",
        "--dry-runs",
        "--proxy-auth-cmd",
        "--health-host",
        "--health-port",
    }
    short = argv.short_compares()
    assert set(short) == {"--gamma", "--json-x"}
    assert len(short["--gamma"]) == 2
    assert sorted(argv.helper_compares()["--delta-mode"]) == [
        labels["main_delta"],
        labels["slot_delta"],
    ]


def test_a_pool_base_with_no_compare_helper_throws():
    # A release that changes the helper would otherwise lose every helper literal without a word.
    argv, _ = fixture(pool_add_in_helper=False)
    with pytest.raises(AotFormatError, match="no compare helper"):
        argv.helper_compares()


def test_switch_flags_take_the_banners_of_their_functions_and_callers():
    argv, _ = fixture()
    assert argv.switch_flags() == {
        "--alpha-flag": ["runner"],  # through its caller
        "--delta-mode": ["runner", "runner orchestrator"],  # its own banner and a module slot
        "--gamma": None,  # also compared in a function without a banner
        **{
            flag: ["runner"]
            for flag in [
                "--dry-runs",
                "--health-host",
                "--health-port",
                "--json-x",
                "--proxy-auth-cmd",
            ]
        },
    }


def test_records_label_includes_flags_argv():
    argv, _ = fixture()
    records = [
        r
        for r in argv.records()
        if r["symbol"]
        not in ["--dry-runs", "--health-host", "--health-port", "--json-x", "--proxy-auth-cmd"]
    ]
    assert records == [
        {
            "symbol": "--alpha-flag",
            "type": "cli_flag",
            "category": "cli",
            "evidence": "argv-switch",
            "scopes": ["runner"],
        },
        {
            "symbol": "--delta-mode",
            "type": "cli_flag",
            "category": "cli",
            "evidence": "argv-switch",
            "scopes": ["runner", "runner orchestrator"],
        },
        {"symbol": "--gamma", "type": "cli_flag", "category": "cli", "evidence": "argv-switch"},
        {"symbol": "--inc-flag", "type": "cli_flag", "category": "cli", "evidence": "argv"},
    ]


def test_a_ret_push_inside_a_call_starts_no_banner_function():
    # c3 55 53 c3: a real start at +1. e8 c3 55 61 ff: a call whose offset holds c3 55 at +5.
    code = bytes.fromhex("c35553c3" "e8c35561ff" "c3")  # fmt: skip
    argv = Argv.__new__(Argv)
    argv.c, argv.va, argv.code = code, VA, FakeCode(VA, code)
    argv._graph()
    assert argv.anchors == [VA + 1]
