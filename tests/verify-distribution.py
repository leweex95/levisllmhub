"""Check the built wheel includes the lifecycle runtime and its Node dependencies."""
import sys
from pathlib import Path
from zipfile import ZipFile

wheels = list(Path(sys.argv[1]).glob("*.whl"))
if len(wheels) != 1:
    raise SystemExit(f"Expected one wheel, found {len(wheels)}")
required = {
    "textgenhub/storage.py", "textgenhub/package.json", "textgenhub/package-lock.json",
    "textgenhub/core/browser-storage-policy.cjs", "textgenhub/core/browser-manager.cjs",
    *("textgenhub/webui/chatgpt/lib/" + name for name in (
        "index.js", "session-lifecycle.js", "attempt-lock.js", "idle-browser-worker.js",
        "managed-browser-identity.js", "conversation-scope.js")),
    "textgenhub/webui/chatgpt/chatgpt_cli.js", "textgenhub/webui/chatgpt/conversation_cli.js",
    "textgenhub/webui/gemini/conversation_cli.js", "textgenhub/webui/gemini/sessions.js",
}
with ZipFile(wheels[0]) as wheel:
    missing = required - set(wheel.namelist())
if missing:
    raise SystemExit("Missing wheel files: " + ", ".join(sorted(missing)))
print(f"Verified {wheels[0].name}: {len(required)} required files")
