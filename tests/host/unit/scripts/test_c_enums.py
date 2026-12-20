from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from scripts._c_enums import enum_constants, enumerators
from scripts._native_functions import Toolchain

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
