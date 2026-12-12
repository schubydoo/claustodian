"""The raw-text check of a native build, ported from textAbsent in scripts/extract-bundle.ts.

A name that an earlier release had and this release's readers do not find is a removal only
when the raw text does not hold it either. The JS check looks for a whole token. The native
build keeps its strings in a pool with no separators between them, so a token boundary would
cut real names and fake removals. This check searches the bytes with no boundary instead, in
Latin-1 and in UTF-16, because the build stores some strings as UTF-16. A name inside a longer
name counts as present, which can only miss a removal.
"""

from __future__ import annotations

import re

# The token shapes of the JS check. A candidate whose bare form does not have its type's shape
# is never reported.
TOKEN_SHAPE = {
    "env_var": re.compile(r"[A-Z][A-Z0-9_]+"),
    "cli_flag": re.compile(r"--[a-z0-9][a-z0-9-]*"),
    "command": re.compile(r"/([a-z][a-z0-9-]*)"),
}
# Every character of a candidate's text is in this class, so each occurrence of the text lies
# inside one maximal run of the class.
LATIN1_RUN = re.compile(rb"[A-Za-z0-9_-]+")
UTF16_RUN = re.compile(rb"(?:[A-Za-z0-9_-]\x00)+")


def runs(data: bytes) -> str:
    """Every distinct maximal run of name characters in data, in Latin-1 and in UTF-16, one per
    line."""
    found = {m.group() for m in LATIN1_RUN.finditer(data)}
    found |= {m.group()[::2] for m in UTF16_RUN.finditer(data)}
    return "\n".join(sorted(r.decode("latin-1") for r in found))


def text_absent(data: bytes, candidates: list[tuple[str, str]]) -> list[str]:
    """The type:symbol keys of the (type, symbol) candidates whose text the build does not
    hold. A command symbol carries its slash, and its text is the bare name."""
    texts: dict[tuple[str, str], str] = {}
    for kind, symbol in candidates:
        shape = TOKEN_SHAPE.get(kind)
        m = shape.fullmatch(symbol) if shape else None
        if m:
            texts[(kind, symbol)] = m.group(1) if kind == "command" else symbol
    if not texts:
        return []
    pool = runs(data)
    return sorted(f"{k}:{s}" for (k, s), t in texts.items() if t not in pool)
