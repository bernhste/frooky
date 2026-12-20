"""Answers the Appium calls of devices.py and the integration tests with a WebDriverAgent that already runs on an iOS device."""

from __future__ import annotations

import http.client
import json
import re
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

# Longer than WebDriverAgent needs to launch an app on a slow device.
WDA_TIMEOUT = 90


def _error(status: int, error: str, message: str) -> tuple[int, dict[str, Any]]:
    return status, {"value": {"error": error, "message": message, "stacktrace": ""}}


class _BridgeHandler(BaseHTTPRequestHandler):
    server: WdaBridge
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args: object) -> None:
        pass

    def _handle(self) -> None:
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        status, result = self._route(self.path, json.loads(raw) if raw else None)
        payload = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = do_POST = do_DELETE = _handle

    def _route(self, path: str, body: dict[str, Any] | None) -> tuple[int, Any]:
        if self.command == "POST" and path == "/session":
            # Appium's capabilities start and configure a WebDriverAgent; this one runs already.
            status, result = self._wda("POST", path, {"capabilities": {"alwaysMatch": {"shouldWaitForQuiescence": False}}})
            if status == 200:
                result = {"value": {"sessionId": result["value"]["sessionId"], "capabilities": {"platformName": "iOS", "automationName": "XCUITest"}}}
            return status, result

        session, _, call = path.removeprefix("/session/").partition("/")
        if app_call := re.fullmatch(r"appium/device/(terminate|activate)_app", call):
            return self._app(session, app_call[1], body or {})
        if call == "execute/sync":
            script = (body or {}).get("script")
            args = (body or {}).get("args") or [{}]
            if script == "mobile: activeAppInfo":
                return self._wda("GET", "/wda/activeAppInfo")
            if script in ("mobile: terminateApp", "mobile: activateApp"):
                return self._app(session, "terminate" if "terminate" in script else "activate", args[0])
            return _error(404, "unknown command", f"scripts/_wda_bridge.py doesn't support the script '{script}'")
        return self._wda(self.command, path, body)

    def _app(self, session: str, action: str, args: dict[str, Any]) -> tuple[int, Any]:
        return self._wda("POST", f"/session/{session}/wda/apps/{action}", {"bundleId": args.get("bundleId") or args.get("appId")})

    def _wda(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, Any]:
        url = self.server.wda_url
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(url + path, data=data, method=method, headers={"Content-Type": "application/json"})
        try:
            try:
                with urllib.request.urlopen(request, timeout=WDA_TIMEOUT) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as err:
                return err.code, json.loads(err.read())
        except (OSError, ValueError, http.client.HTTPException) as err:
            return _error(500, "unknown error", f"no valid answer from WebDriverAgent at {url}: {err}")


class WdaBridge(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, wda_url: str) -> None:
        super().__init__(("127.0.0.1", 0), _BridgeHandler)
        self.wda_url = wda_url
        self.url = f"http://127.0.0.1:{self.server_address[1]}"
        threading.Thread(target=self.serve_forever, daemon=True).start()
