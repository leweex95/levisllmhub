import json
import os
import socket
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from textgenhub import storage


@pytest.fixture
def storage_layout(tmp_path, monkeypatch):
    state = tmp_path / "state"
    profiles = tmp_path / "profiles"
    profile = profiles / "session-0"
    cache = profile / "Default" / "Cache"
    cache.mkdir(parents=True)
    (cache / "data.bin").write_bytes(b"discardable cache bytes")
    (profile / "Default" / "Extensions").mkdir()
    (profile / "Default" / "Extensions" / "keep.bin").write_bytes(b"extension")
    (profile / "Default" / "OptGuideOnDeviceModel").mkdir()
    (profile / "Default" / "OptGuideOnDeviceModel" / "model.bin").write_bytes(b"model")
    state.mkdir()
    sessions = state / "sessions.json"
    sessions.write_text(json.dumps({"sessions": [{
        "index": 0, "id": "session-0", "debugPort": _unused_port(),
        "userDataDir": str(profile),
    }], "metadata": {}}), encoding="utf-8")
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", str(sessions))
    monkeypatch.setenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", str(profiles))
    monkeypatch.setenv("TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES", "0")
    monkeypatch.setenv("TEXTGENHUB_STORAGE_MIN_FREE_BYTES", "0")
    monkeypatch.setattr(storage, "_process_profile_matches", lambda _: {
        "available": True, "matching_count": 0, "unknown_count": 0,
    })
    return state, profiles, profile, cache, sessions


def _unused_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def test_inspect_and_dry_run_never_delete_protected_profile_data(storage_layout):
    _, _, profile, cache, _ = storage_layout
    manifest = storage.cleanup_storage(apply=False)
    assert manifest["mode"] == "dry-run"
    candidate = next(item for item in manifest["cache_cleanup_candidates"]
                     if Path(item["path"]) == cache)
    assert candidate["selected_by_cache_budget"] is True
    assert candidate["eligible"] is True
    assert (cache / "data.bin").exists()
    assert (profile / "Default" / "Extensions" / "keep.bin").exists()
    assert (profile / "Default" / "OptGuideOnDeviceModel" / "model.bin").exists()


def test_incomplete_allocated_size_inventory_blocks_cache_cleanup(storage_layout, monkeypatch):
    _, _, _, cache, _ = storage_layout
    monkeypatch.setattr(storage, "_allocated_file_size", lambda *_: None)
    manifest = storage.cleanup_storage(apply=False)
    candidate = next(item for item in manifest["cache_cleanup_candidates"]
                     if Path(item["path"]) == cache)
    assert candidate["selected_by_cache_budget"] is True
    assert candidate["eligible"] is False
    assert candidate["allocated_size_complete"] is False
    assert manifest["summary"]["eligible_cache_targets"] == 0
    assert (cache / "data.bin").exists()


def test_apply_removes_only_allowlisted_cache_targets(storage_layout, monkeypatch):
    _, _, profile, cache, _ = storage_layout
    monkeypatch.setattr(storage, "_current_process_start", lambda _pid: 123456)
    result = storage.cleanup_storage(apply=True)
    assert result["applied"] is True
    assert result["cleanup_result"]["deleted_targets"] == 1
    assert not cache.exists()
    assert (profile / "Default" / "Extensions" / "keep.bin").exists()
    assert (profile / "Default" / "OptGuideOnDeviceModel" / "model.bin").exists()


def test_apply_is_blocked_by_session_lock(storage_layout, monkeypatch):
    state, _, _, cache, _ = storage_layout
    (state / "sessions.json.12345.lock").write_text("active", encoding="utf-8")
    monkeypatch.setattr(storage, "_current_process_start", lambda _pid: 123456)
    result = storage.cleanup_storage(apply=True)
    assert result["applied"] is False
    assert "active_or_unresolved_lock" in result["apply_blocked_reasons"]
    assert (cache / "data.bin").exists()


def test_apply_is_blocked_by_a_matching_browser_process(storage_layout, monkeypatch):
    _, _, _, cache, _ = storage_layout
    monkeypatch.setattr(storage, "_process_profile_matches", lambda _: {
        "available": True, "matching_count": 1, "unknown_count": 0,
    })
    monkeypatch.setattr(storage, "_current_process_start", lambda _pid: 123456)
    result = storage.cleanup_storage(apply=True)
    assert result["applied"] is False
    assert "browser_process_active_or_unverifiable" in result["apply_blocked_reasons"]
    assert (cache / "data.bin").exists()


def test_recovers_only_a_provably_dead_maintenance_owner(storage_layout, monkeypatch):
    state, _, _, cache, _ = storage_layout
    marker = state / ".textgenhub-storage-maintenance.lock"
    marker.write_text(json.dumps({
        "schema_version": 1, "operation": "cache_cleanup", "operation_id": "stale-op",
        "pid": 987654, "process_started_ms": 1000, "phase": "applying",
    }), encoding="utf-8")
    monkeypatch.setattr(storage, "_current_process_start",
                        lambda pid: -1 if pid == 987654 else 123456)
    result = storage.cleanup_storage(apply=True)
    assert result["applied"] is True
    assert not cache.exists()
    archives = list(state.glob(".textgenhub-storage-maintenance.lock.recovered.*.json"))
    assert len(archives) == 1
    assert json.loads(archives[0].read_text(encoding="utf-8"))["operation_id"] == "stale-op"


def test_duplicate_registry_ports_block_cleanup(storage_layout):
    _, _, _, cache, sessions = storage_layout
    data = json.loads(sessions.read_text(encoding="utf-8"))
    data["sessions"].append({
        "index": 1, "id": "ambiguous", "debugPort": data["sessions"][0]["debugPort"],
        "userDataDir": str(cache.parents[1] / "other"),
    })
    sessions.write_text(json.dumps(data), encoding="utf-8")
    manifest = storage.inspect_storage(cleanup_plan=True)
    assert "duplicate_debug_port" in manifest["registry"]["errors"]
    assert manifest["summary"]["eligible_cache_targets"] == 0
    assert (cache / "data.bin").exists()


@pytest.mark.skipif(os.name != "nt", reason="Windows allocated-size API")
def test_windows_allocated_size_reports_file_allocation(storage_layout):
    _, _, _, cache, _ = storage_layout
    file = cache / "data.bin"
    allocated = storage._allocated_file_size(file, file.stat())
    assert isinstance(allocated, int)
    assert allocated >= 0


def test_generation_accounting_serializes_concurrent_updates(tmp_path, monkeypatch):
    state = tmp_path / "concurrent-state"
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", str(state / "sessions.json"))
    calls = 16
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(
            lambda index: storage._record_generation(
                f"provider-{index % 2}", index % 2 == 0, 1000 + index, index == 0,
            ),
            range(calls),
        ))
    usage = json.loads((state / "storage-usage.json").read_text(encoding="utf-8"))
    assert sum(item["calls"] for item in usage["providers"].values()) == calls
    assert sum(item["succeeded"] for item in usage["providers"].values()) == calls // 2
    assert all("prompt" not in item for item in usage["providers"].values())
