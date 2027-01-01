"""Storage must never fall back to a shared temporary directory."""
from pathlib import Path

import pytest

from textgenhub import storage


def test_explicit_roots_do_not_evaluate_home(monkeypatch, tmp_path):
    def missing_home():
        raise RuntimeError("home unavailable")
    monkeypatch.setattr(Path, "home", missing_home)
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", str(tmp_path / "sessions.json"))
    monkeypatch.setenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", str(tmp_path / "profiles"))
    assert storage._session_file() == tmp_path / "sessions.json"
    assert storage._profile_root() == tmp_path / "profiles"
    report = storage.inspect_storage()
    assert not report["registry"]["valid"]


def test_missing_home_and_configuration_fails_closed(monkeypatch):
    monkeypatch.delenv("TEXTGENHUB_SESSIONS_FILE", raising=False)
    monkeypatch.delenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", raising=False)
    for name in ("LOCALAPPDATA", "USERPROFILE", "XDG_DATA_HOME"):
        monkeypatch.delenv(name, raising=False)

    def missing_home():
        raise RuntimeError("home unavailable")
    monkeypatch.setattr(Path, "home", missing_home)
    with pytest.raises(RuntimeError, match="Configure TEXTGENHUB_SESSIONS_FILE"):
        with storage.generation_storage("test"):
            pytest.fail("unconfigured generation must not enter")
    with pytest.raises(RuntimeError, match="storage home unavailable"):
        storage._profile_root()


def test_relative_roots_are_rejected(monkeypatch):
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", "relative.json")
    monkeypatch.setenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", "relative")
    with pytest.raises(RuntimeError, match="absolute"):
        storage._session_file()
    with pytest.raises(RuntimeError, match="absolute"):
        storage._profile_root()


def test_cli_respects_explicit_registry_without_migrating_local_file(monkeypatch, tmp_path):
    from textgenhub.cli import _get_sessions_file_path, _get_central_sessions_dir
    monkeypatch.chdir(tmp_path)
    (tmp_path / "sessions.json").write_text("unrelated", encoding="utf-8")
    registry = tmp_path / "private" / "registry.json"
    profiles = tmp_path / "private" / "profiles"
    monkeypatch.setenv("TEXTGENHUB_SESSIONS_FILE", str(registry))
    monkeypatch.setenv("TEXTGENHUB_STORAGE_PROFILE_ROOT", str(profiles))
    assert _get_sessions_file_path() == registry
    assert _get_central_sessions_dir() == str(profiles)
    assert not registry.exists()
    assert (tmp_path / "sessions.json").exists()
