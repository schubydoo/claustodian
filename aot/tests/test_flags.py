import collections
from types import SimpleNamespace

import pytest

from claustodian_aot.flags import Flags, spec_flags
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


def test_spec_flags_reads_the_tokens_before_the_argument():
    assert spec_flags("-p, --print") == ["-p", "--print"]
    assert spec_flags("--add-dir <directories...>") == ["--add-dir"]
    assert spec_flags("--model [name]") == ["--model"]


def runtime(lines):
    return bare(lines)._runtime_description(0x100, 0x200)


def test_a_loaded_string_is_a_constant_description():
    # mov edx,id; call LOADER: the loader returns the string in its input register.
    assert not runtime([(0x100, "mov", "edx, 0x1234"), (0x105, "call", hex(LOADER))])
    # A copy of a loaded string is a constant too.
    f = bare(
        [(0x100, "mov", "esi, 0x1234"), (0x105, "call", hex(LOADER)), (0x10A, "mov", "rdx, rsi")]
    )
    f.h = SimpleNamespace(loadreg={LOADER: "rsi"})
    assert not f._runtime_description(0x100, 0x200)


def test_undefined_is_no_description():
    assert not runtime([(0x100, "lea", "edx, [r14 + 0xa]")])


def test_a_copy_of_another_value_is_a_runtime_description():
    # new Si("--effort <level>", `Effort level (${levels})`): the description is a value in rax.
    assert runtime(
        [(0x100, "mov", "esi, 0x18fb"), (0x105, "call", hex(LOADER)), (0x10A, "mov", "rdx, rax")]
    )
    assert runtime([(0x100, "mov", "rdx, qword ptr [rbp - 0x20]")])


def test_an_unknown_description_write_throws():
    with pytest.raises(AotFormatError, match="unknown description write"):
        runtime([(0x100, "xor", "edx, edx")])
    with pytest.raises(AotFormatError, match="no description argument"):
        runtime([(0x100, "lea", "edx, [r14 + 0xa]"), (0x105, "call", hex(OTHER))])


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
