import pytest

from claustodian_aot import text
from claustodian_aot.text import text_absent

DATA = (
    b"\x00LATIN_NAME\x01--latin-flag"
    + "WIDE_NAME--wide-flag".encode("utf-16-le")
    + b"PREFIX_LONGER_NAME/compact\x00"
    + "x".encode("utf-16-le")
    + b"review"
)


def test_a_name_is_present_in_either_encoding_with_no_boundary():
    candidates = [
        ("env_var", "LATIN_NAME"),
        ("env_var", "WIDE_NAME"),
        ("cli_flag", "--latin-flag"),
        ("cli_flag", "--wide-flag"),
        # Inside a longer name: present, because the pool has no separators.
        ("env_var", "LONGER_NAME"),
        ("cli_flag", "--latin"),
        ("command", "/compact"),
        ("command", "/review"),
    ]
    assert text_absent(DATA, candidates) == []


def test_a_name_with_no_bytes_is_absent():
    candidates = [
        ("env_var", "GONE_NAME"),
        ("cli_flag", "--gone-flag"),
        ("command", "/gone"),
        ("env_var", "LATIN_NAME"),
    ]
    assert text_absent(DATA, candidates) == [
        "cli_flag:--gone-flag",
        "command:/gone",
        "env_var:GONE_NAME",
    ]


def test_a_candidate_of_another_shape_is_never_absent():
    candidates = [
        ("env_var", "lower_name"),
        ("cli_flag", "-x"),
        ("command", "gone"),
        ("config_key", "GONE_KEY"),
        # A valid start with more after it is no token.
        ("env_var", "GONE NAME"),
        ("command", "/gone x"),
    ]
    assert text_absent(DATA, candidates) == []


def test_no_valid_candidate_reads_no_bytes(monkeypatch):
    def scan(_data):
        pytest.fail("the bytes were read")

    monkeypatch.setattr(text, "runs", scan)
    assert text_absent(DATA, [("env_var", "lower_name")]) == []
