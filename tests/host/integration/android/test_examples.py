from __future__ import annotations

from pathlib import Path

import pytest

EXAMPLES = Path(__file__).parents[4] / "docs" / "examples" / "android"
JAVA_APP = "value-passing-java"
NATIVE_APP = "value-passing-native"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestAndroidExamples:
    def test_java_examples_resolve(self, check_example_configs):
        paths = [
            EXAMPLES / "java" / "api_examples.yaml",
            *sorted(EXAMPLES.glob("java/0[1-8]_*/*.yaml")),
            *sorted(EXAMPLES.glob("java/99_torture/*.yaml")),
        ]
        checked = check_example_configs(paths, JAVA_APP, base_dir=EXAMPLES)

        not_found = [(item["config"], item["target"]) for item in checked if item["state"] == "notFound"]
        assert not_found == []
        assert any(item["state"] == "resolved" for item in checked)

    def test_native_examples_resolve(self, check_example_configs, frida_device):
        is_x86_64 = frida_device.query_system_parameters().get("arch") == "x64"
        topic_paths = [path for path in sorted(EXAMPLES.glob("native/0[1-8]_*/*.yaml")) if is_x86_64 or path.name != "02_hook_by_offset.yaml"]
        paths = [
            EXAMPLES / "native" / "api_examples.yaml",
            *topic_paths,
            *sorted(EXAMPLES.glob("native/99_torture/*.yaml")),
        ]
        # Tap Start once before attaching so JNI_OnLoad maps libreceive*.so into the process.
        checked = check_example_configs(paths, NATIVE_APP, base_dir=EXAMPLES, press_start_before=True)

        not_found = [(item["config"], item["target"]) for item in checked if item["state"] == "notFound"]
        assert not_found == []
        topic_unresolved = [(item["config"], item["target"], item["state"]) for item in checked if item["config"].startswith("native/0") and not item["config"].startswith("native/08_") and item["state"] != "resolved"]
        assert topic_unresolved == []
