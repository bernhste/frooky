from __future__ import annotations

from typing import Any

import pytest
import yaml
from sdk_tables_lib._native_functions import FUNCTIONS_DIR, SPECIFICATIONS, Declarations, decoded_type, functions_of, known_function, render

TYPEDEFS = {
    "mode_t": "__mode_t",
    "__mode_t": "unsigned int",
    "caddr_t": "char *",
    "FILE": "struct __sFILE",
    "Flags": "enum Flags",
    "enum Flags": "unsigned long",
}


@pytest.mark.parametrize(
    ("c_type", "expected"),
    [
        ("const char *", "const char *"),
        ("char *const *", "char **"),
        ("const void * _Nullable", "const void *"),
        ("mode_t", "unsigned int"),
        ("const mode_t", "unsigned int"),
        ("caddr_t", "char *"),
        ("FILE *", "FILE *"),
        ("const struct sockaddr *", "const struct sockaddr *"),
        ("Flags", "unsigned long"),
        ("enum Unnamed", "unsigned int"),
        ("int (*)(int)", "void *"),
        ("CFDictionaryRef", "CFDictionaryRef"),
        ("CF_RETURNS_RETAINED CFTypeRef *", "CFTypeRef *"),
        ("CF_RETURNS_RETAINED CFErrorRef * _Nullable", "CFErrorRef *"),
    ],
)
def test_decoded_type_resolves_to_a_type_frooky_decodes(c_type: str, expected: str) -> None:
    assert decoded_type(c_type, TYPEDEFS) == expected


def test_decoded_type_rejects_an_unknown_type() -> None:
    with pytest.raises(ValueError, match="unknown type"):
        decoded_type("missing_t", TYPEDEFS)


def declare(name: str, function_type: str, *param_types: str) -> Declarations:
    params = [{"kind": "ParmVarDecl", "type": {"qualType": param_type}} for param_type in param_types]
    return Declarations(functions={name: {"type": {"qualType": function_type}, "inner": params}}, typedefs=TYPEDEFS)


READ = declare("read", "ssize_t (int, void *, size_t)", "int", "void *", "size_t")


def test_known_function_joins_the_types_of_the_header_with_the_names_and_settings() -> None:
    annotation: dict[str, Any] = {"params": [["fd", {"decoder": "fd"}], ["buf", {"direction": "out", "slice": {"length": "$ret"}}], "count"], "returns": {"errno": True}}
    function = known_function("read", annotation, READ, {})
    assert render(function) == ('{ params: [["int", "fd", { decoder: "fd" }], ["void *", "buf", { direction: "out", slice: { length: "$ret" } }], ["size_t", "count"]], returns: ["ssize_t", { errno: true }] }')


def test_known_function_refers_to_the_constants_of_a_decoder() -> None:
    annotation: dict[str, Any] = {"params": ["fd", ["buf", {"address": True}], ["count", {"decoder": {"bitmask": "accessMode"}}]], "returns": {}}
    function = known_function("read", annotation, READ, {"accessMode": ["F_OK"]})
    assert render(function) == '{ params: [["int", "fd"], ["void *", "buf"], ["size_t", "count", { decoder: { bitmask: ACCESS_MODE } }]], returns: "ssize_t" }'


def test_known_function_omits_returns_of_void() -> None:
    assert known_function("free", {"params": ["ptr"], "returns": {}}, declare("free", "void (void *)", "void *"), {}) == {"params": [["void *", "ptr"]]}


@pytest.mark.parametrize(
    ("params", "message"),
    [
        (["fd", "buf"], "has 3 parameters, but 2"),
        (["fd", ["buf", {"slice": {"length": "size"}}], "count"], "names no parameter"),
        (["fd", ["buf", {"size": 3}], "count"], "unknown settings"),
        ([["fd", {"decoder": {"constant": "missing"}}], "buf", "count"], "unknown constants"),
    ],
)
def test_known_function_rejects_an_annotation_that_does_not_fit(params: list[Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        known_function("read", {"params": params, "returns": {}}, READ, {})


def test_known_function_rejects_a_text_that_may_not_end() -> None:
    with pytest.raises(ValueError, match="needs a 'slice'"):
        known_function("fill", {"params": ["buf"], "returns": {}}, declare("fill", "void (char *)", "char *"), {})


def test_known_function_rejects_a_function_no_header_declares() -> None:
    with pytest.raises(ValueError, match="no header"):
        known_function("missing", {"params": [], "returns": {}}, READ, {})


def test_known_function_takes_a_declared_type_for_the_one_of_the_header() -> None:
    annotation = {"params": ["fd", "buf", ["count", {"type": "int"}]], "returns": {}}
    assert known_function("read", annotation, READ, {})["params"][2] == ["int", "count"]


def test_functions_of_adds_the_functions_and_aliases_of_the_platform_only() -> None:
    library = {"functions": {"open": 1}, "android": {"functions": {"prctl": 2}, "aliases": {"open64": "open"}}, "ios": {"functions": {"sysctl": 3}}}
    assert functions_of(library, "android") == {"open": 1, "prctl": 2, "open64": 1}
    assert functions_of(library, "ios") == {"open": 1, "sysctl": 3}


def test_functions_known_in_every_module_have_a_prefix_of_their_library() -> None:
    libraries = [library for file in SPECIFICATIONS for library in yaml.safe_load((FUNCTIONS_DIR / file).read_text())["libraries"].values()]
    names = [name for library in libraries if "modules" not in library for name in functions_of(library, "android")]
    assert names
    assert [name for name in names if not name.startswith(("SSL_", "EVP_", "sqlite3_"))] == []
