from __future__ import annotations

from pathlib import Path

import pytest

EXAMPLES = Path(__file__).parents[4] / "docs" / "examples" / "ios"
TARGET_APP = "value-passing"
STRIPPED_APP = "value-passing-release"
# Its offset fits one build of the app only (update-native-offsets skill).
BUILD_SPECIFIC = {"04_offsets.yaml"}

# Examples that intentionally demonstrate skipped declarations with wrong parameter counts.
EXPECTED_SKIPPED = {
    ("objc/02_parameters_and_return_values/01_named_parameters.yaml", "-[MastgObjcTest receiveURL:]"),
    ("swift/02_parameters_and_return_values/01_named_parameters.yaml", "Foundation.TimeZone.init(identifier:)"),
}


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestIosExamples:
    def test_ios_examples_resolve(self, check_example_configs):
        paths = [
            EXAMPLES / "objc" / "api_examples.yaml",
            EXAMPLES / "swift" / "api_examples.yaml",
            EXAMPLES / "native" / "api_examples.yaml",
            *sorted(EXAMPLES.glob("objc/0[1-7]_*/*.yaml")),
            *sorted(EXAMPLES.glob("objc/09_custom_scripts/*.yaml")),
            *sorted(EXAMPLES.glob("objc/10_set_values/*.yaml")),
            *sorted(EXAMPLES.glob("native/0[1-7]_*/*.yaml")),
            *sorted(EXAMPLES.glob("swift/0[1-7]_*/*.yaml")),
        ]
        checked = check_example_configs(paths, TARGET_APP, base_dir=EXAMPLES)

        not_found = {(item["config"], item["target"]) for item in checked if item["state"] == "notFound"}
        assert not_found == EXPECTED_SKIPPED
        unexpected_waiting = [(item["config"], item["target"]) for item in checked if item["state"] == "waiting"]
        assert unexpected_waiting == []

    def test_stripped_app_examples_resolve(self, check_example_configs):
        paths = [path for path in sorted(EXAMPLES.glob("swift/08_stripped_apps/*.yaml")) if path.name not in BUILD_SPECIFIC]
        checked = check_example_configs(paths, STRIPPED_APP, base_dir=EXAMPLES)

        unresolved = [(item["config"], item["target"], item["state"]) for item in checked if item["state"] in ("notFound", "waiting")]
        assert unresolved == []
