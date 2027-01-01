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
    assert result["cleanup_result"]["deleted_targets"] == 2
    assert not cache.exists()
    assert (profile / "Default" / "Extensions" / "keep.bin").exists()
    assert not (profile / "Default" / "OptGuideOnDeviceModel").exists()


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


def _retired_fixture(state, profiles, sessions, *, age_days=8):
    from datetime import datetime, timezone, timedelta
    import uuid

    transaction = str(uuid.uuid4())
    profile = profiles / "retired"
    profile.mkdir()
    (profile / "data").write_bytes(b"retired")
    (profile / "Local State").write_text(json.dumps({"profile": {"info_cache": {"Default": {}}}}))
    now = datetime.now(timezone.utc)
    data = json.loads(sessions.read_text())
    record = {
        "session": {"index": 1, "id": "retired-id", "debugPort": _unused_port(),
                    "userDataDir": str(profile)},
        "retiredAt": (now - timedelta(days=age_days)).isoformat(),
        "retentionEligibleAt": (now - timedelta(days=age_days) + timedelta(days=7)).isoformat(),
        "retirementJournalId": transaction, "retirementJournalState": "committed",
    }
    data["metadata"]["retiredSessions"] = [record]
    sessions.write_text(json.dumps(data))
    journal = Path(str(sessions) + ".lifecycle." + transaction + ".json")
    journal.write_text(json.dumps({"schema_version": 2, "state": "committed",
        "operation": "session_reinitialization", "transaction_id": transaction,
        "previous_session_id": "retired-id", "previous_profile": str(profile),
        "previous_debug_port": record["session"]["debugPort"]}))
    return profile, journal


def test_retired_requires_retention_and_committed_evidence(storage_layout, monkeypatch):
    state, profiles, _, _, sessions = storage_layout
    profile, journal = _retired_fixture(state, profiles, sessions, age_days=6)
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    storage.cleanup_storage(apply=True)
    assert profile.exists()
    journal.unlink()
    assert not storage.inspect_storage()["lifecycle_cleanup_candidates"]


def test_retired_deletion_keeps_registry_and_blocks_references(storage_layout, monkeypatch):
    state, profiles, _, _, sessions = storage_layout
    profile, _ = _retired_fixture(state, profiles, sessions)
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    conversation = state / "conversations.json"
    conversation.write_text(json.dumps({"conversations": {
        "handle": {"session": 1, "sessionId": "retired-id"}}}))
    storage.cleanup_storage(apply=True)
    assert profile.exists()
    conversation.unlink()
    original = sessions.read_bytes()
    result = storage.cleanup_storage(apply=True)
    assert result["cleanup_result"]["target_errors"] == 0
    assert not profile.exists()
    assert sessions.read_bytes() == original  # Preserve identity and replay evidence.


def test_interrupted_deletion_revalidates_identity(storage_layout, monkeypatch):
    state, profiles, _, _, sessions = storage_layout
    profile, _ = _retired_fixture(state, profiles, sessions)
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    remove = storage._remove_retired_profile
    def denied(path, token):
        if path == profile:
            raise PermissionError("access denied")
        remove(path, token)
    monkeypatch.setattr(storage, "_remove_retired_profile", denied)
    result = storage.cleanup_storage(apply=True)
    assert result["cleanup_result"]["target_errors"] == 1
    journal = state / "storage-maintenance-journal.json"
    assert json.loads(journal.read_text())["state"] == "intent"
    monkeypatch.setattr(storage, "_remove_retired_profile", remove)
    storage.cleanup_storage(apply=True)
    assert not profile.exists()
    assert json.loads(journal.read_text())["state"] == "completed"


def test_low_space_trigger_does_not_apply_above_threshold(storage_layout, monkeypatch):
    from collections import namedtuple
    Usage = namedtuple("Usage", "total used free")
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: Usage(100, 50, 50))
    monkeypatch.setenv("TEXTGENHUB_STORAGE_MIN_FREE_BYTES", "50")
    assert storage.cleanup_storage(apply=True, if_low_space=True)["apply_blocked_reasons"] == [
        "space_threshold_not_crossed"]
    monkeypatch.setenv("TEXTGENHUB_STORAGE_MIN_FREE_BYTES", "51")
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    assert storage.cleanup_storage(apply=True, if_low_space=True)["applied"]


def test_interrupted_target_replacement_is_never_deleted(storage_layout, monkeypatch):
    state, profiles, _, _, sessions = storage_layout
    profile, _ = _retired_fixture(state, profiles, sessions)
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    remove = storage._remove_retired_profile
    def denied(path, token):
        if path == profile:
            raise PermissionError("access denied")
        remove(path, token)
    monkeypatch.setattr(storage, "_remove_retired_profile", denied)
    storage.cleanup_storage(apply=True)
    profile.rename(profiles / "original")
    profile.mkdir()
    (profile / "keep").write_text("replacement")
    monkeypatch.setattr(storage, "_remove_retired_profile", remove)
    result = storage.cleanup_storage(apply=True)
    assert result["cleanup_result"]["target_errors"] == 1
    assert (profile / "keep").exists()


def test_unresolved_lifecycle_blocks_all_cleanup(storage_layout, monkeypatch):
    state, _, _, cache, sessions = storage_layout
    Path(str(sessions) + ".lifecycle.pending.json").write_text(json.dumps({"state": "commit_prepared"}))
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    result = storage.cleanup_storage(apply=True)
    assert not result["applied"]
    assert cache.exists()


def test_only_verified_journal_temporary_files_are_reclaimed(storage_layout, monkeypatch):
    import uuid
    state, _, _, _, _ = storage_layout
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    journal = {"schema_version": 1, "state": "completed", "operation_id": "previous",
               "path": "previous-target", "kind": "profile_cache", "identity": [1, 2]}
    storage._maintenance_journal(journal)
    canonical = state / "storage-maintenance-journal.json"
    duplicate = state / (canonical.name + "." + uuid.uuid4().hex + ".tmp")
    duplicate.write_bytes(canonical.read_bytes())
    unknown = state / (canonical.name + "." + uuid.uuid4().hex + ".tmp")
    unknown.write_text("unverified")
    result = storage.cleanup_storage(apply=True)
    assert result["cleanup_result"]["target_errors"] == 0
    assert not duplicate.exists()
    assert unknown.exists()


@pytest.mark.parametrize("failure", ["partial", "missing", "marker_changed", "access_denied"])
def test_retired_recovery_requires_original_evidence(storage_layout, monkeypatch, failure):
    state, profiles, _, _, sessions = storage_layout
    profile, _ = _retired_fixture(state, profiles, sessions)
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    remove = storage._remove_retired_profile
    def interrupt(path, token):
        (path / "data").unlink()
        (path / "Local State").unlink()
        raise PermissionError("simulated Windows access denied")
    monkeypatch.setattr(storage, "_remove_retired_profile", interrupt)
    result = storage.cleanup_storage(apply=True)
    assert result["cleanup_result"]["target_errors"] == 1
    journal = state / "storage-maintenance-journal.json"
    original = journal.read_bytes()
    marker = profile / storage._RETIREMENT_MARKER
    assert marker.exists()
    monkeypatch.setattr(storage, "_remove_retired_profile", remove)
    if failure == "missing":
        marker.unlink()
        profile.rmdir()
    elif failure == "marker_changed":
        marker.write_text("0" * 32)
    elif failure == "access_denied":
        def denied(_path, _token):
            raise PermissionError("access denied")
        monkeypatch.setattr(storage, "_remove_retired_profile", denied)
    result = storage.cleanup_storage(apply=True)
    if failure in ("partial", "missing"):
        assert not profile.exists()
        assert json.loads(journal.read_text())["state"] == "completed"
    else:
        assert result["cleanup_result"]["target_errors"] == 1
        assert journal.read_bytes() == original
        assert profile.exists()


@pytest.mark.parametrize("dependency", ["auth", "nested", "second_profile", "missing_binding", "missing_local_state", "reference"])
def test_retirement_dependency_blocks_deletion(storage_layout, monkeypatch, dependency):
    state, profiles, _, _, sessions = storage_layout
    profile, journal = _retired_fixture(state, profiles, sessions)
    data = json.loads(sessions.read_text())
    retired = data["metadata"]["retiredSessions"][0]["session"]
    if dependency == "auth":
        retired["authenticationDependencies"] = ["shared"]
    elif dependency == "nested":
        data["sessions"][0]["userDataDir"] = str(profile / "nested")
    elif dependency == "second_profile":
        (profile / "Profile 1").mkdir()
    elif dependency == "missing_local_state":
        (profile / "Local State").unlink()
    elif dependency == "missing_binding":
        evidence = json.loads(journal.read_text())
        del evidence["previous_profile"]
        journal.write_text(json.dumps(evidence))
    else:
        (state / "conversations.json").write_text(json.dumps({"conversations": {"x": {"session": 1}}}))
    sessions.write_text(json.dumps(data))
    monkeypatch.setattr(storage, "_current_process_start", lambda _: 123456)
    storage.cleanup_storage(apply=True)
    assert profile.exists()


def test_qualification_is_read_only_and_reports_permissions(storage_layout):
    state, _, profile, cache, _ = storage_layout
    before = sorted(str(p) for p in state.rglob("*"))
    report = storage.qualify_storage()
    assert report["read_only"]
    assert report["estimated_reclaimable_bytes"] > 0
    assert any(t["path"] == str(cache) and t["root_permissions"] for t in report["targets"])
    assert sorted(str(p) for p in state.rglob("*")) == before
    assert profile.exists()


@pytest.mark.skipif(os.name != "nt", reason="Windows effective access handles")
def test_windows_access_denied_is_reported_without_mutation(tmp_path):
    import subprocess
    target = tmp_path / "denied"
    target.mkdir()
    child = target / "keep"
    child.write_text("unchanged")
    # Deny DELETE on the child and DELETE_CHILD on its parent for this user.
    script = r"""
$ErrorActionPreference = 'Stop'
$p = $env:TGH_TEST_TARGET
$c = Join-Path $p 'keep'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$parentInfo = [IO.DirectoryInfo]::new($p)
$childInfo = [IO.FileInfo]::new($c)
$parentAcl = $parentInfo.GetAccessControl()
$childAcl = $childInfo.GetAccessControl()
$parentOriginal = $parentAcl.GetSecurityDescriptorSddlForm('Access')
$childOriginal = $childAcl.GetSecurityDescriptorSddlForm('Access')
try {
  $parentAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid, [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles,
    [Security.AccessControl.AccessControlType]::Deny))
  $parentInfo.SetAccessControl($parentAcl)
  $childAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid, [Security.AccessControl.FileSystemRights]::Delete,
    [Security.AccessControl.AccessControlType]::Deny))
  $childInfo.SetAccessControl($childAcl)
  & $env:TGH_TEST_PYTHON -c "from pathlib import Path; import os; from textgenhub.storage import _permission_probe; p=_permission_probe(Path(os.environ['TGH_TEST_TARGET'])/'keep'); assert not p['delete']['allowed'] and not p['parent_delete_child']['allowed'], p"
  if ($LASTEXITCODE -ne 0) { throw 'Access probe failed' }
} finally {
  $childAcl.SetSecurityDescriptorSddlForm($childOriginal, [Security.AccessControl.AccessControlSections]::Access)
  $childInfo.SetAccessControl($childAcl)
  $parentAcl.SetSecurityDescriptorSddlForm($parentOriginal, [Security.AccessControl.AccessControlSections]::Access)
  $parentInfo.SetAccessControl($parentAcl)
}
"""
    import sys
    import base64
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
                            env={**os.environ, "TGH_TEST_TARGET": str(target), "TGH_TEST_PYTHON": sys.executable},
                            capture_output=True, text=True)
    assert result.returncode == 0, result.stderr + result.stdout
    assert child.read_text() == "unchanged"
