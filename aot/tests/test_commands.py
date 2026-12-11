from claustodian_aot.commands import Commands

TRUE, FALSE = ["i", 7], ["i", 6]


def s(text):
    return ["s", text]


def corpus(objects, arrays=None):
    """objects: address -> {key: value}, in the corpus form."""
    return {
        "objects": {
            a: {"t": 1, "k": [[k, v, False] for k, v in o.items()]} for a, o in objects.items()
        },
        "arrays": arrays or {},
    }


def records(objects, arrays=None):
    return {r["symbol"]: r for r in Commands(corpus(objects, arrays)).records()}


def test_registry_command_takes_the_first_description_in_source_order():
    got = records(
        {
            "0x20": {"type": s("local"), "name": s("goal"), "description": s("later")},
            "0x10": {"type": s("prompt"), "name": s("goal")},
            "0x30": {"type": s("local-jsx"), "name": s("goal"), "description": s("last")},
        }
    )
    assert got["/goal"] == {
        "symbol": "/goal",
        "type": "command",
        "evidence": "command-registry",
        "description": "later",
    }


def test_registry_reads_a_name_that_is_another_objects_name():
    got = records(
        {"0x10": {"name": s("doctor")}, "0x20": {"type": s("local"), "name": ["o", "0x10"]}}
    )
    assert "/doctor" in got


def test_registry_skips_an_object_whose_type_or_name_is_not_a_command():
    got = records(
        {
            "0x10": {"type": s("local"), "name": ["C", "0xabc", [], "0x10"]},
            "0x20": {"type": s("remote"), "name": s("other")},
            "0x30": {"type": s("local"), "name": s("Not-A-Name")},
        }
    )
    assert got == {}


def test_aliases_come_from_a_command_object_and_a_registered_name_wins():
    got = records(
        {
            "0x10": {"type": s("local"), "name": s("config"), "aliases": ["a", "0x90"]},
            "0x20": {"type": s("local"), "name": s("settings")},
        },
        {"0x90": [s("settings"), s("prefs"), s("Bad Name"), None]},
    )
    assert got["/prefs"]["evidence"] == "command-alias"
    assert got["/settings"]["evidence"] == "command-registry"
    assert "/Bad Name" not in got


def test_aliases_can_be_a_constant_cell():
    got = records({"0x10": {"type": s("local"), "name": s("setup"), "aliases": ["c", ["init", 3]]}})
    assert got["/init"]["evidence"] == "command-alias"


def test_an_unreadable_alias_cell_gives_no_alias():
    got = records({"0x10": {"type": s("local"), "name": s("setup"), "aliases": ["c", None]}})
    assert list(got) == ["/setup"]


def test_skill_markers():
    got = records(
        {
            "0x10": {"name": s("menu"), "menuDescription": s("menu text"), "description": s("x")},
            "0x20": {"name": s("when"), "whenToUse": s("use it"), "description": s("when text")},
            "0x30": {"name": s("invocable"), "userInvocable": TRUE},
            "0x40": {"name": s("hidden"), "userInvocable": FALSE},
            "0x50": {"name": s("flow"), "whenToUse": s("use it"), "phases": ["a", "0x99"]},
        }
    )
    assert {k: (v["evidence"], v.get("description")) for k, v in got.items()} == {
        "/menu": ("skill-registry", "menu text"),
        "/when": ("skill-registry", "when text"),
        "/invocable": ("skill-registry", None),
    }


def test_a_skill_fills_a_command_description_and_outranks_an_alias():
    got = records(
        {
            "0x10": {"type": s("local"), "name": s("review")},
            "0x20": {"type": s("local"), "name": s("main"), "aliases": ["c", ["quit"]]},
            "0x30": {"name": s("review"), "whenToUse": s("w"), "description": s("from skill")},
            "0x40": {"name": s("quit"), "whenToUse": s("w")},
        }
    )
    assert got["/review"]["evidence"] == "command-registry"
    assert got["/review"]["description"] == "from skill"
    assert got["/quit"]["evidence"] == "skill-registry"


def test_aliases_of_an_object_that_names_a_registered_skill():
    # 2.1.337: pBo={name:"doctor",aliases:["checkup"]}, and the doctor skill reads pBo.aliases.
    got = records(
        {
            "0x10": {"name": s("doctor"), "aliases": ["c", ["checkup"]]},
            "0x20": {"name": s("doctor"), "whenToUse": s("w")},
            "0x30": {"name": s("crmsh"), "aliases": ["c", ["crm"]]},
        }
    )
    assert got["/checkup"]["evidence"] == "command-alias"
    assert "/crm" not in got
