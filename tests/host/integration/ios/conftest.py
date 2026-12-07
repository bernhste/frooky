"""The iOS integration tests (beta) need a Mac with a booted iOS Simulator, an iOS device in IOS_FRIDA_DEVICE,
or a network Frida Gadget in IOS_FRIDA_HOST, with the target app installed and Appium's XCUITest driver."""

import os
import sys

import pytest


@pytest.fixture(autouse=True)
def ios_host():
    if sys.platform != "darwin" and not os.environ.get("IOS_FRIDA_DEVICE") and not os.environ.get("IOS_FRIDA_HOST"):
        pytest.skip("iOS integration tests need a Mac with a booted iOS Simulator, IOS_FRIDA_DEVICE, or IOS_FRIDA_HOST")
