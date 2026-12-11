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
