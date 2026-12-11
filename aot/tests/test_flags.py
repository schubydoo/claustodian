import collections
import struct
from types import SimpleNamespace

import capstone
import pytest

from claustodian_aot.flags import SPEC, Flags, spec_flags
from claustodian_aot.image import AotFormatError

LOADER, CTOR, OTHER, LEAF = 0x10, 0x20, 0x30, 0x40


def bare(lines=(), sites=None):
    """A Flags object whose machine code is the listed (address, mnemonic, operands)."""
    f = Flags.__new__(Flags)
    listing = [SimpleNamespace(address=a, mnemonic=m, op_str=o, size=4) for a, m, o in lines]
    f.code = SimpleNamespace(
        disasm=lambda start, length: [i for i in listing if start <= i.address < start + length]
    )
    f.loaders = {LOADER}
    f.h = SimpleNamespace(loadreg={LOADER: "rdx"})
    f.strload, f.load_addrs = [], []
    f._leaf = {LEAF: True, OTHER: False}
    f._consts = {}
    f._sites_in = lambda a, b: [(x, n) for x, n in (sites or {}).items() if a <= x < b]
    f.c, f.va = b"", 0
    return f


def test_spec_flags_reads_every_long_flag_of_the_spec():
    assert spec_flags("-p, --print") == ["--print"]
    assert spec_flags("--add-dir <directories...>") == ["--add-dir"]
    assert spec_flags("--allowedTools, [--allowed-tools] <tools...>") == [
        "--allowedTools",
        "--allowed-tools",
    ]


def test_the_spec_grammar_is_the_js_one():
    for spec in ("-d --debug [filter]", "--allowedTools, [--allowed-tools] <tools...>", "-p"):
        assert SPEC.match(spec)
    for spec in ("--x=1", "-1", "--print the text", "Read --help"):
        assert not SPEC.match(spec)


def runtime(lines):
    return bare(lines)._description_argument(0x100, 0x200)


def test_a_loaded_string_is_a_constant_description():
    # mov edx,id; call LOADER: the loader returns the string in its input register.
    assert runtime([(0x100, "mov", "edx, 0x1234"), (0x105, "call", hex(LOADER))]) == "constant"
    # A copy of a loaded string is a constant too.
    f = bare(
        [(0x100, "mov", "esi, 0x1234"), (0x105, "call", hex(LOADER)), (0x10A, "mov", "rdx, rsi")]
    )
    f.h = SimpleNamespace(loadreg={LOADER: "rsi"})
    assert f._description_argument(0x100, 0x200) == "constant"


def test_undefined_is_no_description():
    assert runtime([(0x100, "lea", "edx, [r14 + 0xa]")]) == "undefined"


def test_a_copy_of_another_value_is_a_runtime_description():
    # new Si("--effort <level>", `Effort level (${levels})`): the description is a value in rax.
    lines = [
        (0x100, "mov", "esi, 0x18fb"),
        (0x105, "call", hex(LOADER)),
        (0x10A, "mov", "rdx, rax"),
    ]
    assert runtime(lines) == "runtime"
    assert runtime([(0x100, "mov", "rdx, qword ptr [rbp - 0x20]")]) == "runtime"


def test_an_unknown_description_write_throws():
    with pytest.raises(AotFormatError, match="unknown description write"):
        runtime([(0x100, "xor", "edx, edx")])
    with pytest.raises(AotFormatError, match="no description argument"):
        runtime([(0x100, "lea", "edx, [r14 + 0xa]"), (0x105, "call", hex(OTHER))])
    with pytest.raises(AotFormatError, match="no description argument"):
        runtime([(0x100, "mov", "esi, 0x18fb")])


def hide(lines, sites=None):
    """The hide result for a spec load at 0x100 whose constructor call is at 0x110."""
    f = bare(lines, sites)
    f._real_calls = lambda a, b: [(0x110, CTOR)]
    used, stores = set(), collections.Counter()
    return f._hide(0x100, CTOR, used, stores), used, stores


def test_an_inlined_hide_help_stores_true_into_the_new_option():
    result, used, stores = hide(
        [(0x115, "mov", "rbx, rax"), (0x118, "mov", "qword ptr [rbx + 0x58], 7")]
    )
    assert result == 0x58 and used == {0x110} and stores[0x58] == 1


def test_a_chained_method_returns_the_option_it_was_called_on():
    lines = [
        (0x115, "mov", "rdi, rax"),
        (0x118, "call", hex(OTHER)),  # .argParser(...) returns this
        (0x11D, "mov", "qword ptr [rax + 0x58], 7"),
    ]
    assert hide(lines)[0] == 0x58


def test_a_store_into_another_value_is_not_a_hide():
    lines = [(0x115, "call", hex(OTHER)), (0x11A, "mov", "qword ptr [rax + 0x58], 7")]
    assert hide(lines)[0] is False


def test_a_hide_help_site_before_a_call_hides_the_option():
    result, _, _ = hide([(0x118, "call", hex(OTHER))], sites={0x113: "hideHelp"})
    assert result == "call"


def test_records_keep_grammar_flags_and_agreeing_descriptions():
    f = Flags.__new__(Flags)
    f.scan = lambda: (
        {"--print": [1], "-p": [1], "--all": [2, 3], "--plan": [4], "--Bad": [5]},
        {"--print": {"Print"}, "--all": {"one", "two"}, "--plan": set()},
        {"--plan"},
    )
    assert f.records() == [
        {"symbol": "--all", "type": "cli_flag", "category": "cli", "evidence": "registration"},
        {
            "symbol": "--plan",
            "type": "cli_flag",
            "category": "cli",
            "evidence": "registration",
            "hidden": True,
        },
        {
            "symbol": "--print",
            "type": "cli_flag",
            "category": "cli",
            "evidence": "registration",
            "description": "Print",
        },
    ]


def test_records_throw_when_no_flag_is_registered():
    f = Flags.__new__(Flags)
    f.scan = lambda: ({"-p": [1]}, {}, set())
    with pytest.raises(AotFormatError, match="no registered flag"):
        f.records()


# --- a byte-level fixture: real machine code, scanned by scan() ---

VA = 0x1000
SITES = {0x7000001: "option", 0x7000002: "addOption"}
TEXTS = [
    "",
    "--alpha <x>", "Alpha text",
    "--beta", "Beta text",
    "--gamma", "Gamma text",
    "--delta", "Delta text",
    "--json", "Json text",
    "--allowedTools, [--allowed-tools] <tools...>", "Allowed tools",
]  # fmt: skip
ID = {t: i for i, t in enumerate(TEXTS)}
MOV32 = {"edi": b"\xbf", "esi": b"\xbe", "edx": b"\xba", "r10d": b"\x41\xba"}


class Asm:
    """Machine code with calls to labels."""

    def __init__(self):
        self.out, self.labels, self.fixups = bytearray(), {}, []

    def mov(self, reg, value):
        self.out += MOV32[reg] + struct.pack("<I", value)

    def call(self, label):
        self.fixups.append((len(self.out), label))
        self.out += b"\xe8\0\0\0\0"

    def raw(self, hexbytes):
        self.out += bytes.fromhex(hexbytes)

    def label(self, name):
        self.labels[name] = VA + len(self.out)

    def load(self, reg, text):
        self.mov(reg, ID[text])
        self.call({"edi": "LDI", "esi": "LSI", "edx": "LDX"}[reg])

    def finish(self):
        for at, name in self.fixups:
            rel = self.labels[name] - (VA + at + 5)
            self.out[at + 1 : at + 5] = struct.pack("<i", rel)
        return bytes(self.out)


STORE_TRUE_58 = "48c7405807000000"  # mov qword ptr [rax + 0x58], 7


def fixture():
    a = Asm()
    # .addOption(new Option("--beta", "Beta text").hideHelp())
    a.load("esi", "--beta")
    a.load("edx", "Beta text")
    a.call("CTOR")
    a.raw(STORE_TRUE_58)
    a.mov("r10d", 0x7000002)
    a.call("M")
    # .addOption(new Option("--delta", `...${x}`)): rdx is a value built at run time.
    a.load("esi", "--delta")
    a.raw("4889c2")  # mov rdx, rax
    a.call("CTOR")
    a.mov("r10d", 0x7000002)
    a.call("M")
    # .option("--delta", "Delta text") elsewhere.
    a.load("edi", "--delta")
    a.load("esi", "Delta text")
    a.mov("r10d", 0x7000001)
    a.call("M")
    # .option("--gamma", x): the description is no constant.
    a.load("edi", "--gamma")
    a.raw("4889c6")  # mov rsi, rax
    a.mov("r10d", 0x7000001)
    a.call("M")
    a.load("edi", "--gamma")
    a.load("esi", "Gamma text")
    a.mov("r10d", 0x7000001)
    a.call("M")
    # .option(...pair): the cell in module slot 0x100 holds ["--epsilon <e>", "Epsilon text"].
    a.mov("edi", 0x7000001)
    a.call("OTHER")
    a.raw("498bb500010000")
    a.call("M")
    # new Option("--json", "Json text").hideHelp() with the spec reloaded from a stack slot.
    a.load("edi", "--json")
    a.raw("48897de0")
    a.raw("90")
    a.call("OTHER")
    a.load("edx", "Json text")
    a.raw("488b75e0")
    a.call("CTOR")
    a.raw(STORE_TRUE_58)
    a.mov("r10d", 0x7000002)
    a.call("M")
    # .option("--allowedTools, [--allowed-tools] <tools...>", "Allowed tools")
    spec = "--allowedTools, [--allowed-tools] <tools...>"
    a.load("edi", spec)
    a.load("esi", "Allowed tools")
    a.mov("r10d", 0x7000001)
    a.call("M")
    # .option("--alpha <x>", "Alpha text")
    a.load("edi", "--alpha <x>")
    a.load("esi", "Alpha text")
    a.mov("r10d", 0x7000001)
    a.call("M")
    a.raw("90" * 0x200)
    for name in ("LDI", "LSI", "LDX", "CTOR", "M", "OTHER"):
        a.label(name)
        a.raw("c3")
    code = a.finish()
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    f = Flags.__new__(Flags)

    def constant(i):
        if not 0 <= i < len(TEXTS):
            raise IndexError(i)
        return SimpleNamespace(text=TEXTS[i])

    f.image = SimpleNamespace(constant=constant, constant_count=len(TEXTS), record=lambda r: None)
    f.code = SimpleNamespace(
        bytes=code, va=VA, disasm=lambda s, n: md.disasm(code[s - VA : s - VA + n], s)
    )
    labels = a.labels
    f.h = SimpleNamespace(
        loadreg={labels["LDI"]: "rdi", labels["LSI"]: "rsi", labels["LDX"]: "rdx"}
    )
    f.c, f.va = code, VA
    f.sites = SimpleNamespace(name=SITES.get)
    f._consts, f._leaf = {}, {}
    f.loaders = set(f.h.loadreg)
    f._scan_calls()
    f._pairs = lambda: {0x100: [("--epsilon <e>", "Epsilon text")]}
    return f, labels


def test_scan_reads_registrations_from_machine_code():
    f, labels = fixture()
    assert f._constructor() == labels["CTOR"]
    records = {r["symbol"]: r for r in f.records()}
    assert sorted(records) == [
        "--allowed-tools", "--alpha", "--beta", "--delta", "--epsilon", "--gamma", "--json",
    ]  # fmt: skip
    described = {s: r["description"] for s, r in records.items() if "description" in r}
    # --delta and --gamma each have a registration whose description is no constant, and
    # --json reads its spec back from the stack after a call: no description for them.
    assert described == {
        "--allowed-tools": "Allowed tools",
        "--alpha": "Alpha text",
        "--beta": "Beta text",
        "--epsilon": "Epsilon text",
    }
    assert {s for s, r in records.items() if r.get("hidden")} == {"--beta", "--json"}
    regs, _, _ = f.scan()
    # The addOption site after the constructor names the first registration.
    assert [how for _, how in regs["--json"]] == ["call:addOption", "new Option (spilled spec)"]
    assert [how for _, how in regs["--epsilon"]] == ["spread:option"]
