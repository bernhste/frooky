#!/usr/bin/env python3
"""Build Android and iOS target apps (with or without Frida Gadget and gum-graft, cached or clean)."""

from __future__ import annotations

import argparse
import hashlib
import json
import plistlib
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
TARGET_APPS_DIR = ROOT / "tests" / "target-apps"
ANDROID_DIR = TARGET_APPS_DIR / "android"
IOS_DIR = TARGET_APPS_DIR / "ios"
# The sources of the SDK framework every iOS app embeds
IOS_SDK = "MastgSDK"
UV_LOCK = ROOT / "uv.lock"

SKIP_SOURCE_NAMES = {"build", "__pycache__", ".DS_Store"}


def available_apps(platform: str) -> list[str]:
    base = ANDROID_DIR if platform == "android" else IOS_DIR
    marker = "MastgTest.kt" if platform == "android" else "MastgTest.swift"
    if not base.is_dir():
        return []
    return sorted(p.name for p in base.iterdir() if p.is_dir() and (p / marker).is_file())


def pinned_frida_version(uv_lock: Path = UV_LOCK) -> str:
    if uv_lock.is_file():
        match = re.search(r'^name = "frida"\r?\nversion = "([^"]+)"', uv_lock.read_text(encoding="utf-8"), re.MULTILINE)
        if match:
            return match.group(1)
    return ""


def _hash_files(files: list[tuple[str, Path]]) -> str:
    digest = hashlib.sha256()
    for label, path in sorted(files, key=lambda item: item[0]):
        digest.update(label.encode("utf-8") + b"\0")
        digest.update(path.read_bytes() + b"\0")
    return digest.hexdigest()


def _iter_app_sources(app_dir: Path) -> list[tuple[str, Path]]:
    collected: list[tuple[str, Path]] = []
    for entry in sorted(app_dir.rglob("*")):
        rel = entry.relative_to(app_dir)
        if any(part in SKIP_SOURCE_NAMES or part.startswith(".") for part in rel.parts):
            continue
        if entry.is_file():
            collected.append((rel.as_posix(), entry))
    return collected


def source_fingerprint(platform: str, app: str) -> str:
    base = ANDROID_DIR if platform == "android" else IOS_DIR
    prep_name = "prepare_android_build.py" if platform == "android" else "prepare_ios_build.py"
    files = [(f"app/{rel}", path) for rel, path in _iter_app_sources(base / app)]
    for infra in ("Makefile", prep_name):
        infra_path = base / infra
        if infra_path.is_file():
            files.append((f"infra/{infra}", infra_path))
    if platform == "ios":
        files.extend((f"sdk/{rel}", path) for rel, path in _iter_app_sources(IOS_DIR / IOS_SDK))
    return _hash_files(files)


def base_repo_commit(platform: str, app: str) -> str:
    git_dir = (ANDROID_DIR / app / "build") if platform == "android" else (IOS_DIR / app / "build" / "mas-app-ios")
    if not (git_dir / ".git").exists():
        return ""
    res = subprocess.run(["git", "-C", str(git_dir), "rev-parse", "HEAD"], capture_output=True, text=True)
    return res.stdout.strip() if res.returncode == 0 else ""


def artifact_path(platform: str, app: str, sdk: str = "simulator") -> Path:
    if platform == "android":
        return ANDROID_DIR / "dist" / f"{app}.apk"
    dist = IOS_DIR / "dist" / "device" if sdk == "device" else IOS_DIR / "dist"
    return dist / f"{app}.app"


def stamp_path(platform: str, app: str, sdk: str = "simulator") -> Path:
    art = artifact_path(platform, app, sdk)
    return art.parent / f".{app}.stamp.json"


def artifact_fingerprint(path: Path) -> str | None:
    if path.is_file():
        return hashlib.sha256(path.read_bytes()).hexdigest()
    if path.is_dir():
        plist_path = path / "Info.plist"
        if not plist_path.is_file():
            return None
        files: list[tuple[str, Path]] = [("Info.plist", plist_path)]
        try:
            exe = plistlib.loads(plist_path.read_bytes()).get("CFBundleExecutable")
        except Exception:
            return None
        if not exe or not (path / exe).is_file():
            return None
        files.append((exe, path / exe))
        debug_dylib = path / f"{exe}.debug.dylib"
        if debug_dylib.is_file():
            files.append((debug_dylib.name, debug_dylib))
        cfg = path / "FridaGadget.config"
        if cfg.is_file():
            files.append(("FridaGadget.config", cfg))
        gadget = path / "Frameworks" / "FridaGadget.dylib"
        if gadget.is_file():
            files.append(("Frameworks/FridaGadget.dylib", gadget))
        sdk = path / "Frameworks" / f"{IOS_SDK}.framework" / IOS_SDK
        if sdk.is_file():
            files.append((f"Frameworks/{IOS_SDK}.framework/{IOS_SDK}", sdk))
        return _hash_files(files)
    return None


def build_options_dict(
    *,
    platform: str,
    sdk: str,
    gadget: bool,
    gum_graft: bool,
    gadget_address: str,
    gadget_port: int,
    frida_version: str | None,
    team_id: str | None,
) -> dict[str, Any]:
    opts: dict[str, Any] = {
        "platform": platform,
        "sdk": sdk if platform == "ios" else "android",
        "gadget": gadget,
        "gum_graft": gum_graft if platform == "ios" and sdk == "device" else False,
    }
    if gadget:
        opts["gadget_address"] = gadget_address
        opts["gadget_port"] = gadget_port
        opts["frida_version"] = frida_version or pinned_frida_version()
    if platform == "ios" and sdk == "device":
        opts["team_id"] = team_id or ""
    return opts


def is_cached(platform: str, app: str, sdk: str, options: dict[str, Any]) -> bool:
    art = artifact_path(platform, app, sdk)
    s_path = stamp_path(platform, app, sdk)
    if not s_path.is_file():
        return False
    try:
        stamp = json.loads(s_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    base_head = base_repo_commit(platform, app)
    if not base_head or stamp.get("base_commit") != base_head:
        return False
    if stamp.get("options") != options:
        return False
    if stamp.get("source_fingerprint") != source_fingerprint(platform, app):
        return False
    art_fp = artifact_fingerprint(art)
    return art_fp is not None and stamp.get("artifact_fingerprint") == art_fp


def write_stamp(platform: str, app: str, sdk: str, options: dict[str, Any]) -> None:
    art = artifact_path(platform, app, sdk)
    art_fp = artifact_fingerprint(art)
    base_head = base_repo_commit(platform, app)
    if art_fp is None or not base_head:
        return
    s_path = stamp_path(platform, app, sdk)
    s_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "options": options,
        "source_fingerprint": source_fingerprint(platform, app),
        "base_commit": base_head,
        "artifact_fingerprint": art_fp,
    }
    s_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def _run_make(cwd: Path, target: str, app: str, make_vars: list[str] | None = None) -> int:
    cmd = ["make", target, f"TARGET_APP={app}", *(make_vars or [])]
    return subprocess.run(cmd, cwd=cwd).returncode


def _variant_label(platform: str, sdk: str, gadget: bool, gum_graft: bool, gadget_address: str, gadget_port: int, clean: bool) -> str:
    parts = [f"iOS {sdk}" if platform == "ios" else "Android"]
    if gadget:
        parts.append(f"gadget {gadget_address}:{gadget_port}")
    else:
        parts.append("no gadget")
    if platform == "ios" and gum_graft:
        parts.append("gum-graft")
    if clean:
        parts.append("clean")
    return ", ".join(parts)


def _validate_apps(platform: str, requested: list[str]) -> list[str]:
    all_apps = available_apps(platform)
    unknown = [app for app in requested if app not in all_apps]
    if unknown:
        sys.exit(f"Unknown {platform} target app(s): {', '.join(unknown)} (available: {', '.join(all_apps)})")
    return requested or all_apps


def _checked_sdk(args: argparse.Namespace) -> str:
    if args.platform == "android":
        if args.sdk is not None:
            sys.exit("--sdk applies only to --platform ios")
        if args.gum_graft:
            sys.exit("--gum-graft applies only to --platform ios --sdk device")
        if args.team_id:
            sys.exit("--team-id applies only to --platform ios --sdk device")
        return "android"
    sdk = args.sdk or "simulator"
    if args.gum_graft and sdk != "device":
        sys.exit("--gum-graft applies only to --platform ios --sdk device (iOS Simulator does not need gum-graft)")
    if args.team_id and sdk != "device":
        sys.exit("--team-id applies only to --platform ios --sdk device")
    if sys.platform != "darwin":
        sys.exit("iOS target apps require macOS with Xcode; run this command on the macOS host.")
    return sdk


def cmd_build(args: argparse.Namespace) -> int:
    platform: str = args.platform
    sdk = _checked_sdk(args)

    gadget = bool(args.gadget or args.gum_graft)
    gum_graft = bool(args.gum_graft)
    if platform == "ios" and sdk == "device" and gadget and args.gadget_address not in ("127.0.0.1", "localhost", "::1", "0.0.0.0", "::"):
        print(
            f"Note: --gadget-address {args.gadget_address} binds Frida Gadget only to Wi-Fi; use 127.0.0.1 (default) for USB usbmuxd or 0.0.0.0 for both USB and Wi-Fi.",
            flush=True,
        )
    apps = _validate_apps(platform, args.apps)

    options = build_options_dict(
        platform=platform,
        sdk=sdk,
        gadget=gadget,
        gum_graft=gum_graft,
        gadget_address=args.gadget_address,
        gadget_port=args.gadget_port,
        frida_version=args.frida_version,
        team_id=args.team_id,
    )

    cwd = ANDROID_DIR if platform == "android" else IOS_DIR
    make_vars: list[str] = [
        f"GADGET={'1' if gadget else '0'}",
        f"GADGET_ADDRESS={args.gadget_address}",
        f"GADGET_PORT={args.gadget_port}",
    ]
    if args.frida_version:
        make_vars.append(f"FRIDA_VERSION={args.frida_version}")
    if platform == "ios":
        make_vars.append(f"PLATFORM={sdk}")
        make_vars.append(f"GUM_GRAFT_ENABLED={'1' if gum_graft else '0'}")
        if args.team_id:
            make_vars.append(f"TEAM_ID={args.team_id}")

    label = _variant_label(platform, sdk, gadget, gum_graft, args.gadget_address, args.gadget_port, args.clean)
    for app in apps:
        art = artifact_path(platform, app, sdk)
        rel_art = art.relative_to(ROOT) if art.is_relative_to(ROOT) else art
        if not args.clean and is_cached(platform, app, sdk, options):
            print(f"  ok    {app} ({label}) - cached at {rel_art}", flush=True)
            continue

        print(f"===== Building {app} ({label}) =====", flush=True)
        s_path = stamp_path(platform, app, sdk)
        s_path.unlink(missing_ok=True)
        if args.clean:
            if art.is_dir():
                shutil.rmtree(art)
            else:
                art.unlink(missing_ok=True)
            if _run_make(cwd, "clean", app, make_vars) != 0:
                sys.exit(f"make clean TARGET_APP={app} failed")
        if _run_make(cwd, "build", app, make_vars) != 0:
            sys.exit(f"make build TARGET_APP={app} failed")
        write_stamp(platform, app, sdk, options)
        print(f"  ok    {app} -> {rel_art}", flush=True)
    return 0


def cmd_clean(args: argparse.Namespace) -> int:
    platforms = [args.platform] if args.platform else ["android", "ios"]
    if args.apps and not args.platform:
        sys.exit("Pass -p/--platform when cleaning specific app names")

    for platform in platforms:
        cwd = ANDROID_DIR if platform == "android" else IOS_DIR
        apps = _validate_apps(platform, args.apps) if args.apps else available_apps(platform)
        for app in apps:
            if _run_make(cwd, "clean", app) != 0:
                sys.exit(f"make clean TARGET_APP={app} failed")
            for sdk in ("android",) if platform == "android" else ("simulator", "device"):
                art = artifact_path(platform, app, sdk)
                if art.is_dir():
                    shutil.rmtree(art)
                else:
                    art.unlink(missing_ok=True)
                stamp_path(platform, app, sdk).unlink(missing_ok=True)
            print(f"  cleaned  {platform}/{app}", flush=True)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_build = sub.add_parser("build", help="Build Android or iOS target apps (uses cache by default; pass -c/--clean to rebuild from scratch)")
    p_build.add_argument("apps", nargs="*", metavar="app", help="Target apps to build (default: all for --platform)")
    p_build.add_argument("-p", "--platform", choices=("android", "ios"), required=True, help="Target platform")
    p_build.add_argument("--sdk", choices=("simulator", "device"), help="iOS SDK target (default: simulator)")
    p_build.add_argument("--gadget", action="store_true", help="Embed Frida Gadget into the built app")
    p_build.add_argument("--gum-graft", action="store_true", help="Run gum-graft on the iOS device app binary (implies --gadget; for --platform ios --sdk device on non-jailbroken devices without a debugger)")
    p_build.add_argument("--gadget-address", default="127.0.0.1", help="Frida Gadget listen address (default: 127.0.0.1; pass 0.0.0.0 for Wi-Fi/LAN)")
    p_build.add_argument("--gadget-port", type=int, default=27042, help="Frida Gadget listen port (default: 27042)")
    p_build.add_argument("--team-id", help="Apple Development Team ID for --platform ios --sdk device")
    p_build.add_argument("--frida-version", help="Override Frida Gadget version (default: pinned frida version in uv.lock)")
    p_build.add_argument("-c", "--clean", action="store_true", help="Clean the app's build directory and rebuild from scratch")

    p_clean = sub.add_parser("clean", help="Remove cached build directories and built artifacts")
    p_clean.add_argument("apps", nargs="*", metavar="app", help="Target apps to clean (default: all)")
    p_clean.add_argument("-p", "--platform", choices=("android", "ios"), help="Limit to one platform (default: both)")

    return parser


def main() -> int:
    args = build_parser().parse_args()
    if args.command == "build":
        return cmd_build(args)
    if args.command == "clean":
        return cmd_clean(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
