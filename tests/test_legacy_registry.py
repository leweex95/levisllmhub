import json
from pathlib import Path

from textgenhub import storage


def test_production_shape_is_reportable_but_never_cleanup_eligible(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    root = tmp_path / "profiles"
    root.mkdir()
    # Synthetic identities preserve the observed shape without production paths.
    rows = []
    for i, index in enumerate([0, 2, 3, 4, 1, 10, 5, 6, 7, None]):
        name = "translation-session-delivery" if index is None else f"chatgpt-session-{i}"
        profile = root / name
        (profile / "Default" / "Cache").mkdir(parents=True)
        rows.append({"index": index, "id": name, "debugPort": [9222, 9223, 9222, 9223, 9222, 9224, 9225, 9226, 9227, 9228][i],
                     "userDataDir": str(profile)})
    registry = state / "sessions.json"
    original = json.dumps({"sessions": rows, "metadata": {}})
    registry.write_text(original, encoding="utf-8")
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", str(registry))
    monkeypatch.setenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", str(root))
    result = storage.cleanup_storage(apply=False)
    assert "duplicate_debug_port" in result["registry"]["operational_issues"]
    assert "invalid_session_index" not in result["registry"]["operational_issues"]
    assert result["summary"]["eligible_cache_targets"] == 0
    assert registry.read_text(encoding="utf-8") == original
    assert all((Path(row["userDataDir"]) / "Default" / "Cache").exists() for row in rows)


def test_scan_reports_relative_permission_failure(tmp_path, monkeypatch):
    root = tmp_path / "profile"
    blocked = root / "Default" / "private"
    blocked.mkdir(parents=True)
    scandir = storage.os.scandir

    def scan(path):
        if Path(path) == blocked:
            raise PermissionError("denied")
        return scandir(path)

    monkeypatch.setattr(storage.os, "scandir", scan)
    result = storage._scan_tree(root)
    assert not result["complete"]
    assert {"path": str(Path("Default") / "private"), "category": "access_denied"} in result["issues"]
