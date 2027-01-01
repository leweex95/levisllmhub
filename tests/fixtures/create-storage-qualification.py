"""Create synthetic qualification roots beneath the explicitly supplied evidence directory."""
import json
import socket
import sys
from pathlib import Path

root = Path(sys.argv[1]).absolute() / "synthetic-storage"
state = root / "state"
profiles = root / "profiles"
cache = profiles / "session-0" / "Default" / "Cache"
state.mkdir(parents=True, exist_ok=False)
cache.mkdir(parents=True)
(cache / "fixture.bin").write_bytes(b"synthetic cache" * 100)
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
(state / "sessions.json").write_text(json.dumps({"sessions": [{
    "index": 0, "id": "qualification-fixture", "debugPort": port,
    "userDataDir": str(profiles / "session-0"),
}], "metadata": {}}), encoding="utf-8")
