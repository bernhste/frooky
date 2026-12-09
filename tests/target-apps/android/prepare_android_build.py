#!/usr/bin/env python3
"""Stdlib-only helper for downloading, verifying, and staging Frida Gadget into Android target apps."""

from __future__ import annotations

import argparse
import hashlib
import json
import lzma
import os
import re
import shutil
import sys
import urllib.request
from pathlib import Path

ANDROID_DIR = Path(__file__).resolve().parent
REPO_ROOT = ANDROID_DIR.parents[2]
UV_LOCK = REPO_ROOT / "uv.lock"
CACHE_DIR = Path.home() / ".cache" / "frooky" / "frida-gadget"

RELEASE_API = "https://api.github.com/repos/frida/frida/releases/tags/{version}"
RELEASE_URL = "https://github.com/frida/frida/releases/download/{version}/{asset}"
VERSION_PATTERN = re.compile(r"^\d+\.\d+\.\d+$")

ABI_TO_FRIDA_ARCH = {
    "arm64-v8a": "arm64",
    "x86_64": "x86_64",
}

GADGET_PROVIDER_KT = """package org.owasp.mastestapp

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri

class FrookyGadgetInitProvider : ContentProvider() {
    companion object {
        init {
            System.loadLibrary("frida-gadget")
        }
    }

    override fun onCreate(): Boolean = true
    override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int = 0
}
"""

GADGET_MANIFEST_ENTRY = '        <provider\n            android:name=".FrookyGadgetInitProvider"\n            android:authorities="${applicationId}.frooky_gadget"\n            android:exported="false"\n            android:initOrder="2147483647" />\n'

GADGET_GRADLE_BLOCK = """
android {
    packaging {
        jniLibs {
            useLegacyPackaging = true
            keepDebugSymbols += "**/libfrida-gadget*.so"
        }
    }
}
"""


class BuildError(Exception):
    pass


def pinned_frida_version(uv_lock: Path = UV_LOCK) -> str:
    if uv_lock.is_file():
        match = re.search(r'^name = "frida"\r?\nversion = "([^"]+)"', uv_lock.read_text(encoding="utf-8"), re.MULTILINE)
        if match:
            return match.group(1)
    raise BuildError(f"Could not read pinned frida version from {uv_lock}; pass FRIDA_VERSION=<x.y.z>")


def gadget_asset_name(version: str, abi: str) -> str:
    if not VERSION_PATTERN.match(version):
        raise BuildError(f"Invalid Frida version {version!r}; expected e.g. 17.31.1")
    frida_arch = ABI_TO_FRIDA_ARCH.get(abi)
    if not frida_arch:
        raise BuildError(f"Unsupported Android ABI {abi!r}; supported: {', '.join(ABI_TO_FRIDA_ARCH)}")
    return f"frida-gadget-{version}-android-{frida_arch}.so.xz"


def github_api(url: str, timeout: int = 30) -> dict:
    req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json"})
    if os.environ.get("GITHUB_TOKEN"):
        req.add_header("Authorization", f"Bearer {os.environ['GITHUB_TOKEN']}")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.load(resp)


def published_sha256(version: str, asset: str, release: dict | None = None) -> str | None:
    if release is None:
        try:
            release = github_api(RELEASE_API.format(version=version))
        except OSError as err:
            raise BuildError(f"Cannot read SHA-256 of {asset} from GitHub API ({err}); set GITHUB_TOKEN if rate-limited") from err
    for entry in release.get("assets", []):
        if entry.get("name") == asset:
            digest = entry.get("digest") or ""
            return digest.removeprefix("sha256:") if digest.startswith("sha256:") else None
    raise BuildError(f"Frida {version} has no release asset {asset}")


def download_gadget(version: str, abi: str, cache_dir: Path = CACHE_DIR, release: dict | None = None) -> Path:
    asset = gadget_asset_name(version, abi)
    so_path = cache_dir / asset.removesuffix(".xz")
    if not so_path.is_file():
        url = RELEASE_URL.format(version=version, asset=asset)
        print(f"Downloading {url}", flush=True)
        with urllib.request.urlopen(url, timeout=120) as resp:
            compressed = resp.read()
        expected = published_sha256(version, asset, release=release)
        actual = hashlib.sha256(compressed).hexdigest()
        if expected is None:
            print(f"WARNING: GitHub publishes no SHA-256 for {asset}; skipping digest check", flush=True)
        elif actual != expected:
            raise BuildError(f"{asset} has SHA-256 {actual}, expected {expected}")
        data = lzma.decompress(compressed)
        cache_dir.mkdir(parents=True, exist_ok=True)
        tmp = so_path.with_suffix(".tmp")
        tmp.write_bytes(data)
        tmp.replace(so_path)
    return so_path


def gadget_config(address: str, port: int) -> dict:
    return {
        "interaction": {
            "type": "listen",
            "address": address,
            "port": port,
            "on_load": "resume",
        }
    }


def stage_gadget(
    *,
    build_dir: Path,
    address: str = "127.0.0.1",
    port: int = 27042,
    frida_version: str | None = None,
    abis: tuple[str, ...] = ("arm64-v8a", "x86_64"),
    cache_dir: Path = CACHE_DIR,
) -> None:
    version = frida_version or pinned_frida_version()
    app_main = build_dir / "app" / "src" / "main"
    manifest_path = app_main / "AndroidManifest.xml"
    gradle_path = build_dir / "app" / "build.gradle.kts"
    if not manifest_path.is_file() or not gradle_path.is_file():
        raise BuildError(f"Expected cloned Android project at {build_dir}")

    missing_assets = [abi for abi in abis if not (cache_dir / gadget_asset_name(version, abi).removesuffix(".xz")).is_file()]
    release: dict | None = None
    if missing_assets:
        try:
            release = github_api(RELEASE_API.format(version=version))
        except OSError as err:
            raise BuildError(f"Cannot fetch Frida {version} release metadata from GitHub API ({err}); set GITHUB_TOKEN if rate-limited") from err

    cfg_text = json.dumps(gadget_config(address, port), indent=2) + "\n"
    jni_libs = app_main / "jniLibs"
    for abi in abis:
        cached_so = download_gadget(version, abi, cache_dir=cache_dir, release=release)
        abi_dir = jni_libs / abi
        abi_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cached_so, abi_dir / "libfrida-gadget.so")
        # Android only extracts files named lib*.so into the app's native library directory.
        (abi_dir / "libfrida-gadget.config.so").write_text(cfg_text, encoding="utf-8")

    provider_path = app_main / "java" / "org" / "owasp" / "mastestapp" / "FrookyGadgetInitProvider.kt"
    provider_path.parent.mkdir(parents=True, exist_ok=True)
    provider_path.write_text(GADGET_PROVIDER_KT, encoding="utf-8")

    manifest_text = manifest_path.read_text(encoding="utf-8")
    if "FrookyGadgetInitProvider" not in manifest_text:
        if "</application>" not in manifest_text:
            raise BuildError(f"Missing </application> in {manifest_path}")
        manifest_path.write_text(
            manifest_text.replace("</application>", f"{GADGET_MANIFEST_ENTRY}    </application>", 1),
            encoding="utf-8",
        )

    gradle_text = gradle_path.read_text(encoding="utf-8")
    if "libfrida-gadget*.so" not in gradle_text:
        gradle_path.write_text(gradle_text.rstrip() + "\n" + GADGET_GRADLE_BLOCK, encoding="utf-8")

    print(f"Staged Frida Gadget {version} ({', '.join(abis)}) on {address}:{port}", flush=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_stage = sub.add_parser("stage-gadget", help="Download, verify, and stage Frida Gadget into an Android app build")
    p_stage.add_argument("--build-dir", type=Path, required=True)
    p_stage.add_argument("--address", default="127.0.0.1")
    p_stage.add_argument("--port", type=int, default=27042)
    p_stage.add_argument("--frida-version")
    p_stage.add_argument("--abis", default="arm64-v8a,x86_64")

    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        if args.command == "stage-gadget":
            abis = tuple(a.strip() for a in args.abis.split(",") if a.strip())
            stage_gadget(
                build_dir=args.build_dir,
                address=args.address,
                port=args.port,
                frida_version=args.frida_version,
                abis=abis,
            )
    except BuildError as err:
        print(f"ERROR: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
