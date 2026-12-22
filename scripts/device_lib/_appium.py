from __future__ import annotations

import contextlib
import http.client
import json
import os
import re
import time
import urllib.parse
import urllib.request
from collections.abc import Iterable
from typing import TYPE_CHECKING

from device_lib._device import Device, package_id, target_apps, with_port
from device_lib._frida_gadget import GADGET_PORT_TIMEOUT, frida_gadget_bundle_id, wait_for_frida_gadget, wait_for_tcp_closed
from device_lib._ios_host_discovery import IOS_DISCOVERY_DEFAULT_PORT, detect_installed_appium_drivers

if TYPE_CHECKING:
    from appium.options.common.base import AppiumOptions
    from appium.webdriver.webdriver import WebDriver

APPIUM_DEFAULT = "127.0.0.1"
APPIUM_DEFAULT_PORT = 4723
APPIUM_DEFAULT_URL = os.environ.get("APPIUM_URL", f"http://{APPIUM_DEFAULT}:{APPIUM_DEFAULT_PORT}").rstrip("/")
# Seconds; the first session on a device builds and installs WebDriverAgent.
APPIUM_TIMEOUT = 180
APPIUM_REQUIRED_DRIVERS: dict[str, tuple[str, str]] = {
    "android": ("uiautomator2", 'appium driver install "uiautomator2@^10"'),
    "ios": ("xcuitest", 'appium driver install "xcuitest@^13"'),
}


def appium_server_url(address: str | None) -> str:
    if not address:
        return APPIUM_DEFAULT_URL
    if address.startswith(("http://", "https://")):
        return address.rstrip("/")
    return f"http://{with_port(address, APPIUM_DEFAULT_PORT)}"


def appium_reachable(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/status", timeout=5) as response:
            return response.status == 200
    except OSError:
        return False


def ios_discovery_server_url(appium: str | None = None) -> str | None:
    if env_url := os.environ.get("IOS_DISCOVERY_URL"):
        if env_url.startswith(("http://", "https://")):
            return env_url.rstrip("/")
        return f"http://{with_port(env_url, IOS_DISCOVERY_DEFAULT_PORT)}"
    raw_appium = appium or os.environ.get("APPIUM_URL")
    if raw_appium:
        host = urllib.parse.urlsplit(appium_server_url(raw_appium)).hostname
        if host:
            return f"http://{host}:{IOS_DISCOVERY_DEFAULT_PORT}"
    return None


def installed_appium_drivers(appium: str | None = None) -> list[str] | None:
    local = detect_installed_appium_drivers()
    if local is not None:
        return local
    url = ios_discovery_server_url(appium)
    if not url:
        return None
    try:
        with urllib.request.urlopen(f"{url.rstrip('/')}/health", timeout=2.0) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
    except (OSError, ValueError, http.client.HTTPException):
        return None
    drivers = data.get("appium_drivers") if isinstance(data, dict) else None
    return [str(d) for d in drivers] if isinstance(drivers, list) else None


def verify_appium_ready(appium_url: str, platforms: Iterable[str] = (), *, appium: str | None = None) -> None:
    if not appium_reachable(appium_url):
        raise RuntimeError(f"Appium not reachable at {appium_url}/status (start host services with `.devcontainer/host-services.sh start` on the host, or pass --appium <ip>[:<port>])")
    drivers = installed_appium_drivers(appium)
    if drivers is None:
        return
    installed = {d.lower() for d in drivers}
    for plat in dict.fromkeys(platforms):
        req = APPIUM_REQUIRED_DRIVERS.get(plat)
        if req and req[0] not in installed:
            raise RuntimeError(f"Missing Appium '{req[0]}' driver for {plat} (installed: {', '.join(drivers) or 'none'}). Run on the host: `{req[1]} && .devcontainer/host-services.sh restart`")


def missing_appium_driver_hint(platform: str, message: str) -> str | None:
    lower = message.lower()
    if "could not find a driver for automationname" not in lower and "no driver found" not in lower:
        return None
    name, install = APPIUM_REQUIRED_DRIVERS[platform]
    return f"Appium is missing the '{name}' driver. Run on the host: `{install} && .devcontainer/host-services.sh restart`"


def _format_appium_session_error(device: Device, msg: str) -> str:
    if hint := missing_appium_driver_hint(device.platform, msg):
        return f"{device.id}: {hint}"
    lower = msg.lower()
    if device.platform == "ios" and device.kind == "device":
        if not device.team_id and not device.configured:
            return f"Appium could not provision WebDriverAgent for physical iOS device {device.id}: no Apple Development Team ID detected. Sign in under Xcode -> Settings -> Accounts on macOS or pass --team-id <TEAM_ID>."
        if "device is locked" in lower or "locked" in lower:
            return f"Appium could not launch WebDriverAgent on {device.id}: device screen is locked. Unlock the iOS device and retry."
        if "untrusted developer" in lower or "not been explicitly trusted" in lower:
            return f"Appium could not launch WebDriverAgent on {device.id}: developer certificate is untrusted on the device. Open Settings -> General -> VPN & Device Management on the device and trust your Apple Development profile."
        if "developer mode" in lower:
            return f"Appium could not launch WebDriverAgent on {device.id}: Developer Mode is not enabled. Enable Settings -> Privacy & Security -> Developer Mode on the device."
        if "xcodebuild failed with code 65" in lower:
            return f"Appium could not start session for {device.id}: {msg} (check the host Xcode build output in `${{TMPDIR:-/tmp}}/frooky/appium.log` on macOS)"
    return f"Appium could not start session for {device.id}: {msg}"


def _version_tuple(version: str) -> tuple[int, ...] | None:
    parts = re.findall(r"\d+", version)
    return tuple(int(p) for p in parts) if parts else None


def ios_wda_platform_version(device: Device) -> str | None:
    if device.platform != "ios" or device.kind != "device":
        return None
    os_ver = _version_tuple(device.os_version)
    sdk_ver = _version_tuple(device.sdk_version)
    if os_ver and sdk_ver and os_ver > sdk_ver:
        return device.sdk_version
    return None


def ios_wda_bundle_id(team_id: str) -> str:
    return os.environ.get("IOS_WDA_BUNDLE_ID") or f"frooky.{team_id.lower()}.WebDriverAgentRunner"


def appium_options(
    platform: str,
    *,
    udid: str | None = None,
    team_id: str | None = None,
    wda_bundle_id: str | None = None,
    wda_platform_version: str | None = None,
    new_command_timeout: int,
) -> AppiumOptions:
    from appium.options.android import UiAutomator2Options
    from appium.options.ios import XCUITestOptions

    options = XCUITestOptions() if platform == "ios" else UiAutomator2Options()
    options.no_reset = True
    options.new_command_timeout = new_command_timeout
    # The callers start the app themselves.
    options.set_capability("appium:autoLaunch", False)
    if udid:
        options.udid = udid
    if platform == "ios":
        if team_id:
            options.set_capability("appium:xcodeOrgId", team_id)
            options.set_capability("appium:xcodeSigningId", "Apple Development")
        if wda_bundle_id:
            options.set_capability("appium:updatedWDABundleId", wda_bundle_id)
            options.set_capability("appium:allowProvisioningDeviceRegistration", True)
        if wda_platform_version:
            options.set_capability("appium:platformVersion", wda_platform_version)
    return options


def _device_appium_options(device: Device) -> AppiumOptions:
    wda_team_id = device.team_id if device.platform == "ios" and device.kind == "device" else None
    options = appium_options(
        device.platform,
        udid=device.appium_udid or (device.id if device.platform == "android" else None),
        team_id=device.team_id,
        wda_bundle_id=ios_wda_bundle_id(wda_team_id) if wda_team_id else None,
        wda_platform_version=ios_wda_platform_version(device),
        new_command_timeout=120,
    )
    if wda_team_id:
        options.set_capability("appium:showXcodeLog", True)
    return options


def appium_restart_app(appium_url: str, device: Device, bundle_id: str, retries: int = 2) -> None:
    # Imported here because most commands of devices.py don't need Appium.
    from appium import webdriver
    from appium.webdriver.client_config import AppiumClientConfig
    from selenium.common.exceptions import WebDriverException
    from urllib3.exceptions import HTTPError

    config = AppiumClientConfig(remote_server_addr=appium_url, timeout=APPIUM_TIMEOUT)
    try:
        driver = webdriver.Remote(options=_device_appium_options(device), client_config=config)
    except (WebDriverException, HTTPError) as err:
        raise RuntimeError(_format_appium_session_error(device, getattr(err, "msg", None) or str(err))) from err

    try:
        _restart_app(driver, device, bundle_id, retries)
    except HTTPError as err:
        raise RuntimeError(f"Appium at {appium_url} stopped answering while restarting {bundle_id} on {device.id}: {err}") from err
    finally:
        with contextlib.suppress(WebDriverException, HTTPError):
            driver.quit()


def ios_target_bundle_ids(extra: Iterable[str | None] = ()) -> list[str]:
    bundles = [package_id(app) for app in target_apps("ios")]
    bundles.extend(b for b in extra if b)
    return list(dict.fromkeys(bundles))


def _ios_active_bundle_id(driver: WebDriver) -> str | None:
    from selenium.common.exceptions import WebDriverException

    try:
        info = driver.execute_script("mobile: activeAppInfo")
    except WebDriverException:
        return None
    return info.get("bundleId") if isinstance(info, dict) else None


def _wait_for_ios_active_bundle(driver: WebDriver, bundle_id: str, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        active = _ios_active_bundle_id(driver)
        if active is None or active == bundle_id:
            return True
        time.sleep(0.25)
    return False


def _restart_app(driver: WebDriver, device: Device, bundle_id: str, retries: int) -> None:
    from selenium.common.exceptions import WebDriverException

    gadget_target = device.frida_target or "Gadget"
    last_error = ""
    for _attempt in range(1, max(1, retries) + 1):
        bundles_to_stop = [bundle_id]
        if device.platform == "ios":
            active = _ios_active_bundle_id(driver)
            extra_active = active if active and active.endswith(".frooky.target.app") else None
            bundles_to_stop = ios_target_bundle_ids([device.bundle_id, bundle_id, extra_active])
        for candidate in bundles_to_stop:
            # Not every target app is installed on every device.
            with contextlib.suppress(WebDriverException):
                driver.terminate_app(candidate)

        if device.frida_mode == "gadget" and device.frida_host and not wait_for_tcp_closed(device.frida_host):
            last_error = f"Frida Gadget port {device.frida_host} stayed open after terminating {', '.join(bundles_to_stop)}"
            continue

        try:
            driver.activate_app(bundle_id)
        except WebDriverException as err:
            last_error = f"Appium could not activate {bundle_id} on {device.id}: {err.msg}"
            continue

        if device.platform == "ios" and not _wait_for_ios_active_bundle(driver, bundle_id):
            last_error = f"{bundle_id} did not become the active foreground app on {device.id}"
            continue

        if device.frida_mode == "gadget" and device.frida_host:
            if not wait_for_frida_gadget(device.frida_host, target=gadget_target, timeout=GADGET_PORT_TIMEOUT):
                last_error = f"Frida Gadget ({gadget_target}) did not respond on {device.frida_host} within {GADGET_PORT_TIMEOUT}s after launching {bundle_id}"
                continue
            if device.platform == "ios":
                active_after = _ios_active_bundle_id(driver)
                if active_after is not None and active_after != bundle_id:
                    last_error = f"Expected {bundle_id} in foreground on {device.id}, found {active_after}"
                    continue
                on_device_id = frida_gadget_bundle_id(device.frida_host, target=gadget_target)
                if on_device_id != bundle_id:
                    last_error = f"On-device Gadget bundle ID mismatch on {device.id}: expected {bundle_id}, got {on_device_id}"
                    continue

        return
    raise RuntimeError(last_error or f"Failed to restart {bundle_id} on {device.id}")
