"""Slash commands from the object corpus: the registry, skills and aliases.

A port of the JS rules in scripts/extract-bundle.ts (extractCommands, extractSkillCommands and their
merge in extractBundleSymbols). The JS rules read object literals in the bundle text. Here the same
objects come from the corpus (see corpus.py), as {"t": template, "k": [[key, value, flag], ...]}.
"""

from __future__ import annotations

import re
from typing import Any

# The JS COMMAND_TYPE values, and the COMMAND_NAME and ALIAS_ENTRY grammar.
COMMAND_TYPES = frozenset({"local", "local-jsx", "prompt"})
NAME = re.compile(r"[a-z][a-z0-9-]+")
# JavaScriptCore encodes true as the immediate 7 (and false as 6).
JS_TRUE = 7


def _string(value: Any) -> str | None:
    return value[1] if isinstance(value, list) and value[:1] == ["s"] else None


def _fields(obj: dict) -> dict[str, Any]:
    """An object's keys and values. The first definition of a key wins."""
    out: dict[str, Any] = {}
    for key, value, _flag in obj["k"]:
        out.setdefault(key, value)
    return out


def _order(addr: str) -> tuple[bool, int]:
    """Template objects in address order, which is source order, then define-built objects."""
    dynamic = addr.startswith("d")
    return (dynamic, int(addr[1:] if dynamic else addr, 16))


class Commands:
    """The command records of one corpus."""

    def __init__(self, corpus: dict) -> None:
        self.objects = corpus["objects"]
        self.arrays = corpus["arrays"]
        self.order = sorted(self.objects, key=_order)

    def _name(self, value: Any) -> str | None:
        """A string name, or the string name of the object that the value is (name: X.name)."""
        name = _string(value)
        if name is None and isinstance(value, list) and value[:1] == ["o"]:
            other = self.objects.get(value[1])
            name = _string(_fields(other).get("name")) if other else None
        return name

    def _aliases(self, fields: dict) -> list[str]:
        """The names in an aliases array: an array literal, or a constant cell."""
        value = fields.get("aliases")
        if not isinstance(value, list):
            return []
        if value[:1] == ["a"]:
            items = [_string(v) for v in self.arrays.get(value[1], [])]
        elif value[:1] == ["c"] and isinstance(value[1], list):
            # A cell that encode could not read (an empty array, for example) is ["c", None].
            items = [v for v in value[1] if isinstance(v, str)]
        else:
            return []
        return [a for a in items if a and NAME.fullmatch(a)]

    def registry(self) -> tuple[dict[str, str | None], set[str]]:
        """extractCommands: command objects by type, then their aliases."""
        out: dict[str, str | None] = {}
        aliases: set[str] = set()
        for addr in self.order:
            fields = _fields(self.objects[addr])
            if _string(fields.get("type")) not in COMMAND_TYPES:
                continue
            name = self._name(fields.get("name"))
            # A name that is not a constant (a parameter, a call result, a runtime spread) is
            # skipped, as the JS rule skips a name that is not a literal.
            if not name or not NAME.fullmatch(name):
                continue
            key, desc = "/" + name, _string(fields.get("description"))
            if key not in out or (out[key] is None and desc):
                out[key] = desc
            aliases.update("/" + a for a in self._aliases(fields))
        return _with_aliases(out, aliases)

    def skills(self) -> tuple[dict[str, str | None], set[str]]:
        """extractSkillCommands: objects with a skill marker, then their aliases."""
        out: dict[str, str | None] = {}
        aliases: set[str] = set()
        for addr in self.order:
            fields = _fields(self.objects[addr])
            invocable = fields.get("userInvocable") == ["i", JS_TRUE]
            marked = "menuDescription" in fields or "whenToUse" in fields or invocable
            # A workflow has phases. The JS window never reaches its marker.
            if not marked or "phases" in fields:
                continue
            name = _string(fields.get("name"))
            if not name or not NAME.fullmatch(name):
                continue
            key = "/" + name
            desc = _string(fields.get("menuDescription")) or _string(fields.get("description"))
            if key not in out or (out[key] is None and desc):
                out[key] = desc
            aliases.update("/" + a for a in self._aliases(fields))
        return _with_aliases(out, aliases)

    def records(self) -> list[dict]:
        """The merge in extractBundleSymbols. Records are sorted by symbol."""
        commands, command_aliases = self.registry()
        records = {
            symbol: _record(
                symbol, "command-alias" if symbol in command_aliases else "command-registry", desc
            )
            for symbol, desc in commands.items()
        }
        skills, skill_aliases = self.skills()
        # Aliases of an object that only names a command: 2.1.337 has
        # `pBo={name:"doctor",aliases:["checkup"]}`, and the doctor skill reads pBo.aliases. The
        # name must be a command or skill of this build, so that other {name, aliases} objects
        # (syntax grammars, for example) stay out.
        named = set(commands) | set(skills)
        for addr in self.order:
            fields = _fields(self.objects[addr])
            name = _string(fields.get("name"))
            if name and "/" + name in named:
                for alias in self._aliases(fields):
                    if "/" + alias not in named and "/" + alias not in skills:
                        skills["/" + alias] = None
                        skill_aliases.add("/" + alias)
        for symbol, desc in skills.items():
            existing = records.get(symbol)
            if existing is None:
                evidence = "command-alias" if symbol in skill_aliases else "skill-registry"
                records[symbol] = _record(symbol, evidence, desc)
                continue
            # A command keeps its registry evidence. A skill may fill a missing description,
            # and a registered skill name outranks an alias.
            if commands[symbol] is None and desc:
                existing["description"] = desc
            if existing["evidence"] == "command-alias" and symbol not in skill_aliases:
                existing["evidence"] = "skill-registry"
        return [records[s] for s in sorted(records)]


def _with_aliases(out: dict[str, str | None], aliases: set[str]):
    """A name that an object registers wins over an alias of the same spelling."""
    added = {a for a in aliases if a not in out}
    for alias in sorted(added):
        out[alias] = None
    return out, added


def _record(symbol: str, evidence: str, description: str | None) -> dict:
    record = {"symbol": symbol, "type": "command", "evidence": evidence}
    if description:
        record["description"] = description
    return record
