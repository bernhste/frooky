import os
import subprocess

import pytest

TARGET_APP = "value_passing.frooky.target.app"
HOOKS = 'hookCollections:\n  - objcClass: MastgObjcTest\n    hooks: ["-receiveInt:"]\n'
# Calls exit() on the main thread through the app's import, as code of the app does.
END_APP = """
setTimeout(() => {
  const { slot } = Process.mainModule.enumerateImports().find(({ name }) => name === 'exit');
  ObjC.schedule(ObjC.mainQueue, () => new NativeFunction(slot.readPointer(), 'void', ['int'])(3));
}, 1000);
"""
ON_DEVICE = bool(os.environ.get("IOS_FRIDA_DEVICE") or os.environ.get("IOS_FRIDA_HOST")) and not os.environ.get("IOS_IS_SIMULATOR")


@pytest.mark.skipif(ON_DEVICE, reason="the app's device build doesn't import exit(); src/ios/iosSelfTermination.test.ts tests a device")
@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestSelfTermination:
    def test_an_app_that_ends_itself_is_reported_with_its_call(self, app_session, frooky_device_args, frooky_attach_args, tmp_path):
        _, pid = app_session(TARGET_APP)
        (tmp_path / "hooks.yaml").write_text(HOOKS, encoding="utf8")
        (tmp_path / "end_app.js").write_text(END_APP, encoding="utf8")

        command = ["frooky", *frooky_device_args, *frooky_attach_args(pid), "-v", "-l", "end_app.js", "-o", "output.json", "hooks.yaml"]
        output = subprocess.run(command, cwd=tmp_path, capture_output=True, text=True, timeout=60, check=False).stdout

        assert "The app tries to end itself: exit(3)" in output, output
        assert "Session detached" in output, output
