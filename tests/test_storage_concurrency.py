"""Adversarial storage coordination tests using isolated temporary roots."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from textgenhub import storage


@pytest.fixture
def roots(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    root = tmp_path / "profiles"
    cache = root / "session-0" / "Default" / "Cache"
    cache.mkdir(parents=True)
    (cache / "data").write_bytes(b"cache")
    sessions = state / "sessions.json"
    sessions.write_text(json.dumps({"sessions": [{
        "index": 0, "id": "session-0", "debugPort": 45679,
        "userDataDir": str(cache.parents[1]),
    }], "metadata": {}}), encoding="utf-8")
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", str(sessions))
    monkeypatch.setenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", str(root))
    monkeypatch.setenv("TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES", "0")
    monkeypatch.setattr(storage, "_process_profile_matches", lambda _: {
        "available": True, "matching_count": 0, "unknown_count": 0,
    })
    return state, cache, sessions


def test_generation_in_separate_process_blocks_apply(roots):
    state, cache, _ = roots
    program = """
from textgenhub.storage import generation_storage
with generation_storage("test"):
    print("ready", flush=True)
    input()
"""
    child = subprocess.Popen([sys.executable, "-c", program], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        assert child.stdout.readline().strip() == "ready"
        assert list(state.glob("generation.*.lock"))
        result = storage.cleanup_storage(apply=True)
        assert not result["applied"]
        assert "active_or_unresolved_lock" in result["apply_blocked_reasons"]
        assert cache.exists()
    finally:
        _, error = child.communicate("\n", timeout=15)
    assert child.returncode == 0, error
    assert not list(state.glob("generation.*.lock"))


def test_marker_published_between_generation_checks(roots, monkeypatch):
    state, _, _ = roots
    marker = state / ".textgenhub-storage-maintenance.lock"
    write = storage._write_lock

    def competing_maintenance(path, record, **kwargs):
        identity = write(path, record, **kwargs)
        if path.name.startswith("generation."):
            marker.write_text('{"operation_id":"other"}', encoding="utf-8")
        return identity

    monkeypatch.setattr(storage, "_write_lock", competing_maintenance)
    with pytest.raises(RuntimeError, match="maintenance"):
        with storage.generation_storage("test"):
            pytest.fail("generation entered during maintenance")
    assert not list(state.glob("generation.*.lock"))
    assert marker.exists()


@pytest.mark.parametrize("change", ["lock", "process", "registry", "budget", "marker"])
def test_delete_revalidates_each_target_after_plan(roots, monkeypatch, change):
    state, cache, sessions = roots
    plan = storage.inspect_storage(cleanup_plan=True)
    marker = state / ".textgenhub-storage-maintenance.lock"
    marker.write_text('{"operation_id":"mine"}', encoding="utf-8")
    if change == "lock":
        (state / "late.lock").write_text("active", encoding="utf-8")
    elif change == "process":
        monkeypatch.setattr(storage, "_process_profile_matches", lambda _: {
            "available": True, "matching_count": 1, "unknown_count": 0,
        })
    elif change == "registry":
        sessions.write_text('{"sessions":[],"metadata":{}}', encoding="utf-8")
    elif change == "budget":
        monkeypatch.setenv("TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES", "999999999")
    else:
        marker.write_text('{"operation_id":"other"}', encoding="utf-8")
    result = storage._delete_cache_targets(plan, "mine")
    assert result["deleted_targets"] == 0
    assert result["target_errors"] == 1
    assert (cache / "data").exists()


def test_nested_generation_keeps_single_lock(roots):
    state, _, _ = roots
    with storage.generation_storage("outer"):
        with storage.generation_storage("inner"):
            assert len(list(state.glob("generation.*.lock"))) == 1
    assert not list(state.glob("generation.*.lock"))


def test_existing_marker_blocks_generation_without_leaking_lock(roots):
    state, _, _ = roots
    (state / ".textgenhub-storage-maintenance.lock").write_text("{}", encoding="utf-8")
    with pytest.raises(RuntimeError, match="maintenance"):
        with storage.generation_storage("test"):
            pytest.fail("generation entered during maintenance")
    assert not list(state.glob("generation.*.lock"))


def test_malformed_marker_never_treated_as_ignored(roots):
    state, _, _ = roots
    (state / ".textgenhub-storage-maintenance.lock").write_text("{}", encoding="utf-8")
    result = storage.inspect_storage(cleanup_plan=True)
    assert "maintenance_lock_present" in result["quiescence"]["reasons"]
