import json
from pathlib import Path

import pytest

from textgenhub import storage


@pytest.fixture
def inventory(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    root = tmp_path / "profiles"
    active = root / "active"
    cache = active / "Default" / "Cache"
    cache.mkdir(parents=True)
    (cache / "file").write_bytes(b"cache")
    sessions = state / "sessions.json"
    data = {"sessions": [{"index": 0, "id": "active", "debugPort": 65530,
                           "userDataDir": str(active)}], "metadata": {}}
    sessions.write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", str(sessions))
    monkeypatch.setenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", str(root))
    monkeypatch.setenv("TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES", "0")
    monkeypatch.delenv("TEXTGENHUB_CONVERSATIONS", raising=False)
    monkeypatch.delenv("TEXTGENHUB_GEMINI_CONVERSATIONS", raising=False)
    monkeypatch.setattr(storage, "_process_profile_matches", lambda _: {
        "available": True, "matching_count": 0, "unknown_count": 0,
    })
    return state, root, active, sessions, data


def retired(root, name, port):
    path = root / name
    path.mkdir()
    return {
        "session": {"index": 0, "id": name, "debugPort": port, "userDataDir": str(path)},
        "retiredAt": "2020-01-01T00:00:00Z",
        "retentionEligibleAt": "2020-02-01T00:00:00Z",
        "retirementJournalId": "journal-" + name,
        "retirementJournalState": "committed",
    }


def test_incomplete_profile_blocks_its_complete_cache(inventory, monkeypatch):
    _, _, active, _, _ = inventory
    private = active / "private"
    private.mkdir()
    original = storage.os.scandir

    def scan(path):
        if Path(path) == private:
            raise PermissionError("denied")
        return original(path)

    monkeypatch.setattr(storage.os, "scandir", scan)
    manifest = storage.inspect_storage(cleanup_plan=True)
    candidate = manifest["cache_cleanup_candidates"][0]
    assert candidate["complete"]
    assert not candidate["profile_inventory_complete"]
    assert not candidate["eligible"]
    assert "profile_size_incomplete_or_reparse" in candidate["exclusion_reasons"]


def test_retired_reference_status_and_no_profile_deletion(inventory):
    state, root, _, sessions, data = inventory
    data["metadata"]["retiredSessions"] = [
        retired(root, "referenced", 61001), retired(root, "unreferenced", 61002),
        retired(root, "ambiguous", 61003),
    ]
    data["metadata"]["retiredSessions"][2]["retirementJournalState"] = "pending"
    (state / "gemini-conversations.json").write_text(json.dumps({
        "conversations": {"h": {"session": 0, "sessionId": "referenced"}},
    }), encoding="utf-8")
    sessions.write_text(json.dumps(data), encoding="utf-8")
    manifest = storage.inspect_storage(cleanup_plan=True)
    reports = {e["session_id"]: e for e in manifest["entries"] if "reference_status" in e}
    assert {name: row["reference_status"] for name, row in reports.items()} == {
        "referenced": "referenced", "unreferenced": "unreferenced", "ambiguous": "ambiguous",
    }
    assert not any(row["eligible"] for row in reports.values())
    assert manifest["summary"]["eligible_cache_targets"] == 0
    assert "retirement_metadata_ambiguous" in manifest["registry"]["errors"]


def test_legacy_or_corrupt_conversation_registry_never_proves_unreferenced(inventory):
    state, root, _, sessions, data = inventory
    data["metadata"]["retiredSessions"] = [retired(root, "old", 61001)]
    sessions.write_text(json.dumps(data), encoding="utf-8")
    file = state / "conversations.json"
    for content in ('{"conversations":{"h":{"session":0}}}', '{bad json'):
        file.write_text(content, encoding="utf-8")
        manifest = storage.inspect_storage(cleanup_plan=True)
        report = next(e for e in manifest["entries"] if e.get("session_id") == "old"
                      and "reference_status" in e)
        assert report["reference_status"] == "ambiguous"
        assert not report["eligible"]
        assert manifest["summary"]["eligible_cache_targets"] == 0


@pytest.mark.parametrize("metadata", [None, [], {"retiredSessions": {}},
                                      {"retiredSessionAliases": []}])
def test_malformed_retirement_metadata_fails_closed(inventory, metadata):
    _, _, _, sessions, data = inventory
    data["metadata"] = metadata
    sessions.write_text(json.dumps(data), encoding="utf-8")
    manifest = storage.inspect_storage(cleanup_plan=True)
    assert not manifest["registry"]["valid"]
    assert manifest["summary"]["eligible_cache_targets"] == 0


def test_active_retired_profile_collision_blocks_cleanup(inventory):
    _, _, active, sessions, data = inventory
    data["metadata"]["retiredSessions"] = [{
        "session": {"index": 0, "id": "old", "debugPort": 61001, "userDataDir": str(active)},
    }]
    sessions.write_text(json.dumps(data), encoding="utf-8")
    manifest = storage.inspect_storage(cleanup_plan=True)
    assert "duplicate_profile_path" in manifest["registry"]["errors"]
    assert manifest["summary"]["eligible_cache_targets"] == 0


@pytest.mark.parametrize("index,valid", [(None, True), (False, False), ("0", False), (-1, False), (1.5, False)])
def test_explicit_indexless_registry(inventory, index, valid):
    _, _, _, sessions, data = inventory
    data["sessions"][0]["index"] = index
    sessions.write_text(json.dumps(data), encoding="utf-8")
    _, errors = storage._registry()
    assert ("invalid_session_index" not in errors) == valid


def test_legacy_missing_index_is_valid(inventory):
    _, _, _, sessions, data = inventory
    del data["sessions"][0]["index"]
    sessions.write_text(json.dumps(data), encoding="utf-8")
    assert storage._registry()[1] == []


@pytest.mark.parametrize("index", [-1, "2", True, 1.5, {}, []])
def test_malformed_index_is_invalid(inventory, index):
    _, _, _, sessions, data = inventory
    data["sessions"][0]["index"] = index
    sessions.write_text(json.dumps(data), encoding="utf-8")
    assert "invalid_session_index" in storage._registry()[1]
