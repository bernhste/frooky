import pytest

TARGET_APP = "value-passing"


def _hook_file(path, selector):
    path.write_text(f'hookCollections:\n  - objcClass: MastgObjcTest\n    hooks: ["{selector}"]\n', encoding="utf8")
    return path


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestHookFiles:
    # The app must not have created a NativeCallback yet, so this can't be an agent test.
    def test_several_hook_files_with_objc_hooks_record_their_events(self, run_frooky, find_matched_events, tmp_path):
        run_frooky([_hook_file(tmp_path / "string.yaml", "-receiveString:"), _hook_file(tmp_path / "int.yaml", "-receiveInt:")], TARGET_APP)

        assert find_matched_events({"objcClass": "MastgObjcTest", "method": "receiveString:"})
        assert find_matched_events({"objcClass": "MastgObjcTest", "method": "receiveInt:"})
