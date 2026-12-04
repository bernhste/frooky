"""The iOS integration tests (beta) need a Mac with a booted iOS Simulator, or an iOS device in IOS_FRIDA_DEVICE, with
the target app installed and Appium's XCUITest driver."""

import os
import sys

import pytest


@pytest.fixture(autouse=True)
def ios_host():
    if sys.platform != "darwin" and not os.environ.get("IOS_FRIDA_DEVICE"):
        pytest.skip("iOS integration tests need a Mac with a booted iOS Simulator, or IOS_FRIDA_DEVICE")
