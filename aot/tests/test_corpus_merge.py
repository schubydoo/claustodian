import capstone
import pytest

from claustodian_aot.corpus import (
    Corpus,
    arms,
    index_define_key,
    main,
    merge,
    merge_ghosts,
    values_equal,
)
from claustodian_aot.image import AotFormatError
from claustodian_aot.shapes import Helpers, require_all, table_slot
from claustodian_aot.templates import Key, Template

OBJ_A = ("obj", 0x10)
OBJ_B = ("obj", 0x20)
IMM = ("imm", 7)


def test_values_equal_compares_nested_tuples():
    assert values_equal(("cargs", (1, (OBJ_A,), 5)), ("cargs", (1, (OBJ_A,), 5)))
    assert not values_equal(("cargs", (1, (OBJ_A,), 5)), ("cargs", (1, (OBJ_B,), 5)))
    assert not values_equal(OBJ_A, None)


def test_values_equal_stops_at_the_depth_limit():
    def deep():
        # Built at run time, so the two values are equal but not the same object.
        return ("x", ("x", ("x", int("1"))))

    assert values_equal(deep(), deep())
    assert not values_equal(deep(), deep(), depth=2)


def test_merge_keeps_equal_values_and_prefers_rich_ones():
    assert merge({"rax": OBJ_A}, {"rax": OBJ_A}) == {"rax": OBJ_A}
    assert merge({"rax": IMM}, {"rax": OBJ_A}) == {"rax": OBJ_A}
    assert merge({"rax": OBJ_A}, {}) == {"rax": OBJ_A}
    assert merge({"rcx": IMM}, {"rcx": ("imm", 8)}) == {"rcx": IMM}


def test_merge_makes_a_union_of_two_rich_values():
    merged = merge({"rax": OBJ_A}, {"rax": OBJ_B}, at=0x99)
    assert merged == {"rax": ("cargs", (0, (OBJ_A, OBJ_B), 0x99))}
    assert arms(merged["rax"]) == [OBJ_A, OBJ_B]
    # A union merged again stays flat and drops repeats.
    again = merge(merged, {"rax": OBJ_A}, at=0x99)
    assert arms(again["rax"]) == [OBJ_A, OBJ_B]


def test_merge_keeps_the_first_value_when_a_union_grows_too_large():
    many = {"rax": ("cargs", (0, tuple(("obj", i) for i in range(8)), 1))}
    assert merge(many, {"rax": ("obj", 99)}) == many


def test_a_value_that_is_not_a_union_is_one_arm():
    assert arms(OBJ_A) == [OBJ_A]
    assert arms(("cargs", (0x400, (OBJ_A,), 1))) == [("cargs", (0x400, (OBJ_A,), 1))]


def test_merge_ghosts_keeps_one_sided_and_agreed_values():
    assert merge_ghosts({"rdi": OBJ_A, "rsi": IMM}, {"rdi": OBJ_A, "rsi": OBJ_B, "rdx": IMM}) == {
        "rdi": OBJ_A,
        "rdx": IMM,
    }


# The settings categories object of 2.1.339 (template 22453). The key table is alphabetical,
# and the slot offsets follow source order, so the two orders differ.
CATEGORIES = (
    Key(0x2000030, "Advanced", 0),
    Key(0x10, "Appearance", 0),
    Key(0x2000028, "Connections", 0),
    Key(0x2000020, "Display", 0),
    Key(0x38, "Experimental", 0),
    Key(0x2000024, "Input & controls", 0),
    Key(0x2000034, "Internal", 0),
    Key(0x18, "Model & output", 0),
    Key(0x200002C, "Plugins", 0),
)


def test_index_define_reads_the_entry_at_r10_in_table_order():
    # In 2.1.339 the defines with r10 = 0x20, 0x50 and 0x68 store Advanced, Experimental and
    # Internal (the JS source is the object `var cr`).
    names = [index_define_key(CATEGORIES, r).name for r in (0x20, 0x50, 0x68)]
    assert names == ["Advanced", "Experimental", "Internal"]


def test_index_define_stores_at_the_slot_of_the_table_order_key():
    corpus = Corpus.__new__(Corpus)
    corpus.templates = {
        7: Template(0, 0x40, tuple(sorted(CATEGORIES, key=lambda k: k.offset)), CATEGORIES)
    }
    corpus.objects = {0x1000: (7, {})}
    value = ("str", "advanced value")
    corpus._index_define({"rax": ("obj", 0x1000), "r10": ("imm", 0x20), "rsi": value})
    assert corpus.objects[0x1000][1] == {0x30: value}  # Advanced, slot 0x2000030


def test_index_define_names_no_key_off_the_table():
    table = (Key(16, "a", 0),)
    assert index_define_key(table, 0x21) is None  # not on an entry boundary
    assert index_define_key(table, 0x2C) is None  # past the last entry
    assert index_define_key(table, 0x14) is None  # before the first entry


def test_require_all_names_each_missing_helper():
    with pytest.raises(AotFormatError, match="alloc, alloc_r12, offst"):
        require_all(Helpers())


def test_table_slot_reads_the_dominant_displacement():
    # 2.1.347 moved the closure table from r13+0x2628 to r13+0x2438. The slot comes from the code.
    load = b"\x4d\x8b\x95%s\x4d\x8b\x14\xfa"
    pattern = rb"(?s)\x4d\x8b\x95(....)\x4d\x8b\x14\xfa"
    code = b"\x90".join(
        [load % (0x2438).to_bytes(4, "little")] * 3 + [load % (0x2628).to_bytes(4, "little")]
    )
    assert table_slot(code, pattern, "closure table") == 0x2438
    with pytest.raises(AotFormatError, match="no closure table slot found"):
        table_slot(b"\x90" * 32, pattern, "closure table")


def test_undo_journal_removes_only_the_appends_of_the_pass():
    corpus = Corpus.__new__(Corpus)
    corpus.extra, corpus.captures = {1: ["kept"]}, {}
    corpus._journal = []
    corpus._append(corpus.extra, 1, "first pass")
    corpus._append(corpus.extra, 2, "first pass")
    corpus._capture(9, 0x10, "first pass")
    corpus._undo_journal()
    assert corpus.extra == {1: ["kept"]}
    assert corpus.captures == {}


def _field_corpus():
    corpus = Corpus.__new__(Corpus)
    corpus.module_values = {}
    corpus.dynamic = {}
    corpus.objects = {1: [0, {8: ("imm", 5)}], 2: [0, {8: ("imm", 6)}], 3: [0, {}]}
    return corpus


def test_field_of_a_union_keeps_the_field_of_every_arm():
    union = ("cargs", (0, (("obj", 1), ("obj", 2), ("obj", 3)), 0x99))
    assert _field_corpus()._encode_field((union, 8), 0) == ["C", "0x0", [["i", 5], ["i", 6]], "0x0"]


def test_field_of_one_object_is_that_field():
    assert _field_corpus()._encode_field((("obj", 1), 8), 0) == ["i", 5]


def test_main_keeps_the_old_output_when_the_build_is_not_readable(tmp_path):
    binary, out = tmp_path / "claude", tmp_path / "corpus.json"
    binary.write_bytes(b"not a build" * 100)
    out.write_text("old corpus")
    with pytest.raises(AotFormatError):
        main([str(binary), str(out)])
    assert out.read_text() == "old corpus"


def test_array_builder_copies_stay_after_the_call():
    # 2.1.345: "name" loads into rax, and the builder entry that starts with mov rsi, rax makes
    # ["name"]. The next call enters after that copy and reuses rsi for a second ["name"].
    corpus = Corpus.__new__(Corpus)
    corpus.arrays = {}
    reg = {"rax": ("str", 1), "rsi": ("str", 2)}
    corpus._array_call(reg, ([("rsi", "rax")], ["rsi"]), 0x100)
    corpus._array_call(reg, ([], ["rsi"]), 0x200)
    assert corpus.arrays == {0x100: [("str", 1)], 0x200: [("str", 1)]}
    assert reg["rax"] == ("arr", 0x200)


def _returns_corpus():
    corpus = Corpus.__new__(Corpus)
    corpus.returns, corpus.dynamic, corpus._journal = {}, {}, []
    corpus._targets = set()
    return corpus


def test_a_function_records_the_objects_it_returns():
    corpus = _returns_corpus()
    union = ("cargs", (0, (OBJ_A, OBJ_B), 0x99))
    for v in (OBJ_A, IMM, None, ("ret", (0x500, 0x10)), ("cap", (0x700, 0x10)), OBJ_A, union):
        corpus._returned(0x400, v)
    assert corpus.returns == {0x400: [OBJ_A, union]}


class _Code:
    def __init__(self, va: int, data: bytes) -> None:
        self.va, self.bytes = va, data
        self.md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)

    def disasm(self, start: int, length: int):
        lo = start - self.va
        return self.md.disasm(self.bytes[lo : lo + length], start)


def test_a_scan_credits_a_helper_with_no_rbp_prologue():
    # 2.1.339: the function at 0x400 returns, then the helper at 0x407 starts with push rdi. No
    # anchor starts it, so the scan of 0x400 runs into it. Its ret counts for both functions.
    # 2.1.345: an e8 byte inside another instruction "calls" an address inside the helper. Here
    # the e8 at 0x40f in the imm64 of movabs rcx points at 0x411. The scan never decodes 0x411.
    code = bytes.fromhex(
        "53" "e801000000" "c3" "57" "e8f3000000" "48b9" "e8fdffffff000000" "c3"
    )  # fmt: skip
    corpus = _returns_corpus()
    corpus.code = _Code(0x400, code)
    corpus.h = Helpers()
    corpus.stub_registers = lambda start: (None, {})
    corpus._call = lambda t, at, reg, ghost, moved_from: reg.update(rax=OBJ_A)
    assert corpus._call_targets() == [0x407, 0x411]  # the call to 0x500 leaves the code
    corpus._targets = set(corpus._call_targets())
    corpus._scan_group(0x400, 0x408, None)
    assert corpus.returns == {0x400: [OBJ_A], 0x407: [OBJ_A]}


def test_ret_push_bytes_inside_a_call_start_no_function():
    # 2.1.347: the offset of a call is c3 55 61 ff, which reads as "ret; push rbp". The code after
    # the push does not decode, so both allocations stay in the function at 0x400.
    code = bytes.fromhex(
        "554889e5" "e8f7000000" "e8c35561ff" "e8ed000000" "c3"
    )  # fmt: skip
    corpus = Corpus.__new__(Corpus)
    corpus.code = _Code(0x400, code)
    corpus.h = Helpers()
    corpus.h.alloc = {0x500: "rax"}
    corpus.array_builder = lambda t: None
    assert dict(corpus._groups()) == {0x400: [0x404, 0x40E]}


def test_a_return_also_counts_for_its_entry():
    corpus = _returns_corpus()
    corpus._returned(0x400, OBJ_A)
    corpus._returned(0x400, OBJ_A, 0x400)
    corpus._returned(0x400, OBJ_B, 0x450)
    assert corpus.returns == {0x400: [OBJ_A, OBJ_B], 0x450: [OBJ_B]}


def test_a_call_result_keeps_its_target_only_when_the_target_returns_an_object():
    corpus = _returns_corpus()
    corpus.returns = {0x400: [OBJ_A]}
    assert corpus.encode(("ret", (0x400, 0x10))) == ["R", "0x400", "0x10"]
    assert corpus.encode(("ret", (0x500, 0x10))) is None
    corpus.dynamic = {0x10: []}
    assert corpus.encode(("ret", (0x400, 0x10))) == ["o", "d0x10"]
