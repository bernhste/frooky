#!/usr/bin/env python3
"""Host-side macOS helper for staging Frida Gadget, grafting, signing, and installing iOS target apps."""

from __future__ import annotations

import argparse
import hashlib
import json
import lzma
import os
import plistlib
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

IOS_DIR = Path(__file__).resolve().parent
REPO_ROOT = IOS_DIR.parents[2]
UV_LOCK = REPO_ROOT / "uv.lock"
DEVICES_CONFIG = REPO_ROOT / ".frooky-devices.yaml"
CACHE_DIR = Path.home() / ".cache" / "frooky" / "frida-gadget"

RELEASE_API = "https://api.github.com/repos/frida/frida/releases/tags/{version}"
RELEASE_URL = "https://github.com/frida/frida/releases/download/{version}/{asset}"
VERSION_PATTERN = re.compile(r"^\d+\.\d+\.\d+$")
TEAM_ID_PATTERN = re.compile(r"^[A-Z0-9]{10}$")


class BuildError(Exception):
    pass


def pinned_frida_version(uv_lock: Path = UV_LOCK) -> str:
    if uv_lock.is_file():
        match = re.search(r'^name = "frida"\r?\nversion = "([^"]+)"', uv_lock.read_text(encoding="utf-8"), re.MULTILINE)
        if match:
            return match.group(1)
    raise BuildError(f"Could not read pinned frida version from {uv_lock}; pass FRIDA_VERSION=<x.y.z>")


def gadget_asset_name(version: str, platform: str) -> str:
    if not VERSION_PATTERN.match(version):
        raise BuildError(f"Invalid Frida version {version!r}; expected e.g. 17.31.1")
    variant = "ios-simulator-universal" if platform == "simulator" else "ios-universal"
    return f"frida-gadget-{version}-{variant}.dylib.xz"


def github_api(url: str, timeout: int = 30) -> dict:
    req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json"})
    if os.environ.get("GITHUB_TOKEN"):
        req.add_header("Authorization", f"Bearer {os.environ['GITHUB_TOKEN']}")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.load(resp)


def published_sha256(version: str, asset: str) -> str | None:
    try:
        release = github_api(RELEASE_API.format(version=version))
    except OSError as err:
        raise BuildError(f"Cannot read SHA-256 of {asset} from GitHub API ({err}); set GITHUB_TOKEN if rate-limited") from err
    for entry in release.get("assets", []):
        if entry.get("name") == asset:
            digest = entry.get("digest") or ""
            return digest.removeprefix("sha256:") if digest.startswith("sha256:") else None
    raise BuildError(f"Frida {version} has no release asset {asset}")


def download_gadget(version: str, platform: str, cache_dir: Path = CACHE_DIR) -> Path:
    asset = gadget_asset_name(version, platform)
    dylib_path = cache_dir / asset.removesuffix(".xz")
    if not dylib_path.is_file():
        url = RELEASE_URL.format(version=version, asset=asset)
        print(f"Downloading {url}", flush=True)
        with urllib.request.urlopen(url, timeout=120) as resp:
            compressed = resp.read()
        expected = published_sha256(version, asset)
        actual = hashlib.sha256(compressed).hexdigest()
        if expected is None:
            print(f"WARNING: GitHub publishes no SHA-256 for {asset}; skipping digest check", flush=True)
        elif actual != expected:
            raise BuildError(f"{asset} has SHA-256 {actual}, expected {expected}")
        data = lzma.decompress(compressed)
        cache_dir.mkdir(parents=True, exist_ok=True)
        tmp = dylib_path.with_suffix(".tmp")
        tmp.write_bytes(data)
        tmp.replace(dylib_path)
    return dylib_path


# Parses simple key/value device blocks without PyYAML so macOS system python3 works out of the box.
def parse_ios_device_entries(config_path: Path = DEVICES_CONFIG) -> list[dict[str, str]]:
    if not config_path.is_file():
        return []
    entries: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for raw_line in config_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        item_match = re.match(r"^\s*-\s+([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$", line)
        if item_match:
            current = {item_match.group(1): item_match.group(2).strip("\"'")}
            entries.append(current)
            continue
        kv_match = re.match(r"^\s+([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$", line)
        if kv_match and current is not None:
            current[kv_match.group(1)] = kv_match.group(2).strip("\"'")
    return [entry for entry in entries if entry.get("platform", "").lower() == "ios" and entry.get("kind", "device").lower() == "device"]


def _clean_placeholder(value: str | None) -> str | None:
    if not value or (value.startswith("<") and value.endswith(">")):
        return None
    return value


def detect_keychain_team_id() -> str | None:
    result = subprocess.run(
        ["security", "find-identity", "-v", "-p", "codesigning"],
        capture_output=True,
        text=True,
        check=False,
    )
    teams = sorted(set(re.findall(r'"Apple Development: [^"]*\(([A-Z0-9]{10})\)"', result.stdout)))
    if len(teams) == 1:
        return teams[0]
    return None


def resolve_team_id(cli_team_id: str | None = None, config_path: Path = DEVICES_CONFIG) -> str:
    team_id = _clean_placeholder(cli_team_id)
    if not team_id:
        for entry in parse_ios_device_entries(config_path):
            candidate = _clean_placeholder(entry.get("teamId"))
            if candidate:
                team_id = candidate
                break
    if not team_id:
        team_id = detect_keychain_team_id()
    if not team_id:
        raise BuildError("Physical iOS device builds require an Apple Development Team ID: set teamId in .frooky-devices.yaml or pass TEAM_ID=<10-char ID>")
    if not TEAM_ID_PATTERN.match(team_id):
        raise BuildError(f"Invalid Apple Team ID {team_id!r}; expected 10 uppercase letters/digits")
    return team_id


def find_signing_identity(team_id: str) -> str:
    result = subprocess.run(
        ["security", "find-identity", "-v", "-p", "codesigning"],
        capture_output=True,
        text=True,
        check=False,
    )
    for line in result.stdout.splitlines():
        match = re.search(rf"\b([0-9A-F]{{40}})\s+\"Apple Development: [^\"]*\({re.escape(team_id)}\)\"", line)
        if match:
            return match.group(1)
    return "Apple Development"


def resolve_device_udid(cli_udid: str | None = None, config_path: Path = DEVICES_CONFIG) -> str:
    udid = _clean_placeholder(cli_udid)
    if not udid:
        for entry in parse_ios_device_entries(config_path):
            candidate = _clean_placeholder(entry.get("appiumUdid"))
            if candidate:
                udid = candidate
                break
    if udid:
        return udid

    tmp_json = Path("/tmp/frooky-devicectl-devices.json")
    subprocess.run(["xcrun", "devicectl", "list", "devices", "--json-output", str(tmp_json)], check=True)
    data = json.loads(tmp_json.read_text(encoding="utf-8"))
    for dev in data.get("result", {}).get("devices", []):
        props = dev.get("hardwareProperties", {})
        if props.get("platform") == "iOS" and props.get("udid"):
            return props["udid"]
    raise BuildError("No connected physical iOS device found; pass DEVICE_UDID=<udid> or set appiumUdid in .frooky-devices.yaml")


def _resolve_gum_graft(platform: str, gum_graft: bool | None) -> bool:
    use_graft = (platform == "device") if gum_graft is None else gum_graft
    if platform == "simulator" and use_graft:
        raise BuildError("gum-graft applies only to physical iOS devices (--platform device); iOS Simulator does not need gum-graft")
    return use_graft


def gadget_config(platform: str, address: str, port: int, *, gum_graft: bool | None = None) -> dict:
    use_graft = _resolve_gum_graft(platform, gum_graft)
    return {
        "interaction": {
            "type": "listen",
            "address": address,
            "port": port,
            "on_load": "resume",
        },
        # Pre-signed gum-graft trampolines require code_signing="required"; ungrafted builds keep "optional".
        "code_signing": "required" if use_graft else "optional",
    }


def app_executable(app_bundle: Path) -> Path:
    info = plistlib.loads((app_bundle / "Info.plist").read_bytes())
    exe_name = info.get("CFBundleExecutable")
    if not exe_name:
        raise BuildError(f"Missing CFBundleExecutable in {app_bundle / 'Info.plist'}")
    exe_path = app_bundle / exe_name
    if not exe_path.is_file():
        raise BuildError(f"Executable not found at {exe_path}")
    return exe_path


def app_code_binary(app_bundle: Path) -> Path:
    exe_path = app_executable(app_bundle)
    # Xcode 16+ Debug builds emit a stub executable and place app code + OTHER_LDFLAGS into <Executable>.debug.dylib.
    debug_dylib = app_bundle / f"{exe_path.name}.debug.dylib"
    return debug_dylib if debug_dylib.is_file() else exe_path


def stage_gadget(platform: str, stage_dir: Path, frida_version: str | None = None) -> Path:
    version = frida_version or pinned_frida_version()
    cached = download_gadget(version, platform)
    stage_dir.mkdir(parents=True, exist_ok=True)
    staged = stage_dir / "FridaGadget.dylib"
    shutil.copy2(cached, staged)
    subprocess.run(["install_name_tool", "-id", "@rpath/FridaGadget.dylib", str(staged)], check=True)
    return staged


def _verify_gadget_linked(exe_path: Path) -> None:
    out = subprocess.run(["otool", "-L", str(exe_path)], capture_output=True, text=True, check=True).stdout
    if "@rpath/FridaGadget.dylib" not in out:
        raise BuildError(f"@rpath/FridaGadget.dylib is not linked into {exe_path.name}:\n{out}")


def _extract_entitlements(app_bundle: Path, dest: Path) -> Path:
    raw = subprocess.run(
        ["codesign", "-d", "--entitlements", "-", "--xml", str(app_bundle)],
        capture_output=True,
        check=True,
    ).stdout
    if not raw.strip():
        raise BuildError(f"Could not extract entitlements from {app_bundle}")
    dest.write_bytes(raw)
    return dest


def _nested_dylibs(app_bundle: Path) -> list[Path]:
    dylibs = sorted(app_bundle.glob("*.dylib"))
    frameworks_dir = app_bundle / "Frameworks"
    if frameworks_dir.is_dir():
        dylibs.extend(sorted(frameworks_dir.glob("*.dylib")))
    return dylibs


def finalize_app(
    *,
    platform: str,
    app_bundle: Path,
    staged_gadget: Path,
    address: str = "127.0.0.1",
    port: int = 27042,
    team_id: str | None = None,
    gum_graft_bin: str = "gum-graft",
    gum_graft: bool | None = None,
) -> None:
    use_graft = _resolve_gum_graft(platform, gum_graft)
    code_binary = app_code_binary(app_bundle)
    _verify_gadget_linked(code_binary)

    entitlements_path: Path | None = None
    if platform == "device":
        entitlements_path = _extract_entitlements(app_bundle, staged_gadget.parent / "app.entitlements")
    if use_graft:
        graft = shutil.which(gum_graft_bin)
        if not graft:
            raise BuildError(f"'{gum_graft_bin}' not found on PATH (required when --gum-graft is enabled). Run `.devcontainer/host-services.sh check` on the macOS host for download instructions.")
        print(f"Grafting {code_binary.name} with {graft}", flush=True)
        subprocess.run([graft, "--ingest-function-starts", "--ingest-imports", str(code_binary)], check=True)

    frameworks_dir = app_bundle / "Frameworks"
    frameworks_dir.mkdir(parents=True, exist_ok=True)
    bundled_gadget = frameworks_dir / "FridaGadget.dylib"
    shutil.copy2(staged_gadget, bundled_gadget)

    # Keep FridaGadget.config in the .app root rather than Frameworks/: iOS installd rejects non-code files inside Frameworks/,
    # and Frida Gadget automatically falls back from Frameworks/FridaGadget.config to <App>.app/FridaGadget.config on iOS.
    (app_bundle / "FridaGadget.config").write_text(
        json.dumps(gadget_config(platform, address, port, gum_graft=use_graft), indent=2) + "\n",
        encoding="utf-8",
    )

    if platform == "simulator":
        for dylib in _nested_dylibs(app_bundle):
            subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(dylib)], check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(app_bundle)], check=True)
    else:
        resolved_team = resolve_team_id(team_id)
        identity = find_signing_identity(resolved_team)
        for dylib in _nested_dylibs(app_bundle):
            subprocess.run(["codesign", "--force", "--sign", identity, "--timestamp=none", str(dylib)], check=True)
        subprocess.run(
            ["codesign", "--force", "--sign", identity, "--timestamp=none", "--entitlements", str(entitlements_path), str(app_bundle)],
            check=True,
        )
        subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app_bundle)], check=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_check = sub.add_parser("check-prereqs", help="Validate build prerequisites before running xcodebuild")
    p_check.add_argument("--platform", choices=("simulator", "device"), required=True)
    p_check.add_argument("--gadget", action="store_true")
    p_check.add_argument("--enable-gum-graft", dest="enable_gum_graft", action=argparse.BooleanOptionalAction, default=None)
    p_check.add_argument("--team-id")
    p_check.add_argument("--gum-graft", default="gum-graft")

    p_team = sub.add_parser("resolve-team-id", help="Print the Apple Development Team ID")
    p_team.add_argument("--team-id")

    p_udid = sub.add_parser("resolve-device-udid", help="Print the target physical iOS device UDID")
    p_udid.add_argument("--device-udid")

    p_stage = sub.add_parser("stage-gadget", help="Download, verify, and stage FridaGadget.dylib for linking")
    p_stage.add_argument("--platform", choices=("simulator", "device"), required=True)
    p_stage.add_argument("--stage-dir", type=Path, required=True)
    p_stage.add_argument("--frida-version")

    p_fin = sub.add_parser("finalize-app", help="Embed staged Gadget, optionally run gum-graft, and re-sign")
    p_fin.add_argument("--platform", choices=("simulator", "device"), required=True)
    p_fin.add_argument("--app", type=Path, required=True)
    p_fin.add_argument("--staged-gadget", type=Path, required=True)
    p_fin.add_argument("--address", default="127.0.0.1")
    p_fin.add_argument("--port", type=int, default=27042)
    p_fin.add_argument("--team-id")
    p_fin.add_argument("--gum-graft", default="gum-graft")
    p_fin.add_argument("--enable-gum-graft", dest="enable_gum_graft", action=argparse.BooleanOptionalAction, default=None)

    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        if args.command == "check-prereqs":
            use_graft = _resolve_gum_graft(args.platform, args.enable_gum_graft)
            if args.gadget and use_graft and not shutil.which(args.gum_graft):
                raise BuildError(f"'{args.gum_graft}' not found on PATH (required when --gum-graft is enabled). Run `.devcontainer/host-services.sh check` on the macOS host for download instructions.")
            if args.platform == "device":
                resolve_team_id(args.team_id)
        elif args.command == "resolve-team-id":
            print(resolve_team_id(args.team_id))
        elif args.command == "resolve-device-udid":
            print(resolve_device_udid(args.device_udid))
        elif args.command == "stage-gadget":
            print(stage_gadget(args.platform, args.stage_dir, args.frida_version))
        elif args.command == "finalize-app":
            finalize_app(
                platform=args.platform,
                app_bundle=args.app,
                staged_gadget=args.staged_gadget,
                address=args.address,
                port=args.port,
                team_id=args.team_id,
                gum_graft_bin=args.gum_graft,
                gum_graft=args.enable_gum_graft,
            )
    except BuildError as err:
        print(f"ERROR: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
