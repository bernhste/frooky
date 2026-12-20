#!/usr/bin/env python3
"""Host-side macOS helper for building the SDK framework, staging Frida Gadget, grafting, signing, and installing iOS target apps."""

from __future__ import annotations

import argparse
import hashlib
import json
import lzma
import os
import plistlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

IOS_DIR = Path(__file__).resolve().parent
REPO_ROOT = IOS_DIR.parents[2]
UV_LOCK = REPO_ROOT / "uv.lock"
CACHE_DIR = Path.home() / ".cache" / "frooky" / "frida-gadget"

RELEASE_API = "https://api.github.com/repos/frida/frida/releases/tags/{version}"
RELEASE_URL = "https://github.com/frida/frida/releases/download/{version}/{asset}"
VERSION_PATTERN = re.compile(r"^\d+\.\d+\.\d+$")
TEAM_ID_PATTERN = re.compile(r"^[A-Z0-9]{10}$")
SDK_NAME = "MastgSDK"
SIMULATOR_ARCHS = ("arm64", "x86_64")
DEVICE_ARCHS = ("arm64",)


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


def download_gadget(version: str, platform: str, cache_dir: Path | None = None) -> Path:
    target_dir = CACHE_DIR if cache_dir is None else cache_dir
    asset = gadget_asset_name(version, platform)
    dylib_path = target_dir / asset.removesuffix(".xz")
    if not dylib_path.is_file():
        url = RELEASE_URL.format(version=version, asset=asset)
        print(f"Downloading {url}", file=sys.stderr, flush=True)
        with urllib.request.urlopen(url, timeout=120) as resp:
            compressed = resp.read()
        expected = published_sha256(version, asset)
        actual = hashlib.sha256(compressed).hexdigest()
        if expected is None:
            print(f"WARNING: GitHub publishes no SHA-256 for {asset}; skipping digest check", file=sys.stderr, flush=True)
        elif actual != expected:
            raise BuildError(f"{asset} has SHA-256 {actual}, expected {expected}")
        data = lzma.decompress(compressed)
        target_dir.mkdir(parents=True, exist_ok=True)
        tmp = dylib_path.with_suffix(".tmp")
        tmp.write_bytes(data)
        tmp.replace(dylib_path)
    return dylib_path


def _clean_placeholder(value: str | None) -> str | None:
    if not value or (value.startswith("<") and value.endswith(">")):
        return None
    return value


def detect_xcode_team_id() -> str | None:
    result = subprocess.run(
        ["defaults", "read", "com.apple.dt.Xcode", "IDEProvisioningTeamManagerLastSelectedTeamID"],
        capture_output=True,
        text=True,
        check=False,
    )
    team = result.stdout.strip()
    return team if result.returncode == 0 and TEAM_ID_PATTERN.match(team) else None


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


def detect_cert_ou_team_id() -> str | None:
    if not shutil.which("security") or not shutil.which("openssl"):
        return None
    result = subprocess.run(
        ["security", "find-certificate", "-a", "-c", "Apple Development", "-p"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0 or "-----BEGIN CERTIFICATE-----" not in result.stdout:
        return None
    teams: set[str] = set()
    for block in re.findall(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", result.stdout, re.DOTALL):
        subj = subprocess.run(
            ["openssl", "x509", "-noout", "-subject", "-nameopt", "RFC2253"],
            input=block,
            capture_output=True,
            text=True,
            check=False,
        )
        if subj.returncode == 0:
            for match in re.findall(r"(?:^|,)OU=([A-Z0-9]{10})(?:,|$)", subj.stdout.strip()):
                teams.add(match)
    return sorted(teams)[0] if len(teams) == 1 else None


def resolve_team_id(cli_team_id: str | None = None) -> str:
    team_id = _clean_placeholder(cli_team_id) or detect_xcode_team_id() or detect_cert_ou_team_id() or detect_keychain_team_id()
    if not team_id:
        raise BuildError("Physical iOS device builds require an Apple Development signing identity in Keychain (Xcode -> Settings -> Accounts) or --team-id / TEAM_ID=<10-char ID>")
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


def resolve_device_udid(cli_udid: str | None = None) -> str:
    udid = _clean_placeholder(cli_udid)
    if udid:
        return udid

    with tempfile.TemporaryDirectory(prefix="frooky-devicectl-") as tmp_dir:
        tmp_json = Path(tmp_dir) / "devices.json"
        subprocess.run(["xcrun", "devicectl", "list", "devices", "--json-output", str(tmp_json)], check=True)
        data = json.loads(tmp_json.read_text(encoding="utf-8"))
    for dev in data.get("result", {}).get("devices", []):
        props = dev.get("hardwareProperties", {})
        cp = dev.get("connectionProperties", {})
        if cp.get("tunnelState") == "unavailable" and not cp.get("transportType"):
            continue
        if props.get("platform") in ("iOS", "iPadOS") and props.get("udid"):
            return props["udid"]
    raise BuildError("No connected physical iOS device found; plug in an iOS device or pass DEVICE_UDID=<udid>")


def _resolve_gum_graft(platform: str, gum_graft: bool | None) -> bool:
    use_graft = (platform == "device") if gum_graft is None else gum_graft
    if platform == "simulator" and use_graft:
        raise BuildError("gum-graft applies only to physical iOS devices (--platform device); iOS Simulator does not need gum-graft")
    return use_graft


def gadget_config(platform: str, address: str, port: int, *, gum_graft: bool | None = None, on_load: str = "resume") -> dict:
    use_graft = _resolve_gum_graft(platform, gum_graft)
    return {
        "interaction": {
            "type": "listen",
            "address": address,
            "port": port,
            "on_load": on_load,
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
        dylibs.extend(sorted(frameworks_dir.glob("*.framework")))
    return dylibs


def _embedded_framework_binaries(app_bundle: Path) -> list[Path]:
    frameworks_dir = app_bundle / "Frameworks"
    if not frameworks_dir.is_dir():
        return []
    binaries: list[Path] = []
    for fw_dir in sorted(frameworks_dir.glob("*.framework")):
        if fw_dir.is_dir() and (fw_dir / "Info.plist").is_file():
            binaries.append(app_executable(fw_dir))
    return binaries


def sign_app(platform: str, app_bundle: Path, nested: list[Path], entitlements_path: Path | None, team_id: str | None) -> None:
    if platform == "simulator":
        for code in nested:
            subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(code)], check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(app_bundle)], check=True)
    else:
        resolved_team = resolve_team_id(team_id)
        identity = find_signing_identity(resolved_team)
        for code in nested:
            subprocess.run(["codesign", "--force", "--sign", identity, "--timestamp=none", str(code)], check=True)
        subprocess.run(
            ["codesign", "--force", "--sign", identity, "--timestamp=none", "--entitlements", str(entitlements_path), str(app_bundle)],
            check=True,
        )
        subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app_bundle)], check=True)


def deployment_target(project_dir: Path, configuration: str, platform: str) -> str:
    sdk = "iphonesimulator" if platform == "simulator" else "iphoneos"
    out = subprocess.run(
        ["xcodebuild", "-showBuildSettings", "-json", "-project", "MASTestApp.xcodeproj", "-configuration", configuration, "-sdk", sdk],
        cwd=project_dir,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    for target in json.loads(out):
        version = target.get("buildSettings", {}).get("IPHONEOS_DEPLOYMENT_TARGET")
        if version:
            return version
    raise BuildError(f"No IPHONEOS_DEPLOYMENT_TARGET in the build settings of {project_dir / 'MASTestApp.xcodeproj'}")


def sdk_triple(arch: str, platform: str, version: str = "") -> str:
    return f"{arch}-apple-ios{version}{'-simulator' if platform == 'simulator' else ''}"


def framework_info(min_os: str, platform: str) -> dict:
    return {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleExecutable": SDK_NAME,
        "CFBundleIdentifier": f"org.owasp.mastestapp.{SDK_NAME.lower()}",
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": SDK_NAME,
        "CFBundlePackageType": "FMWK",
        "CFBundleShortVersionString": "1.0",
        "CFBundleSupportedPlatforms": ["iPhoneSimulator" if platform == "simulator" else "iPhoneOS"],
        "CFBundleVersion": "1",
        "MinimumOSVersion": min_os,
    }


# Builds the SDK as a vendor ships a binary framework: with library evolution, and stripped of its local symbols as
# Xcode strips a framework (STRIP_STYLE=non-global), so only its exported public API keeps symbols.
def build_sdk(platform: str, source: Path, out_dir: Path, min_os: str) -> Path:
    sdk = "iphonesimulator" if platform == "simulator" else "iphoneos"
    framework = out_dir / f"{SDK_NAME}.framework"
    if framework.exists():
        shutil.rmtree(framework)
    modules = framework / "Modules" / f"{SDK_NAME}.swiftmodule"
    modules.mkdir(parents=True)
    slices: list[Path] = []
    for arch in SIMULATOR_ARCHS if platform == "simulator" else DEVICE_ARCHS:
        arch_dir = out_dir / "slices" / arch
        arch_dir.mkdir(parents=True, exist_ok=True)
        binary = arch_dir / SDK_NAME
        subprocess.run(
            [
                "xcrun",
                "--sdk",
                sdk,
                "swiftc",
                str(source),
                "-module-name",
                SDK_NAME,
                "-parse-as-library",
                "-O",
                "-enable-library-evolution",
                "-target",
                sdk_triple(arch, platform, min_os),
                "-emit-library",
                "-o",
                str(binary),
                "-emit-module",
                "-emit-module-path",
                str(modules / f"{sdk_triple(arch, platform)}.swiftmodule"),
                "-Xlinker",
                "-install_name",
                "-Xlinker",
                f"@rpath/{SDK_NAME}.framework/{SDK_NAME}",
            ],
            check=True,
        )
        slices.append(binary)
    binary = framework / SDK_NAME
    subprocess.run(["xcrun", "lipo", "-create", *map(str, slices), "-output", str(binary)], check=True)
    subprocess.run(["xcrun", "strip", "-x", str(binary)], check=True)
    (framework / "Info.plist").write_bytes(plistlib.dumps(framework_info(min_os, platform)))
    return framework


# An Objective-C source that isn't part of the Xcode project, linked into the app's binary. The name of the object file
# changes with the source, so that Xcode links the app again.
def build_object(platform: str, source: Path, out_dir: Path, min_os: str) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()[:12]
    target = out_dir / f"{source.stem}-{digest}.o"
    if platform == "simulator":
        sdk, archs, min_os_flag = "iphonesimulator", SIMULATOR_ARCHS, f"-mios-simulator-version-min={min_os}"
    else:
        sdk, archs, min_os_flag = "iphoneos", DEVICE_ARCHS, f"-miphoneos-version-min={min_os}"
    arch_flags = [flag for arch in archs for flag in ("-arch", arch)]
    subprocess.run(
        ["xcrun", "--sdk", sdk, "clang", "-c", "-fobjc-arc", "-fmodules", "-g", *arch_flags, min_os_flag, str(source), "-o", str(target)],
        check=True,
        stdout=sys.stderr,
    )
    return target


def embed_sdk(*, platform: str, app_bundle: Path, sdk_dir: Path, team_id: str | None = None) -> None:
    framework = sdk_dir / f"{SDK_NAME}.framework"
    if not (framework / SDK_NAME).is_file():
        raise BuildError(f"{framework} is not built; run build-sdk first")
    embedded = app_bundle / "Frameworks" / framework.name
    if embedded.exists():
        shutil.rmtree(embedded)
    embedded.parent.mkdir(parents=True, exist_ok=True)
    # The app links the framework but doesn't need its module files at run time.
    shutil.copytree(framework, embedded, ignore=shutil.ignore_patterns("Modules"))
    entitlements_path = None
    if platform == "device":
        entitlements_path = _extract_entitlements(app_bundle, sdk_dir / "app.entitlements")
    sign_app(platform, app_bundle, [embedded], entitlements_path, team_id)


def _fix_chained_fixups_seg_count(binary_path: Path) -> None:
    # gum-graft inserts __FRIDA_* segments before __LINKEDIT without updating dyld_chained_starts_in_image.seg_count,
    # which iOS dyld rejects on dylibs with "chained fixups, seg_count does not match number of segments".
    data = binary_path.read_bytes()
    if len(data) < 32:
        return
    magic, _, _, _, ncmds, _, _, _ = struct.unpack_from("<IIIIIIII", data, 0)
    if magic != 0xFEEDFACF:
        return

    segments: list[tuple[int, str]] = []
    fixups_cmd: tuple[int, int, int] | None = None
    off = 32
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", data, off)
        if cmd == 0x19:
            name = data[off + 8 : off + 24].split(b"\0", 1)[0].decode("ascii", errors="replace")
            segments.append((off, name))
        elif cmd == 0x80000034:
            doff, dsize = struct.unpack_from("<II", data, off + 8)
            fixups_cmd = (off, doff, dsize)
        off += cmdsize

    if fixups_cmd is None:
        return
    fixups_cmd_off, dataoff, datasize = fixups_cmd
    n_segs = len(segments)
    ver, starts_off, imports_off, syms_off, imports_cnt, imports_fmt, syms_fmt = struct.unpack_from("<7I", data, dataoff)
    old_seg_count = struct.unpack_from("<I", data, dataoff + starts_off)[0]
    if old_seg_count == n_segs:
        return
    if old_seg_count > n_segs:
        raise BuildError(f"{binary_path}: chained fixups seg_count ({old_seg_count}) exceeds segment count ({n_segs})")

    old_seg_offs = struct.unpack_from(f"<{old_seg_count}I", data, dataoff + starts_off + 4)
    nonzero = [o for o in old_seg_offs if o]
    old_starts_data_off = min(nonzero) if nonzero else ((4 + 4 * old_seg_count + 7) & ~7)
    new_starts_data_off = max(old_starts_data_off, (4 + 4 * n_segs + 7) & ~7)
    shift = new_starts_data_off - old_starts_data_off

    new_seg_offs: list[int] = []
    old_i = 0
    for _, segname in segments:
        if segname.startswith("__FRIDA_"):
            new_seg_offs.append(0)
        else:
            if old_i >= old_seg_count:
                raise BuildError(f"{binary_path}: unexpected extra non-Frida segment {segname!r}")
            so = old_seg_offs[old_i]
            new_seg_offs.append(so + shift if so else 0)
            old_i += 1
    if old_i != old_seg_count:
        raise BuildError(f"{binary_path}: matched {old_i} non-Frida segments, expected {old_seg_count}")

    new_imports_off = imports_off + shift if imports_off >= starts_off + old_starts_data_off else imports_off
    new_syms_off = syms_off + shift if syms_off >= starts_off + old_starts_data_off else syms_off
    new_header = struct.pack("<7I", ver, starts_off, new_imports_off, new_syms_off, imports_cnt, imports_fmt, syms_fmt)
    table = struct.pack("<I", n_segs) + struct.pack(f"<{n_segs}I", *new_seg_offs)
    table_padded = table + b"\0" * (new_starts_data_off - len(table))
    rest = data[dataoff + starts_off + old_starts_data_off : dataoff + datasize]
    new_blob = new_header + data[dataoff + 28 : dataoff + starts_off] + table_padded + rest
    pad = (-len(new_blob)) & 0xF
    new_blob += b"\0" * pad

    old_end = dataoff + datasize
    delta = len(new_blob) - datasize
    out = bytearray(data[:dataoff]) + new_blob + data[old_end:]

    struct.pack_into("<I", out, fixups_cmd_off + 12, len(new_blob))
    linkedit_cmds = {0x80000033, 0x26, 0x29, 0x1D, 0x1E, 0x2B, 0x2E, 0x36}
    off = 32
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", out, off)
        if cmd == 0x19:
            name = out[off + 8 : off + 24].split(b"\0", 1)[0].decode("ascii", errors="replace")
            if name == "__LINKEDIT":
                filesize = struct.unpack_from("<Q", out, off + 48)[0] + delta
                vmsize = (filesize + 0x3FFF) & ~0x3FFF
                struct.pack_into("<Q", out, off + 32, vmsize)
                struct.pack_into("<Q", out, off + 48, filesize)
        elif cmd in linkedit_cmds:
            doff = struct.unpack_from("<I", out, off + 8)[0]
            if doff >= old_end:
                struct.pack_into("<I", out, off + 8, doff + delta)
        elif cmd == 0x02:
            for field_off in (8, 16):
                val = struct.unpack_from("<I", out, off + field_off)[0]
                if val >= old_end:
                    struct.pack_into("<I", out, off + field_off, val + delta)
        elif cmd == 0x0B:
            for field_off in (32, 40, 48, 56, 64, 72):
                val = struct.unpack_from("<I", out, off + field_off)[0]
                if val >= old_end:
                    struct.pack_into("<I", out, off + field_off, val + delta)
        elif cmd in (0x22, 0x80000022):
            for field_off in (8, 16, 24, 32, 40):
                val = struct.unpack_from("<I", out, off + field_off)[0]
                if val >= old_end:
                    struct.pack_into("<I", out, off + field_off, val + delta)
        off += cmdsize

    binary_path.write_bytes(out)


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
    on_load: str = "resume",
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
        for target_bin in [code_binary, *_embedded_framework_binaries(app_bundle)]:
            print(f"Grafting {target_bin.name} with {graft}", flush=True)
            subprocess.run([graft, "--ingest-function-starts", "--ingest-imports", str(target_bin)], check=True)
            _fix_chained_fixups_seg_count(target_bin)

    frameworks_dir = app_bundle / "Frameworks"
    frameworks_dir.mkdir(parents=True, exist_ok=True)
    bundled_gadget = frameworks_dir / "FridaGadget.dylib"
    shutil.copy2(staged_gadget, bundled_gadget)

    # Keep FridaGadget.config in the .app root rather than Frameworks/: iOS installd rejects non-code files inside Frameworks/,
    # and Frida Gadget automatically falls back from Frameworks/FridaGadget.config to <App>.app/FridaGadget.config on iOS.
    (app_bundle / "FridaGadget.config").write_text(
        json.dumps(gadget_config(platform, address, port, gum_graft=use_graft, on_load=on_load), indent=2) + "\n",
        encoding="utf-8",
    )

    sign_app(platform, app_bundle, _nested_dylibs(app_bundle), entitlements_path, team_id)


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

    p_sdk_build = sub.add_parser("build-sdk", help="Build the MastgSDK framework the target apps embed")
    p_sdk_build.add_argument("--platform", choices=("simulator", "device"), required=True)
    p_sdk_build.add_argument("--source", type=Path, required=True)
    p_sdk_build.add_argument("--out-dir", type=Path, required=True)
    p_sdk_build.add_argument("--project-dir", type=Path, required=True, help="The app's Xcode project, for its deployment target")
    p_sdk_build.add_argument("--configuration", default="Debug")

    p_object = sub.add_parser("build-object", help="Compile an Objective-C source of an app and print the object file to link")
    p_object.add_argument("--platform", choices=("simulator", "device"), required=True)
    p_object.add_argument("--source", type=Path, required=True)
    p_object.add_argument("--out-dir", type=Path, required=True)
    p_object.add_argument("--project-dir", type=Path, required=True, help="The app's Xcode project, for its deployment target")
    p_object.add_argument("--configuration", default="Debug")

    p_sdk_embed = sub.add_parser("embed-sdk", help="Embed the built MastgSDK framework into the app and re-sign it")
    p_sdk_embed.add_argument("--platform", choices=("simulator", "device"), required=True)
    p_sdk_embed.add_argument("--app", type=Path, required=True)
    p_sdk_embed.add_argument("--sdk-dir", type=Path, required=True)
    p_sdk_embed.add_argument("--team-id")

    p_fin = sub.add_parser("finalize-app", help="Embed staged Gadget, optionally run gum-graft, and re-sign")
    p_fin.add_argument("--platform", choices=("simulator", "device"), required=True)
    p_fin.add_argument("--app", type=Path, required=True)
    p_fin.add_argument("--staged-gadget", type=Path, required=True)
    p_fin.add_argument("--address", default="127.0.0.1")
    p_fin.add_argument("--port", type=int, default=27042)
    p_fin.add_argument("--on-load", choices=("resume", "wait"), default="resume")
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
        elif args.command == "build-sdk":
            min_os = deployment_target(args.project_dir, args.configuration, args.platform)
            print(build_sdk(args.platform, args.source, args.out_dir, min_os))
        elif args.command == "build-object":
            min_os = deployment_target(args.project_dir, args.configuration, args.platform)
            print(build_object(args.platform, args.source, args.out_dir, min_os))
        elif args.command == "embed-sdk":
            embed_sdk(platform=args.platform, app_bundle=args.app, sdk_dir=args.sdk_dir, team_id=args.team_id)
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
                on_load=args.on_load,
            )
    except BuildError as err:
        print(f"ERROR: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
