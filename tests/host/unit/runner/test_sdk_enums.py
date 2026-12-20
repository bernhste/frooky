from __future__ import annotations

import copy
import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from frooky.runner.config import load_hook_config, parse_hook_config, validate_hook_config
from frooky.runner.sdk_enums import enum_constants, resolve_enums

REPOSITORY = Path(__file__).parents[4]
IOS_EXAMPLES = sorted((REPOSITORY / "docs" / "examples" / "ios").rglob("*.yaml"))
BIOMETRICS = "LAPolicyDeviceOwnerAuthenticationWithBiometrics"
CACHE_POLICY = "NSURLRequestReloadIgnoringLocalCacheData"


def config_of(collection: dict[str, str], *hooks: Any) -> dict[str, Any]:
    return {"hookCollections": [{**collection, "hooks": list(hooks)}]}


NATIVE = config_of(
    {"module": "Security"},
    "open",
    ["close", {"maxLength": 3}],
    {"symbol": "f", "params": ["int", ["int", "x"], ["long", {"decoder": {"constant": {"enum": "LAPolicy"}}}]], "returns": ["int", {"decoder": {"bitmask": {"enum": "NSDataWritingOptions"}}}]},
    {"offset": 16, "params": [{"type": "long", "name": "p", "settings": {"decoder": {"constant": {"enum": "URLRequest.CachePolicy"}}}}, {"type": "int"}], "returns": "int"},
    {"symbol": "g", "params": [["int", {"decoder": "openFlags"}], ["int", {"decoder": {"constant": {"enum": 1}}}]]},
)
OBJC = config_of(
    {"objcClass": "LAContext"},
    {"method": "-f:", "params": [["LAPolicy", "policy", {"decoder": "constant", "argFilter": {"min": 1}}]], "returns": {"decoder": {"constant": {"enum": "LAPolicy"}}}},
    {"method": "-g:", "returns": {"settings": {"decoder": {"constant": {"enum": "LAPolicy"}}}}},
)
SWIFT = config_of({"swiftStruct": "Foundation.Data"}, {"method": "f", "params": [["Data.WritingOptions?", {"decoder": "bitmask"}], ["Foundation.URLRequest.CachePolicy", {"decoder": "constant"}]], "returns": {"maxLength": 3}})
JAVA = config_of({"javaClass": "a.B"}, {"method": "f", "params": [["int", {"decoder": "constant"}]], "returns": {"decoder": {"bitmask": {"fields": "FLAG_*"}}}})


def test_enum_constants_finds_an_enum_by_its_name_in_c_and_in_swift() -> None:
    assert enum_constants("LAPolicy")[BIOMETRICS] == 1
    assert enum_constants("URLRequest.CachePolicy") == enum_constants("NSURLRequestCachePolicy") == enum_constants("Foundation.URLRequest.CachePolicy")
    assert enum_constants("UIView.AnimationCurve") == enum_constants("UIViewAnimationCurve")
    assert [enum_constants(name) for name in ("LAPolic", "Policy", "Missing.Enum", "NSInteger", "")] == [None] * 5


def test_resolve_enums_replaces_an_enum_by_its_constants_in_every_form() -> None:
    native = resolve_enums(copy.deepcopy(NATIVE))["hookCollections"][0]["hooks"]
    assert native[2]["params"][2][1]["decoder"]["constant"][BIOMETRICS] == 1
    assert native[2]["returns"][1]["decoder"]["bitmask"]["NSDataWritingAtomic"] == 1
    assert native[3]["params"][0]["settings"]["decoder"]["constant"][CACHE_POLICY] == 1
    assert native[4] == NATIVE["hookCollections"][0]["hooks"][4]

    objc = resolve_enums(copy.deepcopy(OBJC))["hookCollections"][0]["hooks"]
    assert objc[0]["params"][0][2]["argFilter"] == {"min": 1}
    for settings in (objc[0]["params"][0][2], objc[0]["returns"], objc[1]["returns"]["settings"]):
        assert settings["decoder"]["constant"][BIOMETRICS] == 1

    swift = resolve_enums(copy.deepcopy(SWIFT))["hookCollections"][0]["hooks"][0]["params"]
    assert swift[0][1]["decoder"]["bitmask"]["NSDataWritingAtomic"] == 1
    assert swift[1][1]["decoder"]["constant"][CACHE_POLICY] == 1


def test_resolve_enums_keeps_java_hooks() -> None:
    assert resolve_enums(copy.deepcopy(JAVA)) == JAVA


@pytest.mark.parametrize("config", [NATIVE, OBJC, SWIFT, JAVA])
def test_the_hook_files_of_these_tests_are_valid(config: dict[str, Any]) -> None:
    validate_hook_config(config)


@pytest.mark.parametrize(
    ("param", "message"),
    [
        ("[NSInteger, policy, { decoder: constant }]", "'NSInteger' is no enum of Apple's, so 'constant' needs the enum, e.g. { constant: { enum: LAPolicy } }"),
        ("[NSInteger, policy, { decoder: { constant: { enum: LAPolicies } } }]", "frooky doesn't know the enum 'LAPolicies'. Write its names and values instead"),
    ],
)
def test_a_hook_file_with_an_unknown_enum_is_rejected(tmp_path: Path, param: str, message: str) -> None:
    path = tmp_path / "hooks.yaml"
    path.write_text(f'hookCollections: [{{ objcClass: LAContext, hooks: [{{ method: "-f:", params: [{param}] }}] }}]')
    with pytest.raises(ValueError) as error:
        load_hook_config(path)
    assert f"Invalid hook file hooks.yaml: hookCollections[0].hooks[0].params[0]: {message}" in str(error.value)


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js")
def test_the_build_of_a_standalone_agent_replaces_enums_like_the_host() -> None:
    configs = [NATIVE, OBJC, SWIFT, JAVA, *(parse_hook_config(path) for path in IOS_EXAMPLES)]
    script = f"""
        import {{ resolveEnums }} from {json.dumps((REPOSITORY / "frooky" / "agent" / "sdkEnums.js").as_uri())};
        let input = "";
        for await (const chunk of process.stdin) input += chunk;
        console.log(JSON.stringify(JSON.parse(input).map(resolveEnums)));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(configs), capture_output=True, text=True, check=True)
    assert json.loads(result.stdout) == [resolve_enums(config) for config in copy.deepcopy(configs)]
