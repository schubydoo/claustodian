from types import SimpleNamespace

import pytest

from claustodian_aot.image import AotFormatError
from claustodian_aot.settings import Settings, _object_refs, type_getters

from .fake_image import Shape, Spec

# Name records of the fake image.
TYPE, CHILDREN, FITS, KEYTYPE = 0, 1, 2, 3
RECORDS = [("type", False), ("children", False), ("fits", False), ("keyType", False)]
METHOD, GETTER = 0x20 << 24, 0x21 << 24


def test_type_getters_reads_the_type_getter_of_each_class_shape(make_image):
    base = 1000
    record_class = Shape(
        kind=1,
        keys=[(KEYTYPE, 0, 0x48)],
        methods=[
            (GETTER | TYPE, base + 5296),
            (GETTER | CHILDREN, base + 5297),
            (METHOD | FITS, base + 5298),
        ],
    )
    # A method named type is not the getter, and a plain shape has no methods.
    other_class = Shape(kind=1, methods=[(METHOD | TYPE, base + 7)])
    plain = Shape(kind=0, keys=[(TYPE, 0, 0x18)])
    spec = Spec(
        shorts=["a"],
        records=RECORDS,
        shapes=[plain, record_class, other_class],
        templates=[0],
        function_base=base,
    )
    assert type_getters(make_image(spec)) == {1: 5296}


def bare():
    """A Settings object without an image, for the parts that read no machine code."""
    return Settings.__new__(Settings)


def test_object_refs_finds_template_objects_and_skips_dynamic_ones():
    value = ["C", "0x10", [["o", "0x20"], ["o", "d0x30"], [["o", "0x40"]]], "0x50"]
    assert _object_refs(value) == ["0x20", "0x40"]


def test_a_segment_gives_one_string_with_a_describe_site_or_without_a_site():
    describe = bare()._segment_description
    assert describe([("site", "describe", 1), ("str", "Text", 2)]) == "Text"
    assert describe([("str", "Inlined", 2)]) == "Inlined"
    assert describe([("site", "default", 1), ("str", "x", 2)]) is None
    assert describe([("str", "a", 1), ("str", "b", 2)]) is None
    assert describe([("site", "describe", 1), ("dyn", None, 2)]) is None


def test_the_top_level_description_is_in_the_last_segment():
    ev = [("site", "describe", 1), ("str", "inner", 2), ("call", 0x99, 3), ("str", "outer", 4)]
    assert bare()._segments(ev)[-1] == [("str", "outer", 4)]


def test_a_value_description_does_not_reach_back_past_the_previous_value():
    # The value made at 3 has a describe. The value made at 6 has none, and no call event lies
    # between them, so only the bound keeps it from taking the first text.
    ev = [("site", "describe", 1), ("str", "first", 2)]
    at = bare()._description_at
    assert at(ev, 3) == "first"
    assert at(ev, 6) == "first"
    assert at(ev, 6, lo=3) is None


def test_records_are_config_keys_sorted_with_an_internal_category():
    s = bare()
    s.keys = lambda: {
        "zeta": "Plain text",
        "alpha.inner": None,
        "beta": "@internal For the host only",
    }
    assert s.records() == [
        {
            "symbol": "alpha.inner",
            "type": "config_key",
            "category": "settings",
            "evidence": "settings-schema",
        },
        {
            "symbol": "beta",
            "type": "config_key",
            "category": "settings-internal",
            "evidence": "settings-schema",
            "description": "@internal For the host only",
        },
        {
            "symbol": "zeta",
            "type": "config_key",
            "category": "settings",
            "evidence": "settings-schema",
            "description": "Plain text",
        },
    ]


# Chain-rule tests: listed instructions stand in for the machine code.
ALLOC, CONSTRUCT, INIT, OPTIONAL, ARRAY, RECORD, OTHER = 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70


def chain(lines):
    """A Settings object whose machine code is the listed (address, mnemonic, operands)."""
    s = bare()
    listing = [SimpleNamespace(address=a, mnemonic=m, op_str=o) for a, m, o in lines]
    s.functions = [0x1000, 0x3000]
    s._bases = {}
    s._disasm = lambda start, length: [i for i in listing if start <= i.address < start + length]
    s._site = lambda v: None
    s._is_creator = lambda t: False
    s._type_name = lambda t: {OPTIONAL: "optional", ARRAY: "array"}.get(t)
    s._constructs = lambda t: {"record"} if t == RECORD else set()
    return s


# The shape object is filled through rbx, then built into z.object(X) by "mov [rax+0x48],X".
SHAPE = [
    (0x1000, "call", hex(ALLOC)),
    (0x1005, "mov", "qword ptr [rbx + 0x18], rcx"),
    (0x1009, "call", hex(CONSTRUCT)),
    (0x100E, "mov", "qword ptr [rax + 0x48], rbx"),
]


def test_a_shape_at_the_base_of_a_method_chain_is_descended():
    s = chain(
        [*SHAPE, (0x1012, "mov", "rdx, rax"), (0x1015, "call", hex(OPTIONAL)), (0x101A, "ret", "")]
    )
    assert s._base(0x1000) == (True, "optional")
    assert s._chain_ok(0x1000)


def test_a_shape_passed_to_a_container_is_not_descended():
    s = chain([*SHAPE, (0x1012, "mov", "rsi, rax"), (0x1015, "call", hex(ARRAY))])
    assert s._base(0x1000) == (False, "array")
    assert not s._chain_ok(0x1000)


def test_a_record_that_takes_the_chain_value_wraps_the_shape():
    # Te(n(), u({...}).passthrough().optional()): a second construct, an init that takes the
    # object, a method on the result, then the record constructor that takes the chain.
    s = chain(
        [
            *SHAPE,
            (0x1012, "mov", "rbx, rax"),
            (0x1015, "call", hex(CONSTRUCT)),
            (0x101A, "mov", "rdi, rbx"),
            (0x101D, "call", hex(INIT)),
            (0x1022, "mov", "rdx, rax"),
            (0x1025, "call", hex(OPTIONAL)),
            (0x102A, "mov", "rcx, rax"),
            (0x102D, "call", hex(RECORD)),
        ]
    )
    assert s._base(0x1000) == (False, "record")
    assert not s._chain_ok(0x1000)


def test_a_record_built_after_the_chain_ends_does_not_count():
    # The chain value goes into the parent object. A later record for a sibling key takes
    # another value.
    s = chain(
        [
            *SHAPE,
            (0x1012, "mov", "rdx, rax"),
            (0x1015, "call", hex(OPTIONAL)),
            (0x101A, "mov", "qword ptr [r15 + 0x20], rax"),
            (0x101E, "call", hex(OTHER)),
            (0x1023, "mov", "rcx, rax"),
            (0x1026, "call", hex(RECORD)),
            (0x102B, "ret", ""),
        ]
    )
    assert s._base(0x1000) == (True, "optional")


def test_an_object_never_built_into_z_object_is_no_shape():
    s = chain(
        [
            (0x1000, "call", hex(ALLOC)),
            (0x1005, "mov", "qword ptr [rbx + 0x18], rcx"),
            (0x1009, "ret", ""),
        ]
    )
    assert s._base(0x1000) == ("no z.object", None)
    assert not s._chain_ok(0x1000)


def settings_of(objects):
    s = bare()
    s.objects = {
        a: {"t": 1, "k": [[k, v, False] for k, v in o.items()]} for a, o in objects.items()
    }
    s._describe = lambda a: f"text {a:#x}"
    s._nested = lambda f, prefix, out, depth=0: None
    return s


def test_keys_reads_every_thunk_of_the_settings_object():
    s = settings_of(
        {"0x10": {"$schema": ["F", "0x100", 1], "model": ["F", "0x200", 2], "...": ["o", "0x30"]}}
    )
    assert s.keys() == {"$schema": "text 0x100", "model": "text 0x200"}


def test_keys_throws_on_a_thunk_the_corpus_could_not_read():
    s = settings_of({"0x10": {"$schema": ["F", "0x100", 1], "model": ["F", None, 2]}})
    with pytest.raises(AotFormatError, match="key model is no readable thunk"):
        s.keys()


def test_keys_throws_on_a_gated_fragment_without_a_readable_shape():
    s = settings_of(
        {"0x10": {"$schema": ["F", "0x100", 1]}, "0x20": {"buildGate": ["s", "x"], "shape": None}}
    )
    with pytest.raises(AotFormatError, match="gated fragment 0x20"):
        s.keys()
