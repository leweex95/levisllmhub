def pytest_configure(config):
    config.addinivalue_line("markers", "integration: requires live configured providers")


import pytest


@pytest.fixture(autouse=True)
def isolated_test_storage(tmp_path, monkeypatch):
    # Every test gets private state unless it explicitly supplies another fixture.
    paths = {
        "TEXTGENHUB_SESSIONS_FILE": str(tmp_path / "test-state" / "sessions.json"),
        "TEXTGENHUB_STORAGE_PROFILE_ROOT": str(tmp_path / "test-profiles"),
    }
    for key, value in paths.items():
        monkeypatch.setenv(key, value)
    return paths
