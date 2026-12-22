from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from sdk_tables_lib import _c_enums
from sdk_tables_lib._c_enums import enum_constants, enumerators, option_sets
from sdk_tables_lib._native_functions import Toolchain

MACROS = """
#define NS_ENUM(type, name) enum name : type name; enum name : type
#define NS_OPTIONS(type, name) enum name : type name; enum name : type
#define API_AVAILABLE(...)
#define NS_SWIFT_NAME(name)
typedef long NSInteger;
typedef unsigned long NSUInteger;
"""

POLICY = """
#import <Auth/Defines.h>
typedef NS_ENUM(NSInteger, LAPolicy)
{
    // A comment, with a comma
    LAPolicyBiometrics API_AVAILABLE(ios(8.0), macos(10.12.2)) = kBiometrics,
    LAPolicyOwner NS_SWIFT_NAME(owner) /* , */ = LAPolicyBiometrics + 1,
#if TARGET_OS_OSX
    LAPolicyWatch = 3,
#endif
    LAPolicyLast
} API_AVAILABLE(ios(8.0));
typedef NS_ENUM(NSInteger, Forward);
typedef NS_OPTIONS(NSUInteger, AuthOptions) {
    AuthOptionNone = 0,
    AuthOptionFast = 1 << 0, AuthOptionAll = ~0UL
};
"""


def find_clang() -> str | None:
    ndk = sorted(Path("/opt/android-sdk/ndk").glob("*/toolchains/llvm/prebuilt/*/bin/clang"))
    return shutil.which("clang") or (str(ndk[-1]) if ndk else None)


def test_enumerators_reads_the_names_of_the_constants_of_each_enum() -> None:
    assert enumerators(POLICY) == {
        "LAPolicy": ["LAPolicyBiometrics", "LAPolicyOwner", "LAPolicyWatch", "LAPolicyLast"],
        "AuthOptions": ["AuthOptionNone", "AuthOptionFast", "AuthOptionAll"],
    }


def test_enum_changes_lists_what_an_existing_hook_file_would_notice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(_c_enums.__file__).parent))
    from generate_ios_sdk_tables import enum_changes, render_enums

    old = {"Access": {"TouchID": 2, "Passcode": 16}, "Mode": {"A": 0, "B": 1}, "Old": {"OldA": 0}, "Same": {"S": 1}}
    new = {"Access": {"Biometry": 2, "TouchID": 2}, "Mode": {"A": 0, "B": 5, "C": 6}, "Same": {"S": 1, "T": 2}, "New": {"N": 0}}

    assert enum_changes(old, new) == [
        "Access: 16 is shown as a number instead of Passcode",
        "Access: 2 is shown as Biometry instead of TouchID",
        "Mode: B is 5 instead of 1",
        "Old is gone",
    ]
    assert enum_changes(new, new) == []
    table = json.loads(render_enums({"B": {"Z": {"ZA": -1}}, "C": {"A": {"AB": 3}}}, {"Z", "WithoutValues"}, "test"))
    assert table["enums"] == {"A": {"AB": 3}, "Z": {"ZA": -1}}
    assert table["options"] == ["Z"]


def test_enum_constants_compiles_a_framework_once_if_only_constants_of_other_platforms_are_missing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    folder = tmp_path / "System/Library/Frameworks/Auth.framework/Headers"
    folder.mkdir(parents=True)
    (folder / "Auth.h").write_text("")
    for i in range(20):
        (folder / f"Part{i}.h").write_text(f"typedef NS_ENUM(NSInteger, Part{i}) {{ Part{i}One, Part{i}MacOnly }};")
    calls = []

    def compile_constants(_toolchain: object, includes: list[str], names: list[str], _args: list[str]) -> dict[str, int]:
        calls.append(includes)
        return {name: 0 for name in names if not name.endswith("MacOnly")}

    monkeypatch.setattr(_c_enums, "compile_constants", compile_constants)
    found, without_values = enum_constants(tmp_path, sorted(folder.glob("*.h")), Toolchain("", [], ""))

    assert len(found["Auth"]) == 20
    assert without_values == {}
    assert len(calls) == 1


def test_option_sets_are_the_enums_whose_constants_can_be_combined() -> None:
    assert option_sets([POLICY, "// NS_OPTIONS(long, Comment)\ntypedef CF_OPTIONS(CFOptionFlags, SecFlags) {"]) == {"AuthOptions", "SecFlags"}


@pytest.mark.skipif(find_clang() is None, reason="needs clang")
def test_enum_constants_takes_the_values_from_clang(tmp_path: Path) -> None:
    files = {
        "System/Library/Frameworks/Auth.framework/Headers/Auth.h": "#import <Auth/Policy.h>\n",
        "System/Library/Frameworks/Auth.framework/Headers/Defines.h": MACROS + "#define kBiometrics 1\n",
        "System/Library/Frameworks/Auth.framework/Headers/Policy.h": POLICY,
        "System/Library/Frameworks/Auth.framework/Headers/Extra.h": "#import <Auth/Defines.h>\ntypedef NS_ENUM(NSInteger, Extra) { ExtraOne = 'a' };\n",
        "System/Library/Frameworks/Auth.framework/Headers/Broken.h": "#import <Auth/Missing.h>\ntypedef NS_ENUM(NSInteger, Broken) { BrokenOne };\n",
        "usr/include/sys/mode.h": MACROS + "typedef NS_ENUM(NSInteger, Mode) { ModeA = -2, ModeB };\n",
    }
    for name, text in files.items():
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text(text)
    toolchain = Toolchain(str(find_clang()), ["-target", "arm64-apple-ios17.0-simulator", "-isysroot", str(tmp_path)], "test")

    found, without_values = enum_constants(tmp_path, sorted(tmp_path.rglob("*.h")), toolchain)

    assert found == {
        "Auth": {
            "AuthOptions": {"AuthOptionNone": 0, "AuthOptionFast": 1, "AuthOptionAll": -1},
            "Extra": {"ExtraOne": 97},
            "LAPolicy": {"LAPolicyBiometrics": 1, "LAPolicyOwner": 2, "LAPolicyLast": 3},
        },
        "sys/mode.h": {"Mode": {"ModeA": -2, "ModeB": -1}},
    }
    assert without_values == {"Auth": ["Broken"]}
