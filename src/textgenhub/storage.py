"""Read-only inventory and explicitly invoked cleanup for TextGenHub storage."""

from __future__ import annotations

import base64
import hashlib
import ctypes
import contextvars
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta
from functools import wraps
from pathlib import Path
from typing import Any


_CACHE_DIRS = (
    Path("Default") / "Cache",
    Path("Default") / "Code Cache",
    Path("Default") / "GPUCache",
    Path("Default") / "DawnGraphiteCache",
    Path("Default") / "GrShaderCache",
    Path("Default") / "ShaderCache",
)
_DEFAULT_CACHE_BUDGET = 512 * 1024 * 1024
_DEFAULT_MIN_FREE = 20 * 1024 * 1024 * 1024
_DEFAULT_RETENTION_DAYS = 7


def _home_directory() -> Path:
    try:
        return Path.home()
    except RuntimeError as error:
        raise RuntimeError(
            "TextGenHub storage home unavailable. Configure TEXTGENHUB_SESSIONS_FILE "
            "and TEXTGENHUB_STORAGE_PROFILE_ROOT with absolute paths."
        ) from error


def _session_file() -> Path:
    override = os.environ.get("TEXTGENHUB_SESSIONS_FILE")
    if override:
        path = Path(override).expanduser()
        if not path.is_absolute():
            raise RuntimeError("TEXTGENHUB_SESSIONS_FILE must be an absolute path")
        return path
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA")
        if not local:
            profile = os.environ.get("USERPROFILE") or str(_home_directory())
            local = str(Path(profile) / "AppData" / "Local")
        return Path(local) / "textgenhub" / "sessions.json"
    data_home = os.environ.get("XDG_DATA_HOME") or _home_directory() / ".local" / "share"
    return Path(data_home) / "textgenhub" / "sessions.json"


def _profile_root() -> Path:
    override = os.environ.get("TEXTGENHUB_STORAGE_PROFILE_ROOT")
    if override:
        path = Path(override).expanduser()
        if not path.is_absolute():
            raise RuntimeError("TEXTGENHUB_STORAGE_PROFILE_ROOT must be an absolute path")
        return path
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA")
        if not local:
            local = str(Path(os.environ.get("USERPROFILE") or _home_directory()) / "AppData" / "Local")
        return Path(local) / "chromium-chatgpt-sessions"
    return _home_directory() / ".config" / "chromium-chatgpt-sessions"


def _int_setting(name: str, default: int, minimum: int = 0) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value >= minimum else default


def _is_reparse(path: Path, info: os.stat_result | None = None) -> bool:
    try:
        info = info or path.lstat()
    except OSError:
        return True
    attrs = getattr(info, "st_file_attributes", 0)
    if attrs & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400):
        return True
    if stat.S_ISLNK(info.st_mode):
        return True
    is_junction = getattr(path, "is_junction", None)
    return bool(is_junction and is_junction())


def _safe_components(path: Path, stop: Path) -> bool:
    """Reject links/junctions anywhere between a trusted root and a target."""
    try:
        absolute = Path(os.path.normcase(os.path.abspath(path)))
        trusted = Path(os.path.normcase(os.path.abspath(stop)))
        if os.path.commonpath((str(absolute), str(trusted))) != str(trusted):
            return False
        current = Path(absolute.anchor)
        if _is_reparse(current):
            return False
        components = (*trusted.relative_to(current).parts, *absolute.relative_to(trusted).parts)
        for component in components:
            current = current / component
            if not current.exists() and not current.is_symlink():
                return True
            if _is_reparse(current):
                return False
        return True
    except (OSError, ValueError):
        return False


def _allocated_file_size(path: Path, info: os.stat_result) -> int | None:
    if os.name == "nt":
        try:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            get_size = kernel32.GetCompressedFileSizeW
            get_size.argtypes = (ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_ulong))
            get_size.restype = ctypes.c_ulong
            high = ctypes.c_ulong()
            ctypes.set_last_error(0)
            low = get_size(str(path), ctypes.byref(high))
            error = ctypes.get_last_error()
            if low == 0xFFFFFFFF and error:
                return None
            return (high.value << 32) | low
        except (AttributeError, OSError, TypeError):
            return None
    blocks = getattr(info, "st_blocks", None)
    return int(blocks) * 512 if blocks is not None else None


def _scan_tree(root: Path, *, categories: bool = False) -> dict[str, Any]:
    result: dict[str, Any] = {
        "logical_bytes": 0,
        "allocated_bytes": 0,
        "allocated_complete": True,
        "files": 0,
        "directories": 0,
        "complete": True,
        "reparse_points": 0,
        "read_errors": 0,
        "issues": [],
    }
    if categories:
        result["categories"] = {}
    def issue(path: Path, category: str) -> None:
        # Bound diagnostics on large browser profiles.
        if len(result["issues"]) < 100:
            result["issues"].append({"path": str(path.relative_to(root)), "category": category})

    def error_category(exc: OSError) -> str:
        if isinstance(exc, PermissionError):
            return "access_denied"
        if isinstance(exc, FileNotFoundError):
            return "disappeared"
        return "filesystem_error"
    try:
        root.lstat()
    except FileNotFoundError:
        return result
    except OSError as exc:
        issue(root, error_category(exc))
        result.update(complete=False, allocated_complete=False, allocated_bytes=None, read_errors=1)
        return result
    if _is_reparse(root):
        result.update(complete=False, reparse_points=1, allocated_complete=False)
        return result

    pending = [root]
    seen_files: set[tuple[int, int]] = set()
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    path = Path(entry.path)
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError as exc:
                        issue(path, error_category(exc))
                        result["read_errors"] += 1
                        result["complete"] = False
                        result["allocated_complete"] = False
                        continue
                    if _is_reparse(path, info):
                        issue(path, "reparse_point")
                        result["reparse_points"] += 1
                        result["complete"] = False
                        result["allocated_complete"] = False
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        result["directories"] += 1
                        pending.append(path)
                        continue
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    size = int(info.st_size)
                    result["files"] += 1
                    result["logical_bytes"] += size
                    relative = path.relative_to(root)
                    category = _profile_category(relative)
                    if categories:
                        bucket = result["categories"].setdefault(
                            category, {"logical_bytes": 0, "allocated_bytes": 0, "files": 0}
                        )
                        bucket["logical_bytes"] += size
                        bucket["files"] += 1
                    identity = (int(info.st_dev), int(info.st_ino))
                    if info.st_ino and identity in seen_files:
                        continue
                    if info.st_ino:
                        seen_files.add(identity)
                    allocated = _allocated_file_size(path, info)
                    if allocated is None:
                        issue(path, "allocated_size_unavailable")
                        result["allocated_complete"] = False
                    else:
                        result["allocated_bytes"] += allocated
                        if categories:
                            result["categories"][category]["allocated_bytes"] += allocated
        except OSError as exc:
            issue(directory, error_category(exc))
            result["read_errors"] += 1
            result["complete"] = False
            result["allocated_complete"] = False
    if not result["allocated_complete"]:
        result["allocated_bytes"] = None
        if categories:
            for value in result["categories"].values():
                value["allocated_bytes"] = None
    return result


def _profile_category(relative: Path) -> str:
    parts = [part.casefold() for part in relative.parts]
    if parts and parts[0] == "optguideondevicemodel":
        return "on_device_model"
    if len(parts) >= 2 and parts[0] == "default":
        if parts[1] == "cache":
            return "http_cache"
        if parts[1] == "code cache":
            return "code_cache"
        if parts[1] == "extensions":
            return "extensions"
    return "profile_data"


def _registry() -> tuple[dict[str, Any] | None, list[str]]:
    file = _session_file()
    errors: list[str] = []
    try:
        info = file.lstat()
    except FileNotFoundError:
        return None, ["registry_missing"]
    except OSError:
        return None, ["registry_unreadable"]
    try:
        if (_is_reparse(file, info) or not stat.S_ISREG(info.st_mode) or
                not _safe_components(file, Path(file.anchor))):
            return None, ["registry_is_link_or_junction"]
        data = json.loads(file.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return None, ["registry_sessions_invalid"]
        sessions = data.get("sessions")
        if not isinstance(sessions, list):
            return None, ["registry_sessions_invalid"]
    except (OSError, ValueError, TypeError):
        return None, ["registry_unreadable"]

    if not isinstance(data, dict):
        return None, ["registry_sessions_invalid"]
    metadata = data.get("metadata", {})
    if not isinstance(metadata, dict):
        return None, ["registry_metadata_invalid"]
    retired = metadata.get("retiredSessions", [])
    if not isinstance(retired, list):
        errors.append("retirement_metadata_invalid")
        retired = []
    for key in ("retiredSessionAliases", "legacyScopeSessionAliases"):
        aliases = metadata.get(key, {})
        if not isinstance(aliases, dict) or any(
            not isinstance(k, str) or not k or not isinstance(v, str) or not v
            for k, v in aliases.items()
        ):
            errors.append("retirement_aliases_invalid")

    indexes: set[int] = set()
    ports: set[int] = set()
    paths: set[str] = set()
    ids: set[str] = set()
    records = [(s, False) for s in sessions] + [
        (r.get("session") if isinstance(r, dict) else None, True) for r in retired
    ]
    for session, is_retired in records:
        if not isinstance(session, dict):
            errors.append("retirement_metadata_invalid" if is_retired else "invalid_session_entry")
            continue
        index, port, user_data, identity = (
            session.get("index"), session.get("debugPort"), session.get("userDataDir"), session.get("id")
        )
        if index is None:
            pass  # Explicitly indexless sessions route by stable identity.
        elif type(index) is not int or index < 0:
            errors.append("invalid_session_index")
        elif not is_retired:
            if index in indexes:
                errors.append("duplicate_session_index")
            indexes.add(index)
        if type(port) is not int or not 1 <= port <= 65535:
            errors.append("invalid_debug_port")
        elif port in ports:
            errors.append("duplicate_debug_port")
        else:
            ports.add(port)
        if not isinstance(identity, str) or not identity:
            errors.append("invalid_session_id")
        elif identity in ids:
            errors.append("duplicate_session_id")
        else:
            ids.add(identity)
        if not isinstance(user_data, str) or not user_data or not Path(user_data).is_absolute():
            errors.append("invalid_profile_path")
            continue
        try:
            normalized = os.path.normcase(os.path.abspath(user_data))
            if normalized in paths:
                errors.append("duplicate_profile_path")
            if any(_inside(Path(normalized), Path(other)) or _inside(Path(other), Path(normalized))
                   for other in paths if other != normalized):
                errors.append("overlapping_profile_paths")
            paths.add(normalized)
        except (OSError, ValueError):
            errors.append("invalid_profile_path")
    for key in ("retiredSessionAliases", "legacyScopeSessionAliases"):
        aliases = metadata.get(key, {})
        if isinstance(aliases, dict) and any(
            not isinstance(v, str) or v not in ids for v in aliases.values()
        ):
            errors.append("retirement_alias_target_unknown")
    return data, sorted(set(errors))



def _retired_references(data: dict[str, Any] | None) -> tuple[set[str], bool]:
    """Collect durable references. Unreadable/legacy identities prevent a negative claim."""
    metadata = (data or {}).get("metadata", {})
    if not isinstance(metadata, dict):
        return set(), True
    references: set[str] = set()
    ambiguous = False
    known = {}
    for session in (data or {}).get("sessions", []):
        if isinstance(session, dict) and isinstance(session.get("id"), str):
            known[session["id"]] = session.get("index")
    retired = metadata.get("retiredSessions", [])
    for record in retired if isinstance(retired, list) else []:
        session = record.get("session") if isinstance(record, dict) else None
        if isinstance(session, dict) and isinstance(session.get("id"), str):
            known[session["id"]] = session.get("index")
    if any(metadata.get(key) or (data or {}).get(key)
           for key in ("authenticationDependencies", "authDependencies", "sharedProfileIds")):
        ambiguous = True
    for key in ("retiredSessionAliases", "legacyScopeSessionAliases"):
        aliases = metadata.get(key, {})
        if not isinstance(aliases, dict):
            ambiguous = True
            continue
        for value in aliases.values():
            if isinstance(value, str) and value:
                references.add(value)
            else:
                ambiguous = True
    state = _session_file().parent
    files = (
        Path(os.environ.get("TEXTGENHUB_CONVERSATIONS", state / "conversations.json")),
        Path(os.environ.get("TEXTGENHUB_GEMINI_CONVERSATIONS", state / "gemini-conversations.json")),
    )
    for file in files:
        try:
            if not _safe_components(file, Path(file.anchor)):
                ambiguous = True
                continue
            try:
                info = file.lstat()
            except FileNotFoundError:
                continue  # Both registries are optional until a conversation is created.
            if _is_reparse(file, info) or not stat.S_ISREG(info.st_mode):
                ambiguous = True
                continue
            registry = json.loads(file.read_text(encoding="utf-8"))
            if not isinstance(registry, dict) or not isinstance(registry.get("conversations"), dict):
                ambiguous = True
                continue
            tabs = registry.get("managedTabs", {})
            if not isinstance(tabs, dict):
                ambiguous = True
                continue
            for record in (*registry["conversations"].values(), *tabs.values()):
                if not isinstance(record, dict):
                    ambiguous = True
                    continue
                identity = record.get("sessionId")
                if isinstance(identity, str) and identity:
                    references.add(identity)
                    if identity not in known or record.get("session") != known[identity]:
                        ambiguous = True
                else:
                    # An index alone may refer to a retired session or its replacement.
                    ambiguous = True
        except (OSError, ValueError, TypeError):
            ambiguous = True
    return references, ambiguous


def _retirement_status(record: dict[str, Any], references: set[str], ambiguous: bool) -> tuple[str, list[str]]:
    session = record["session"]
    reasons: list[str] = []
    identity = session.get("id")
    referenced = bool(session.get("lastConversationId") or session.get("lastConversationUrl") or
                      (isinstance(identity, str) and identity in references))
    if referenced:
        reasons.append("conversation_reference_present")
    if (record.get("retirementJournalState") != "committed" or
            not isinstance(record.get("retirementJournalId"), str) or not record["retirementJournalId"]):
        reasons.append("retirement_journal_unresolved")
    # The registry flag alone is insufficient evidence of a committed transaction.
    try:
        transaction = record["retirementJournalId"]
        if not isinstance(transaction, str) or str(uuid.UUID(transaction)) != transaction:
            raise ValueError("invalid transaction")
        journal_path = Path(str(_session_file()) + ".lifecycle." + transaction + ".json")
        if not _safe_components(journal_path, journal_path.parent):
            raise ValueError("unsafe journal")
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
        if (journal.get("schema_version") != 2 or journal.get("state") != "committed" or
                journal.get("operation") != "session_reinitialization" or
                journal.get("transaction_id") != transaction or
                journal.get("previous_session_id") != identity or
                journal.get("previous_debug_port") != session.get("debugPort") or
                not isinstance(journal.get("previous_profile"), str) or
                os.path.normcase(os.path.abspath(journal["previous_profile"])) !=
                os.path.normcase(os.path.abspath(session["userDataDir"]))):
            raise ValueError("unverified journal")
    except (OSError, KeyError, ValueError, TypeError, AttributeError):
        reasons.append("retirement_journal_unresolved")
    try:
        retired_at = datetime.fromisoformat(record["retiredAt"].replace("Z", "+00:00"))
        due = datetime.fromisoformat(record["retentionEligibleAt"].replace("Z", "+00:00"))
        if retired_at.tzinfo is None or due.tzinfo is None or due < retired_at:
            raise ValueError("invalid retirement interval")
        if datetime.now(timezone.utc) < max(due, retired_at + timedelta(days=_retention_days())):
            reasons.append("retention_period_not_elapsed")
    except (KeyError, AttributeError, TypeError, ValueError, OverflowError):
        reasons.append("retirement_timestamp_invalid")
    if any(session.get(key) for key in ("authenticationDependencies", "authDependencies", "sharedProfileIds")):
        reasons.append("authentication_dependency_present")
    profile = Path(session.get("userDataDir", ""))
    try:
        # Multiple Chrome profiles can share credentials under one user-data root.
        if profile.exists():
            if any(re.fullmatch(r"(?:Profile [0-9]+|Guest Profile|System Profile)", p.name, re.I)
                   for p in profile.iterdir()):
                reasons.append("additional_chrome_profile")
            local_state = profile / "Local State"
            if local_state.exists():
                if not _safe_components(local_state, profile):
                    raise ValueError("unsafe local state")
                state = json.loads(local_state.read_text(encoding="utf-8"))
                cache = state.get("profile", {}).get("info_cache", {})
                if not isinstance(cache, dict) or set(cache) != {"Default"}:
                    reasons.append("authentication_profile_ownership_ambiguous")
            elif not (profile / _RETIREMENT_MARKER).is_file():
                reasons.append("authentication_profile_ownership_ambiguous")
    except (OSError, ValueError, TypeError, AttributeError):
        reasons.append("authentication_profile_ownership_ambiguous")
    if ambiguous:
        reasons.append("conversation_reference_inventory_ambiguous")
    uncertain = ambiguous or any(reason in reasons for reason in (
        "retirement_journal_unresolved", "retirement_timestamp_invalid"
    ))
    return ("referenced" if referenced else "ambiguous" if uncertain else "unreferenced"), reasons


def _inside(path: Path, root: Path) -> bool:
    try:
        return os.path.commonpath((os.path.normcase(os.path.abspath(path)),
                                   os.path.normcase(os.path.abspath(root)))) == os.path.normcase(os.path.abspath(root))
    except (OSError, ValueError):
        return False


def _candidate_cache_dirs(profile: Path) -> list[dict[str, Any]]:
    candidates = []
    for relative in _CACHE_DIRS:
        target = profile / relative
        try:
            info = target.lstat()
        except FileNotFoundError:
            continue
        except OSError:
            info = None
        if (info is None or _is_reparse(target, info) or not stat.S_ISDIR(info.st_mode)
                or not _safe_components(target, profile)):
            candidates.append({
                "path": str(target),
                "ownership": "registered_profile_cache",
                "eligible": False,
                "exclusion_reasons": ["unsafe_or_unreadable_cache"],
                "logical_bytes": None,
                "allocated_bytes": None,
                "complete": False,
                "inventory_complete": False,
                "allocated_size_complete": False,
            })
            continue
        size = _scan_tree(target)
        candidates.append({
            "path": str(target),
            "ownership": "registered_profile_cache",
            "eligible": False,
            "exclusion_reasons": ["requires_verified_quiescence", "cache_budget_policy"],
            "logical_bytes": size["logical_bytes"] if size["complete"] else None,
            "allocated_bytes": size["allocated_bytes"] if size["complete"] and size["allocated_complete"] else None,
            "inventory_complete": size["complete"],
            "allocated_size_complete": size["allocated_complete"],
            "complete": size["complete"] and size["allocated_complete"],
            "last_write_time": _mtime(target),
        })
    return candidates


def _mtime(path: Path) -> str | None:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
    except OSError:
        return None


def _windows_powershell_command(script: str) -> list[str]:
    # EncodedCommand avoids Windows argv quoting differences for multiline scripts.
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    return ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]


def _windows_powershell_env(**overrides: str) -> dict[str, str]:
    # A pwsh 7 parent can pass incompatible module paths to Windows PowerShell 5.
    return {**{k: v for k, v in os.environ.items() if k.casefold() != "psmodulepath"}, **overrides}


def _process_profile_matches(profiles: list[Path]) -> dict[str, Any]:
    if not profiles:
        return {"available": True, "matching_count": 0, "unknown_count": 0}
    if os.name == "nt":
        targets = json.dumps([str(p) for p in profiles])
        script = r"""
$ErrorActionPreference = 'Stop'
$targets = ConvertFrom-Json -InputObject $env:TEXTGENHUB_STORAGE_TARGETS
$procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='chrome.exe' OR Name='chromium.exe' OR Name='chrome-headless-shell.exe'")
$hits = 0
$unknown = 0
foreach ($p in $procs) {
  if ([string]::IsNullOrWhiteSpace($p.CommandLine)) { $unknown++; continue }
  foreach ($target in $targets) {
    if ($p.CommandLine.IndexOf([string]$target, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $hits++; break }
  }
}
[ordered]@{available=$true;matching_count=$hits;unknown_count=$unknown} | ConvertTo-Json -Compress
"""
        try:
            result = subprocess.run(
                _windows_powershell_command(script),
                capture_output=True, text=True, timeout=12, check=True,
                env=_windows_powershell_env(TEXTGENHUB_STORAGE_TARGETS=targets),
            )
            report = json.loads(result.stdout)
            if not isinstance(report, dict) or report.get("available") is not True:
                raise ValueError("invalid process report")
            return report
        except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError):
            return {"available": False, "matching_count": None, "unknown_count": None}
    if sys.platform.startswith("linux") and Path("/proc").is_dir():
        matches = 0
        unknown = 0
        try:
            for proc in Path("/proc").iterdir():
                if not proc.name.isdigit():
                    continue
                try:
                    name = (proc / "comm").read_text(encoding="utf-8").strip().casefold()
                    if name not in {"chrome", "chromium", "chrome-headless"}:
                        continue
                    command = (proc / "cmdline").read_bytes().decode("utf-8", "replace")
                    if not command:
                        unknown += 1
                    elif any(str(target).casefold() in command.casefold() for target in profiles):
                        matches += 1
                except (OSError, PermissionError):
                    unknown += 1
            return {"available": True, "matching_count": matches, "unknown_count": unknown}
        except OSError:
            pass
    return {"available": False, "matching_count": None, "unknown_count": None}


def _quiescence(
    data: dict[str, Any] | None,
    registry_errors: list[str],
    profiles: list[Path],
    ignored_maintenance_operation: str | None = None,
) -> dict[str, Any]:
    sessions_file = _session_file()
    state_dir = sessions_file.parent
    active_locks: list[str] = []
    recovery_guards = 0
    maintenance_lock = False
    try:
        if state_dir.exists() and not _is_reparse(state_dir):
            for entry in os.scandir(state_dir):
                name = entry.name
                if name.endswith(".recovery") or ".cleanup." in name:
                    recovery_guards += 1
                if name.startswith(sessions_file.name + ".lifecycle.") and name.endswith(".json"):
                    try:
                        journal = json.loads(Path(entry.path).read_text(encoding="utf-8"))
                        if journal.get("state") not in ("committed", "abandoned", "candidate_failed"):
                            recovery_guards += 1
                    except (OSError, ValueError, AttributeError):
                        recovery_guards += 1
                if name == ".textgenhub-storage-maintenance.lock":
                    try:
                        owner = json.loads(Path(entry.path).read_text(encoding="utf-8"))
                        maintenance_lock = (not ignored_maintenance_operation or
                                            owner.get("operation_id") != ignored_maintenance_operation)
                    except (OSError, ValueError, AttributeError):
                        maintenance_lock = True
                if (name == ".textgenhub-storage-maintenance.lock" or
                        name.endswith("storage-usage.guard") or
                        not name.endswith(".lock") or ".lock." in name):
                    continue
                if entry.is_file(follow_symlinks=False):
                    active_locks.append(name)
                elif entry.is_symlink():
                    active_locks.append(name)
    except OSError:
        active_locks.append("lock_inventory_unavailable")

    ports = [s.get("debugPort") for s in (data or {}).get("sessions", [])
             if isinstance(s, dict) and isinstance(s.get("debugPort"), int)]
    retired = (data or {}).get("metadata", {}).get("retiredSessions", [])
    if isinstance(retired, list):
        ports.extend(
            record["session"].get("debugPort")
            for record in retired
            if isinstance(record, dict) and isinstance(record.get("session"), dict)
            and isinstance(record["session"].get("debugPort"), int)
        )
    listeners: list[int] = []
    for port in sorted(set(ports)):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.15):
                listeners.append(port)
        except OSError:
            pass
    processes = _process_profile_matches(profiles)
    reasons = []
    if registry_errors:
        reasons.append("ambiguous_session_registry")
    if active_locks:
        reasons.append("active_or_unresolved_lock")
    if recovery_guards:
        reasons.append("recovery_guard_present")
    if maintenance_lock:
        reasons.append("maintenance_lock_present")
    if listeners:
        reasons.append("registered_debug_listener_active")
    if not processes.get("available"):
        reasons.append("browser_process_inventory_unavailable")
    elif processes.get("matching_count") or processes.get("unknown_count"):
        reasons.append("browser_process_active_or_unverifiable")
    return {
        "verified": not reasons,
        "reasons": reasons,
        "active_lock_count": len(active_locks),
        "recovery_guard_count": recovery_guards,
        "registered_debug_listener_count": len(listeners),
        "browser_processes": processes,
    }


def _retention_days() -> int:
    return _int_setting("TEXTGENHUB_STORAGE_RETENTION_DAYS", _DEFAULT_RETENTION_DAYS, 1)


def _cache_budget_bytes() -> int:
    return _int_setting("TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES", _DEFAULT_CACHE_BUDGET, 0)


def _min_free_bytes() -> int:
    return _int_setting("TEXTGENHUB_STORAGE_MIN_FREE_BYTES", _DEFAULT_MIN_FREE, 0)


def _entry(path: Path, ownership: str, size: dict[str, Any] | None, *, eligible: bool = False,
           reasons: list[str] | None = None) -> dict[str, Any]:
    return {
        "path": str(path),
        "ownership": ownership,
        "logical_bytes": size.get("logical_bytes") if size else None,
        "allocated_bytes": size.get("allocated_bytes") if size else None,
        "size_complete": bool(size and size.get("complete") and size.get("allocated_complete")),
        "eligible": eligible,
        "exclusion_reasons": reasons or [],
    }


def inspect_storage(
    *,
    cleanup_plan: bool = False,
    ignored_maintenance_operation: str | None = None,
) -> dict[str, Any]:
    sessions_file = _session_file()
    profile_root = _profile_root()
    data, registry_errors = _registry()
    profiles: list[Path] = []
    registered: dict[str, dict[str, Any]] = {}
    for session in (data or {}).get("sessions", []):
        if not isinstance(session, dict) or not isinstance(session.get("userDataDir"), str):
            continue
        try:
            path = Path(session["userDataDir"]).expanduser()
            normalized = os.path.normcase(os.path.abspath(path))
            registered[normalized] = session
            if _inside(path, profile_root):
                profiles.append(path)
        except (OSError, ValueError):
            continue

    retired_sessions = (data or {}).get("metadata", {}).get("retiredSessions", [])
    retired_profile_paths: set[str] = set()
    if isinstance(retired_sessions, list):
        for record in retired_sessions:
            session = record.get("session") if isinstance(record, dict) else None
            user_data = session.get("userDataDir") if isinstance(session, dict) else None
            if isinstance(user_data, str):
                try:
                    path = Path(user_data)
                    if _inside(path, profile_root):
                        profiles.append(path)
                        retired_profile_paths.add(os.path.normcase(os.path.abspath(path)))
                except (OSError, ValueError):
                    pass
    quiescence = _quiescence(data, registry_errors, profiles, ignored_maintenance_operation)
    entries: list[dict[str, Any]] = []
    cache_entries: list[dict[str, Any]] = []
    lifecycle_targets: list[dict[str, Any]] = []
    profile_report: list[dict[str, Any]] = []
    registered_cache_total: dict[str, list[dict[str, Any]]] = {}
    profile_root_safe = profile_root.exists() and _safe_components(profile_root, profile_root.parent)
    if profile_root.exists() and not profile_root_safe:
        registry_errors = sorted(set(registry_errors + ["profile_root_unsafe"]))
        entries.append(_entry(profile_root, "managed_profile_root", None,
                              reasons=["root_is_link_or_junction"]))
    elif profile_root.exists():
        try:
            children = sorted(os.scandir(profile_root), key=lambda item: item.name.casefold())
        except OSError:
            children = []
            registry_errors = sorted(set(registry_errors + ["profile_root_unreadable"]))
            quiescence = _quiescence(data, registry_errors, profiles, ignored_maintenance_operation)
        for child in children:
            path = Path(child.path)
            try:
                info = child.stat(follow_symlinks=False)
            except OSError:
                registry_errors = sorted(set(registry_errors + ["profile_inventory_incomplete"]))
                profile_report.append({
                    "path": str(path), "ownership": "unknown", "logical_bytes": None,
                    "allocated_bytes": None, "size_complete": False, "eligible": False,
                    "exclusion_reasons": ["entry_unreadable"],
                })
                continue
            if _is_reparse(path, info):
                registry_errors = sorted(set(registry_errors + ["profile_inventory_incomplete"]))
                profile_report.append({
                    "path": str(path), "ownership": "unknown", "logical_bytes": None,
                    "allocated_bytes": None, "size_complete": False, "eligible": False,
                    "exclusion_reasons": ["reparse_point"],
                })
                continue
            if not stat.S_ISDIR(info.st_mode):
                continue
            normalized = os.path.normcase(os.path.abspath(path))
            session = registered.get(normalized)
            is_retired = normalized in retired_profile_paths
            owner = ("tracked_retired_session_profile" if is_retired else
                     "registered_session_profile" if session else "unregistered_profile_unknown_owner")
            scan = _scan_tree(path, categories=True)
            reasons = []
            if is_retired:
                reasons.append("retired_session_profile")
            elif not session:
                reasons.append("unregistered_is_not_disposable")
            if registry_errors:
                reasons.extend(registry_errors)
            if not scan["complete"] or not scan["allocated_complete"]:
                reasons.append("profile_size_incomplete_or_reparse")
            report = {
                "path": str(path),
                "ownership": owner,
                "session_index": session.get("index") if session else None,
                "session_id": session.get("id") if session else None,
                "logical_bytes": scan["logical_bytes"] if scan["complete"] else None,
                "allocated_bytes": scan["allocated_bytes"] if scan["complete"] and scan["allocated_complete"] else None,
                "size_complete": scan["complete"] and scan["allocated_complete"],
                "categories": scan["categories"],
                "inventory_issues": scan["issues"],
                "eligible": False,
                "exclusion_reasons": reasons or ["profile_data_is_protected"],
            }
            if session and not is_retired:
                # Only exact model directories in an owned profile are candidates.
                for relative in (Path("OptGuideOnDeviceModel"), Path("Default") / "OptGuideOnDeviceModel"):
                    model = path / relative
                    if not model.exists():
                        continue
                    safe = _safe_components(model, path) and model.is_dir()
                    size = _scan_tree(model) if safe else None
                    reasons = list(registry_errors) + list(quiescence["reasons"])
                    if not safe or not size or not size["complete"] or not size["allocated_complete"]:
                        reasons.append("model_inventory_incomplete_or_unsafe")
                    item = _entry(model, "managed_chromium_model", size, eligible=not reasons, reasons=reasons)
                    item["target_kind"] = "chromium_model"
                    entries.append(item)
                    if item["eligible"]:
                        lifecycle_targets.append(item)
                cache_dirs = _candidate_cache_dirs(path)
                total = sum(item["logical_bytes"] or 0 for item in cache_dirs)
                registered_cache_total[normalized] = cache_dirs
                report["cache_budget_bytes"] = _cache_budget_bytes()
                report["cache_bytes"] = total
                report["cache_eligible"] = bool(
                    not registry_errors and scan["complete"] and scan["allocated_complete"]
                    and quiescence["verified"]
                )
                if registry_errors:
                    cache_reasons = list(registry_errors)
                elif not scan["complete"] or not scan["allocated_complete"]:
                    cache_reasons = ["profile_size_incomplete_or_reparse"]
                elif not quiescence["verified"]:
                    cache_reasons = list(quiescence["reasons"])
                else:
                    cache_reasons = ["cache_budget_not_exceeded"]
                for cache in cache_dirs:
                    cache["profile_inventory_complete"] = bool(scan["complete"] and scan["allocated_complete"])
                    cache["eligible"] = bool(
                        cache["complete"] and cache["profile_inventory_complete"]
                        and not registry_errors and quiescence["verified"]
                        and total > _cache_budget_bytes()
                    )
                    cache["exclusion_reasons"] = [] if cache["eligible"] else (
                        cache.get("exclusion_reasons", []) + cache_reasons
                    )
                    cache_entries.append(cache)
            profile_report.append(report)
            if not is_retired:
                entries.append(report)

    # A durable reference can be established from either provider, aliases or
    # the retired session itself. Unknown identities prevent a negative claim.
    references, references_ambiguous = _retired_references(data)
    references_ambiguous = references_ambiguous or bool(registry_errors)
    metadata = (data or {}).get("metadata", {})
    retired_records = metadata.get("retiredSessions", [])
    if isinstance(retired_records, list) and retired_records:
        for record in retired_records:
            if not isinstance(record, dict) or not isinstance(record.get("session"), dict):
                registry_errors = sorted(set(registry_errors + ["retirement_metadata_ambiguous"]))
                break
            _, retirement_reasons = _retirement_status(record, references, references_ambiguous)
            if any(reason in retirement_reasons for reason in (
                "retirement_journal_unresolved", "retirement_timestamp_invalid",
                "conversation_reference_inventory_ambiguous",
            )):
                registry_errors = sorted(set(registry_errors + ["retirement_metadata_ambiguous"]))
                break
    retired = (data or {}).get("metadata", {})
    retired = retired.get("retiredSessions", []) if isinstance(retired, dict) else []
    if not isinstance(retired, list):
        retired = []
    for record in retired:
        if not isinstance(record, dict) or not isinstance(record.get("session"), dict):
            continue
        session = record["session"]
        user_data = session.get("userDataDir")
        if not isinstance(user_data, str) or not user_data:
            continue
        path = Path(user_data)
        status, reasons = _retirement_status(record, references, references_ambiguous)
        if not _inside(path, profile_root):
            reasons.append("profile_outside_managed_root")
        if not _safe_components(path, profile_root):
            reasons.append("unsafe_path_or_reparse_point")
        report = _entry(path, "tracked_retired_session_profile",
                        _scan_tree(path) if path.exists() and _safe_components(path, profile_root) else None,
                        reasons=reasons)
        report.update({
            "session_index": session.get("index"),
            "session_id": session.get("id"),
            "reference_status": status,
            "retired_at": record.get("retiredAt"),
            "retention_eligible_at": record.get("retentionEligibleAt"),
        })
        if registry_errors:
            reasons.extend(registry_errors)
        if not quiescence["verified"]:
            reasons.extend(quiescence["reasons"])
        if not report["size_complete"]:
            reasons.append("profile_size_incomplete_or_reparse")
        if path.parent != profile_root:
            reasons.append("profile_not_direct_child")
        report["eligible"] = status == "unreferenced" and not reasons
        report["exclusion_reasons"] = sorted(set(reasons))
        report["target_kind"] = "retired_profile"
        if report["eligible"]:
            lifecycle_targets.append(report)
        entries.append(report)

    state_dir = sessions_file.parent
    state_size = _scan_tree(state_dir) if state_dir.exists() and _safe_components(state_dir, state_dir.parent) else None
    if state_size:
        state_entry = _entry(state_dir, "TextGenHub_registry_conversations_recovery_and_runtime", state_size,
                             reasons=["persistent_state_and_recovery_evidence_protected"])
        entries.append(state_entry)

    # Shared binary inventory is optional when storage roots are explicit.
    try:
        home = _home_directory()
        binary_paths = [home / ".cache" / "puppeteer"]
    except RuntimeError:
        home = None
        binary_paths = []
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA") or (home / "AppData" / "Local" if home else None)
        if local:
            binary_paths.append(Path(local) / "puppeteer")
    for binary_root in binary_paths:
        if binary_root.exists():
            size = _scan_tree(binary_root) if _safe_components(binary_root, binary_root.parent) else None
            entries.append(_entry(binary_root, "shared_browser_binary_cache", size,
                                  reasons=["runtime_binaries_may_be_required"]))

    temporary_roots = [Path(tempfile.gettempdir())]
    for temp_root in temporary_roots:
        if temp_root.exists() and _safe_components(temp_root, temp_root.parent):
            try:
                for child in os.scandir(temp_root):
                    if not re.match(r"^(?:textgenhub|tgh|chatgpt|chromium)-", child.name, re.IGNORECASE):
                        continue
                    path = Path(child.path)
                    size = _scan_tree(path) if child.is_dir(follow_symlinks=False) and not _is_reparse(path) else None
                    entries.append(_entry(path, "temporary_owner_unverified", size,
                                          reasons=["ambiguous_temporary_ownership"]))
            except OSError:
                entries.append(_entry(temp_root, "temporary_owner_unverified", None,
                                      reasons=["temporary_inventory_unavailable"]))

    disk_path = profile_root if profile_root.exists() else state_dir
    try:
        disk = shutil.disk_usage(disk_path)
        free_bytes = disk.free
        total_bytes = disk.total
    except OSError:
        free_bytes = None
        total_bytes = None
    warnings = []
    if free_bytes is not None and free_bytes < _min_free_bytes():
        warnings.append("free_space_below_configured_minimum")

    # Root/child enumeration may discover errors after the initial check.
    quiescence = _quiescence(data, registry_errors, profiles, ignored_maintenance_operation)
    candidates = [item for group in registered_cache_total.values() for item in group]
    selected: list[dict[str, Any]] = []
    budget = _cache_budget_bytes()
    for report in profile_report:
        if report["ownership"] != "registered_session_profile":
            continue
        profile_key = os.path.normcase(os.path.abspath(report["path"]))
        cache_dirs = registered_cache_total.get(profile_key, [])
        current = sum(item["logical_bytes"] or 0 for item in cache_dirs)
        if current <= budget:
            continue
        # Remove oldest known cache directories first; never touch extensions,
        # model assets, service-worker storage, cookies, or conversation state.
        for item in sorted(cache_dirs, key=lambda row: row.get("last_write_time") or ""):
            if current <= budget:
                break
            selected.append(item)
            current -= item["logical_bytes"] or 0
    for item in candidates:
        if item not in selected:
            item["eligible"] = False
            if "cache_budget_not_exceeded" not in item["exclusion_reasons"]:
                item["exclusion_reasons"].append("cache_budget_not_exceeded")
        else:
            item["selected_by_cache_budget"] = True
            item["eligible"] = bool(
                item.get("complete") and item.get("profile_inventory_complete")
                and not registry_errors and quiescence["verified"]
            )
            if not item["eligible"]:
                inventory_reasons = ([] if item.get("profile_inventory_complete") else
                                     ["profile_size_incomplete_or_reparse"])
                item["exclusion_reasons"] = sorted(set(
                    item.get("exclusion_reasons", []) + registry_errors + quiescence["reasons"] + inventory_reasons
                ))

    return {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "measurement": {
            "logical_bytes": True,
            "allocated_bytes": "Windows allocated/compressed size or st_blocks where available; null when incomplete",
            "reclaimed_bytes": "measured free-space delta after apply, alongside per-target allocation estimates",
        },
        "configuration": {
            "cache_budget_bytes_per_profile": budget,
            "minimum_free_bytes_warning": _min_free_bytes(),
            "retention_days": _retention_days(),
            "session_registry": str(sessions_file),
            "managed_profile_root": str(profile_root),
        },
        "disk": {"total_bytes": total_bytes, "free_bytes": free_bytes},
        "registry": {
            "valid": data is not None and not registry_errors,
            "operational_issues": [e for e in registry_errors if e in {
                "invalid_session_index", "duplicate_session_index", "duplicate_debug_port",
                "invalid_debug_port", "invalid_session_id", "duplicate_session_id",
                "duplicate_profile_path", "invalid_profile_path"
            }],
            "active_session_count": len((data or {}).get("sessions", [])),
            "registered_profiles_within_managed_root": len(profiles),
            "external_registered_profile_count": max(0, len((data or {}).get("sessions", [])) - len(profiles)),
            "errors": registry_errors,
        },
        "quiescence": quiescence,
        "warnings": warnings,
        "summary": {
            "profile_directory_count": len(profile_report),
            "registered_profile_count": sum(p["ownership"] in {
                "registered_session_profile", "tracked_retired_session_profile"
            } for p in profile_report),
            "unregistered_profile_count": sum(p["ownership"] == "unregistered_profile_unknown_owner" for p in profile_report),
            "cache_bytes_selected": sum(item.get("allocated_bytes") or item.get("logical_bytes") or 0 for item in selected),
            "cache_targets_selected": len(selected),
            "eligible_cache_targets": sum(bool(item.get("eligible")) and item in selected for item in candidates),
            "excluded_cache_targets": sum(not bool(item.get("eligible")) for item in candidates),
            "eligible_lifecycle_targets": len(lifecycle_targets),
            "skipped_lifecycle_targets": sum(
                row.get("target_kind") in ("retired_profile", "chromium_model") and not row.get("eligible")
                for row in entries),
            "profile_logical_bytes": sum(row.get("logical_bytes") or 0 for row in profile_report),
        },
        "entries": entries,
        "cache_cleanup_candidates": candidates,
        "lifecycle_cleanup_candidates": lifecycle_targets,
        "verified_temporary_targets": _journal_temps() if quiescence["verified"] else [],
    }


def _lock_file() -> Path:
    return _session_file().parent / ".textgenhub-storage-maintenance.lock"


def _write_lock(path: Path, record: dict[str, Any], *, create: bool = False) -> tuple[int, int]:
    mode = os.O_CREAT | os.O_WRONLY | (os.O_EXCL if create else os.O_TRUNC)
    fd = os.open(path, mode, 0o600)
    try:
        payload = (json.dumps(record, sort_keys=True) + "\n").encode("utf-8")
        os.write(fd, payload)
        os.fsync(fd)
        info = os.fstat(fd)
        return int(info.st_dev), int(info.st_ino)
    finally:
        os.close(fd)


def _current_process_start(pid: int) -> int | None:
    if os.name == "nt":
        script = r"""
$ErrorActionPreference = 'Stop'
$p = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + $env:TEXTGENHUB_STORAGE_PID)
if ($null -eq $p -or -not $p.CreationDate) { 'absent' }
else { $d = $p.CreationDate; if ($d -is [string]) { $d = [System.Management.ManagementDateTimeConverter]::ToDateTime($d) }; [long]([DateTimeOffset]$d.ToUniversalTime()).ToUnixTimeMilliseconds() }
"""
        try:
            result = subprocess.run(
                _windows_powershell_command(script),
                capture_output=True, text=True, timeout=5, check=True,
                env=_windows_powershell_env(TEXTGENHUB_STORAGE_PID=str(pid)),
            )
            value = result.stdout.strip()
            return int(value) if value.isdigit() else (-1 if value == "absent" else None)
        except (OSError, subprocess.SubprocessError, ValueError):
            return None
    if sys.platform.startswith("linux"):
        try:
            fields = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8").rsplit(")", 1)[1].split()
            boot = next(line.split()[1] for line in Path("/proc/stat").read_text().splitlines() if line.startswith("btime "))
            return int(boot) * 1000 + int(fields[19]) * 10
        except FileNotFoundError:
            return -1
        except (OSError, ValueError, StopIteration, IndexError):
            return None
    return None


def _recover_stale_maintenance_lock(path: Path) -> bool:
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or _is_reparse(path, info) or info.st_size > 8192:
            return False
        raw = path.read_bytes()
        record = json.loads(raw)
        if record.get("schema_version") != 1 or record.get("operation") != "cache_cleanup":
            return False
        pid = record.get("pid")
        expected = record.get("process_started_ms")
        if not isinstance(pid, int) or not isinstance(expected, int):
            return False
        current = _current_process_start(pid)
        if current is None or (current != -1 and current <= expected):
            return False
        archive = path.with_name(f"{path.name}.recovered.{record.get('operation_id', uuid.uuid4())}.json")
        fd = os.open(archive, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, raw)
            os.fsync(fd)
        finally:
            os.close(fd)
        latest = path.lstat()
        if (latest.st_dev, latest.st_ino, latest.st_size, latest.st_mtime_ns) != (
            info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns
        ) or path.read_bytes() != raw:
            return False
        path.unlink()
        return True
    except (OSError, ValueError, TypeError):
        return False


def _active_lock_reasons(directory: Path) -> list[str]:
    reasons = []
    try:
        for entry in os.scandir(directory):
            if entry.name.endswith(".recovery") or ".cleanup." in entry.name:
                reasons.append("recovery_guard_present")
            if (entry.name.endswith(".lock") and
                    entry.name != ".textgenhub-storage-maintenance.lock" and
                    ".lock." not in entry.name):
                reasons.append("active_or_unresolved_lock")
    except OSError:
        reasons.append("lock_inventory_unavailable")
    return sorted(set(reasons))


def _owns_maintenance(operation_id: str) -> bool:
    try:
        path = _lock_file()
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or _is_reparse(path, info) or info.st_size > 8192:
            return False
        return json.loads(path.read_text(encoding="utf-8")).get("operation_id") == operation_id
    except (OSError, ValueError, AttributeError):
        return False


def _verified_journal_temp(path: Path, expected_digest: str) -> bool:
    # Only atomic-write remnants with the exact contents of a completed journal.
    try:
        if (path.parent != _session_file().parent or
                not re.fullmatch(r"storage-maintenance-journal\.json\.[0-9a-f]{32}\.tmp", path.name) or
                not _safe_components(path, path.parent)):
            return False
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 8192:
            return False
        content = path.read_bytes()
        record = json.loads(content)
        return (hashlib.sha256(content).hexdigest() == expected_digest and
                record.get("schema_version") == 1 and record.get("state") == "completed" and
                isinstance(record.get("operation_id"), str))
    except (OSError, ValueError, AttributeError):
        return False


def _journal_temps() -> list[dict[str, Any]]:
    directory = _session_file().parent
    journal = directory / "storage-maintenance-journal.json"
    try:
        if not _safe_components(journal, directory) or not journal.is_file() or journal.stat().st_size > 8192:
            return []
        content = journal.read_bytes()
        if json.loads(content).get("state") != "completed":
            return []
        digest = hashlib.sha256(content).hexdigest()
        return [{"path": str(path), "target_kind": "maintenance_temp", "digest": digest}
                for path in directory.glob("storage-maintenance-journal.json.*.tmp")
                if _verified_journal_temp(path, digest)]
    except (OSError, ValueError, AttributeError):
        return []


def _maintenance_journal(record: dict[str, Any]) -> None:
    file = _session_file().parent / "storage-maintenance-journal.json"
    if not _safe_components(file, file.parent):
        raise OSError("Unsafe maintenance journal")
    temporary = file.with_name(file.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, (json.dumps(record, sort_keys=True) + "\n").encode())
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, file)
        if os.name != "nt":
            fd = os.open(file.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    finally:
        temporary.unlink(missing_ok=True)


_RETIREMENT_MARKER = ".textgenhub-retirement-deletion.json"


def _retirement_marker(target: Path, token: str, *, create: bool = False) -> bool:
    marker = target / _RETIREMENT_MARKER
    if not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{32}", token):
        return False
    if not _safe_components(marker, target):
        return False
    try:
        if create:
            fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            try:
                os.write(fd, token.encode("ascii"))
                os.fsync(fd)
            finally:
                os.close(fd)
        info = marker.lstat()
        return (stat.S_ISREG(info.st_mode) and not _is_reparse(marker, info) and
                info.st_size == 32 and marker.read_text(encoding="ascii") == token)
    except (OSError, UnicodeError):
        return False


def _remove_retired_profile(target: Path, token: str) -> None:
    # Preserve the ownership marker until every other child has been removed.
    if not _retirement_marker(target, token):
        raise ValueError("retirement_marker_unverified")
    for child in target.iterdir():
        if child.name == _RETIREMENT_MARKER:
            continue
        info = child.lstat()
        if _is_reparse(child, info):
            raise ValueError("retirement_reparse_point")
        if stat.S_ISDIR(info.st_mode):
            shutil.rmtree(child)
        elif stat.S_ISREG(info.st_mode):
            child.unlink()
        else:
            raise ValueError("retirement_unknown_file_type")
    if not _retirement_marker(target, token):
        raise ValueError("retirement_marker_changed")
    (target / _RETIREMENT_MARKER).unlink()
    target.rmdir()


def _known_cleanup_path(path: Path, kind: str) -> bool:
    data, errors = _registry()
    if errors or not data or not path.is_absolute():
        return False
    root = _profile_root()
    if not _inside(path, root) or not _safe_components(path, root):
        return False
    for record in data.get("metadata", {}).get("retiredSessions", []):
        if kind == "retired_profile" and Path(record["session"]["userDataDir"]) == path and path.parent == root:
            return True
    for session in data["sessions"]:
        profile = Path(session["userDataDir"])
        if profile.parent != root:
            continue
        if kind == "profile_cache" and any(path == profile / relative for relative in _CACHE_DIRS):
            return True
        if kind == "chromium_model" and path in (
            profile / "OptGuideOnDeviceModel", profile / "Default" / "OptGuideOnDeviceModel"
        ):
            return True
    return False


def _delete_cache_targets(manifest: dict[str, Any], operation_id: str) -> dict[str, Any]:
    def candidates(report):
        return ([dict(item, target_kind="profile_cache") for item in report["cache_cleanup_candidates"]
                 if item.get("selected_by_cache_budget") and item.get("eligible")]
                + report["lifecycle_cleanup_candidates"])

    disk_path = _profile_root() if _profile_root().exists() else _session_file().parent
    try:
        before_free = shutil.disk_usage(disk_path).free
    except OSError:
        before_free = None
    deleted = estimated = errors = 0
    blockers = []
    journal_file = _session_file().parent / "storage-maintenance-journal.json"
    pending = None
    try:
        if not _safe_components(journal_file, journal_file.parent):
            raise ValueError("unsafe_journal")
        if journal_file.exists():
            journal = json.loads(journal_file.read_text(encoding="utf-8"))
            if not isinstance(journal, dict) or journal.get("schema_version") != 1 or journal.get("state") not in ("intent", "completed"):
                raise ValueError("invalid_journal")
            if journal["state"] == "intent":
                pending = journal
    except (OSError, ValueError, TypeError):
        return {"deleted_targets": 0, "estimated_reclaimed_bytes": 0, "target_errors": 1,
                "blockers": ["maintenance_journal_unreadable_or_invalid"], "remaining_free_bytes": before_free}

    temporary_targets = _journal_temps() if not pending else []
    chosen = candidates(manifest)
    if pending:
        # Resume only a previously authorized target with the same filesystem identity.
        # A partial cache deletion may no longer exceed budget, so it remains blocked.
        chosen = [item for item in chosen if item["path"] == pending.get("path")
                  and item["target_kind"] == pending.get("kind")]
        try:
            old_path = Path(pending["path"])
            if not _known_cleanup_path(old_path, pending.get("kind")):
                raise ValueError("unsafe")
            try:
                old_path.lstat()
            except FileNotFoundError:
                pending["state"] = "completed"
                _maintenance_journal(pending)
                pending = None
                chosen = candidates(manifest)
        except (OSError, KeyError, TypeError, ValueError):
            chosen = []
        if pending and pending.get("kind") == "maintenance_temp":
            temp = Path(pending.get("path", ""))
            try:
                if (temp.parent != _session_file().parent or not re.fullmatch(
                        r"storage-maintenance-journal\.json\.[0-9a-f]{32}\.tmp", temp.name)
                        or not _safe_components(temp, temp.parent)):
                    raise ValueError("unsafe_temporary_target")
                if not temp.exists():
                    pending["state"] = "completed"
                    _maintenance_journal(pending)
                    pending = None
                    chosen = candidates(manifest)
                    info = None
                else:
                    info = temp.lstat()
                if info is not None and (not _verified_journal_temp(temp, pending.get("digest", "")) or
                        [info.st_dev, info.st_ino] != pending.get("identity") or
                        not _owns_maintenance(operation_id) or _active_lock_reasons(_session_file().parent)):
                    raise ValueError("interrupted_temp_identity_changed")
                if info is not None:
                    temp.unlink()
                    pending["state"] = "completed"
                    _maintenance_journal(pending)
                    deleted += 1
                    pending = None
                    chosen = candidates(manifest)
            except (OSError, ValueError):
                blockers.append("interrupted_temp_requires_review")
                errors += 1
                chosen = []
        if pending and not chosen:
            blockers.append("interrupted_target_requires_review")
            errors += 1
    for item in chosen:
        target = Path(item["path"])
        try:
            if not _owns_maintenance(operation_id):
                raise ValueError("maintenance_ownership_lost")
            fresh = inspect_storage(cleanup_plan=True, ignored_maintenance_operation=operation_id)
            if not fresh["quiescence"]["verified"] or _active_lock_reasons(_session_file().parent):
                raise ValueError("maintenance_not_quiescent")
            candidate = next((entry for entry in candidates(fresh)
                              if entry["path"] == str(target) and entry["target_kind"] == item["target_kind"]), None)
            if candidate is None or not _safe_components(target, _profile_root()):
                raise ValueError("target_no_longer_eligible")
            before = target.lstat()
            current = _scan_tree(target)
            after = target.lstat()
            identity = [before.st_dev, before.st_ino]
            if not before.st_ino:
                raise ValueError("target_filesystem_identity_unavailable")
            if (not current["complete"] or not current["allocated_complete"]
                    or identity != [after.st_dev, after.st_ino]
                    or not _safe_components(target, _profile_root())
                    or not _owns_maintenance(operation_id)
                    or _active_lock_reasons(_session_file().parent)):
                raise ValueError("target_identity_or_inventory_changed")
            if pending and (pending.get("identity") != identity or pending.get("path") != str(target)):
                raise ValueError("interrupted_target_identity_changed")
            if item["target_kind"] == "retired_profile":
                if pending:
                    if not _retirement_marker(target, pending.get("retirement_token")):
                        raise ValueError("interrupted_retirement_marker_unverified")
                    journal = dict(pending)
                else:
                    if (target / _RETIREMENT_MARKER).exists():
                        raise ValueError("unexpected_retirement_marker")
                    token = uuid.uuid4().hex
                    journal = {"schema_version": 1, "state": "intent", "operation_id": operation_id,
                               "path": str(target), "kind": item["target_kind"], "identity": identity,
                               "retirement_token": token}
                    _maintenance_journal(journal)
                    if not _retirement_marker(target, token, create=True):
                        raise ValueError("retirement_marker_creation_failed")
                _remove_retired_profile(target, journal["retirement_token"])
            else:
                journal = {"schema_version": 1, "state": "intent", "operation_id": operation_id,
                           "path": str(target), "kind": item["target_kind"], "identity": identity}
                _maintenance_journal(journal)
                shutil.rmtree(target)
            journal["state"] = "completed"
            _maintenance_journal(journal)
            pending = None
            estimated += current.get("allocated_bytes") or current["logical_bytes"]
            deleted += 1
        except (OSError, ValueError) as error:
            errors += 1
            blockers.append(str(error))
            # Never overwrite an unfinished journal with a different operation.
            break
    if not errors:
        # Only duplicate completed journal writes are provably disposable.
        for item in temporary_targets:
            try:
                target = Path(item["path"])
                if (not _owns_maintenance(operation_id) or _active_lock_reasons(_session_file().parent)
                        or not _verified_journal_temp(target, item["digest"])):
                    raise ValueError("temporary_target_changed")
                info = target.lstat()
                intent = {"schema_version": 1, "state": "intent", "operation_id": operation_id,
                          "path": str(target), "kind": "maintenance_temp", "digest": item["digest"],
                          "identity": [info.st_dev, info.st_ino]}
                _maintenance_journal(intent)
                target.unlink()
                intent["state"] = "completed"
                _maintenance_journal(intent)
                estimated += info.st_size
                deleted += 1
            except (OSError, ValueError) as error:
                errors += 1
                blockers.append(str(error))
                break
    try:
        after_free = shutil.disk_usage(disk_path).free
    except OSError:
        after_free = None
    return {"deleted_targets": deleted, "estimated_reclaimed_bytes": estimated,
            "free_space_delta_bytes": after_free - before_free if after_free is not None and before_free is not None else None,
            "remaining_free_bytes": after_free, "target_errors": errors, "blockers": blockers}



def cleanup_storage(*, apply: bool = False, if_low_space: bool = False) -> dict[str, Any]:
    if not apply:
        manifest = inspect_storage(cleanup_plan=True)
        manifest["mode"] = "dry-run"
        return manifest

    if if_low_space:
        report = inspect_storage(cleanup_plan=True)
        free = report["disk"]["free_bytes"]
        if free is None or free >= _min_free_bytes():
            report.update(mode="apply", applied=False,
                          apply_blocked_reasons=["disk_space_unavailable"] if free is None else ["space_threshold_not_crossed"])
            return report
    state_dir = _session_file().parent
    if not _safe_components(state_dir, Path(state_dir.anchor)):
        result = inspect_storage(cleanup_plan=True)
        result["mode"] = "apply"
        result["applied"] = False
        result["apply_blocked_reasons"] = ["unsafe_state_directory"]
        return result
    state_dir.mkdir(parents=True, exist_ok=True)
    lock = _lock_file()
    if lock.exists() and not _recover_stale_maintenance_lock(lock):
        result = inspect_storage(cleanup_plan=True)
        result["mode"] = "apply"
        result["applied"] = False
        result["apply_blocked_reasons"] = ["maintenance_lock_present_or_unverifiable"]
        return result

    operation_id = str(uuid.uuid4())
    started_ms = _current_process_start(os.getpid())
    if started_ms is None:
        result = inspect_storage(cleanup_plan=True)
        result["mode"] = "apply"
        result["applied"] = False
        result["apply_blocked_reasons"] = ["process_identity_unavailable"]
        return result
    record = {
        "schema_version": 1,
        "operation": "cache_cleanup",
        "operation_id": operation_id,
        "pid": os.getpid(),
        "process_started_ms": started_ms,
        "phase": "quiescing",
        "started_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        identity = _write_lock(lock, record, create=True)
    except FileExistsError:
        result = inspect_storage(cleanup_plan=True)
        result["mode"] = "apply"
        result["applied"] = False
        result["apply_blocked_reasons"] = ["maintenance_lock_race"]
        return result

    try:
        manifest = inspect_storage(
            cleanup_plan=True, ignored_maintenance_operation=operation_id
        )
        reasons = list(manifest["quiescence"]["reasons"])
        reasons.extend(_active_lock_reasons(state_dir))
        reasons = sorted(set(reasons))
        if reasons:
            manifest.update(mode="apply", applied=False, apply_blocked_reasons=reasons)
            return manifest
        record["phase"] = "applying"
        # Atomic replacement changes the inode; refresh the identity we own.
        temp = lock.with_name(f"{lock.name}.{operation_id}.tmp")
        fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, (json.dumps(record, sort_keys=True) + "\n").encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temp, lock)
        identity = (lock.stat().st_dev, lock.stat().st_ino)
        result = _delete_cache_targets(manifest, operation_id)
        manifest.update(mode="apply", applied=True, cleanup_result=result)
        return manifest
    finally:
        try:
            current = lock.lstat()
            if (current.st_dev, current.st_ino) == identity:
                lock.unlink()
        except OSError:
            pass


def _acquire_usage_lock(path: Path) -> Any:
    path.parent.mkdir(parents=True, exist_ok=True)
    stream = path.open("a+b")
    try:
        if os.name == "nt":
            import msvcrt

            stream.seek(0, os.SEEK_END)
            if stream.tell() == 0:
                stream.write(b"\0")
                stream.flush()
        else:
            import fcntl
    except OSError:
        stream.close()
        return None
    # ponytail: serialize these tiny JSON updates, but cap the generation
    # completion delay at one second; a stuck lock skips advisory accounting.
    deadline = time.monotonic() + 1
    while True:
        try:
            stream.seek(0)
            if os.name == "nt":
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return stream
        except OSError:
            if time.monotonic() >= deadline:
                stream.close()
                return None
            time.sleep(0.01)


def _record_generation(
    provider: str, succeeded: bool, free_bytes: int | None, below_threshold: bool
) -> None:
    try:
        state_dir = _session_file().parent
        state_dir.mkdir(parents=True, exist_ok=True)
        lock_stream = _acquire_usage_lock(state_dir / "storage-usage.guard")
        if lock_stream is None:
            return
        try:
            usage_file = state_dir / "storage-usage.json"
            try:
                usage = json.loads(usage_file.read_text(encoding="utf-8"))
                if not isinstance(usage, dict):
                    usage = {}
            except (OSError, ValueError):
                usage = {}
            providers = usage.setdefault("providers", {})
            if not isinstance(providers, dict):
                providers = usage["providers"] = {}
            item = providers.setdefault(provider, {"calls": 0, "succeeded": 0, "failed": 0,
                                                   "minimum_free_bytes": None})
            item["calls"] = int(item.get("calls", 0)) + 1
            status_key = "succeeded" if succeeded else "failed"
            item[status_key] = int(item.get(status_key, 0)) + 1
            item["low_space_calls"] = int(item.get("low_space_calls", 0)) + int(below_threshold)
            if free_bytes is not None:
                minimum = item.get("minimum_free_bytes")
                item["minimum_free_bytes"] = free_bytes if minimum is None else min(int(minimum), free_bytes)
            usage.update(schema_version=1, updated_at=datetime.now(timezone.utc).isoformat())
            try:
                temp = state_dir / f"storage-usage.{os.getpid()}.{uuid.uuid4().hex}.tmp"
                fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                try:
                    os.write(fd, (json.dumps(usage, sort_keys=True) + "\n").encode("utf-8"))
                    os.fsync(fd)
                finally:
                    os.close(fd)
                os.replace(temp, usage_file)
            finally:
                temp.unlink(missing_ok=True)
        finally:
            if os.name == "nt":
                import msvcrt

                lock_stream.seek(0)
                msvcrt.locking(lock_stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock_stream.fileno(), fcntl.LOCK_UN)
            lock_stream.close()
    except Exception:
        # Storage accounting is advisory and must never fail a successful request.
        return


class GenerationStorageCheck:
    """Cheap per-call disk check and bounded, content-free usage accounting."""

    def __init__(self, provider: str):
        self.provider = re.sub(r"[^a-z0-9_-]", "_", provider.casefold())[:40] or "unknown"
        self.free_bytes: int | None = None
        self.succeeded = False
        self.below_threshold = False

    def __enter__(self) -> "GenerationStorageCheck":
        try:
            root = _profile_root()
            if not root.exists():
                root = _session_file().parent
            self.free_bytes = shutil.disk_usage(root).free
            self.below_threshold = self.free_bytes < _min_free_bytes()
        except Exception:
            # Disk telemetry is advisory; a missing home/config path must never
            # turn an otherwise valid provider call into an error.
            pass
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.succeeded = exc_type is None
        _record_generation(self.provider, self.succeeded, self.free_bytes, self.below_threshold)


_generation_depth: contextvars.ContextVar[int] = contextvars.ContextVar(
    "textgenhub_generation_depth", default=0
)


@contextmanager
def _generation_operation():
    """Publish a lock before checking maintenance a second time.

    Maintenance publishes its marker before scanning operation locks. Either
    side therefore observes the other when both start concurrently.
    """
    state_dir = _session_file().parent
    if not _safe_components(state_dir, Path(state_dir.absolute().anchor)):
        raise RuntimeError("Unsafe TextGenHub state directory")
    state_dir.mkdir(parents=True, exist_ok=True)
    marker = _lock_file()
    def check_marker():
        try:
            marker.lstat()
        except FileNotFoundError:
            return
        raise RuntimeError("TextGenHub storage maintenance is in progress")
    check_marker()
    lock = state_dir / f"generation.{os.getpid()}.{uuid.uuid4().hex}.lock"
    identity = _write_lock(lock, {"operation": "generation", "pid": os.getpid()}, create=True)
    try:
        check_marker()
        yield
    finally:
        try:
            info = lock.lstat()
            if (info.st_dev, info.st_ino) == identity:
                lock.unlink()
        except FileNotFoundError:
            pass


@contextmanager
def generation_storage(provider: str):
    """Track only the outer call when public providers delegate to each other."""
    depth = _generation_depth.get()
    token = _generation_depth.set(depth + 1)
    try:
        if depth:
            yield
        else:
            with _generation_operation(), GenerationStorageCheck(provider):
                yield
    finally:
        _generation_depth.reset(token)


def track_generation(provider: str | None = None):
    def decorate(function):
        @wraps(function)
        def wrapped(*args, **kwargs):
            name = provider
            if name is None and args:
                name = getattr(args[0], "provider_name", None) or getattr(args[0], "name", None)
            name = name or function.__module__.rsplit(".", 1)[-1]
            with generation_storage(str(name)):
                return function(*args, **kwargs)

        return wrapped

    return decorate


def _permission_probe(path: Path) -> dict[str, Any]:
    """Request access handles without deleting, writing or changing ACLs."""
    if os.name != "nt":
        return {"owner_uid": path.stat().st_uid, "delete": os.access(path, os.W_OK),
                "parent_delete_child": os.access(path.parent, os.W_OK | os.X_OK),
                "method": "posix_access_advisory"}
    from ctypes import wintypes
    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    invalid = ctypes.c_void_p(-1).value

    def access(target, mask):
        handle = create(str(target), mask, 7, None, 3, 0x02200000, None)
        if handle == invalid:
            return {"allowed": False, "error": ctypes.get_last_error()}
        kernel.CloseHandle(handle)
        return {"allowed": True, "error": None}

    get_security = advapi.GetNamedSecurityInfoW
    get_security.argtypes = [wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD,
                             ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, ctypes.c_void_p,
                             ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    get_security.restype = wintypes.DWORD
    convert = advapi.ConvertSidToStringSidW
    convert.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.LPWSTR)]
    convert.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    owner, descriptor, sid = ctypes.c_void_p(), ctypes.c_void_p(), wintypes.LPWSTR()
    code = get_security(str(path), 1, 1, ctypes.byref(owner), None, None, None, ctypes.byref(descriptor))
    owner_sid = None
    if code == 0:
        try:
            if convert(owner, ctypes.byref(sid)):
                try:
                    owner_sid = sid.value
                finally:
                    kernel.LocalFree(ctypes.cast(sid, ctypes.c_void_p))
        finally:
            kernel.LocalFree(descriptor)
    return {"owner_sid": owner_sid, "owner_error": int(code) if code else None,
            "delete": access(path, 0x10000), "parent_delete_child": access(path.parent, 0x40),
            "add_file": access(path, 0x2) if path.is_dir() else None, "method": "windows_access_handles"}


def qualify_storage() -> dict[str, Any]:
    report = inspect_storage(cleanup_plan=True)
    targets = [dict(x, target_kind="profile_cache") for x in report["cache_cleanup_candidates"]
               if x.get("selected_by_cache_budget") and x.get("eligible")]
    targets += report["lifecycle_cleanup_candidates"] + report["verified_temporary_targets"]
    blockers = list(report["quiescence"]["reasons"])
    results = []
    for item in targets:
        target = Path(item["path"])
        issues = []
        probes = []
        # Bound qualification cost and fail closed if the complete tree cannot be checked.
        pending = [target]
        while pending:
            if len(probes) >= 10000:
                issues.append("permission_inventory_limit")
                break
            path = pending.pop()
            try:
                info = path.lstat()
                if _is_reparse(path, info):
                    issues.append("reparse_point")
                    continue
                permission = _permission_probe(path)
                probes.append((path, permission))
                if os.name == "nt":
                    if not permission.get("owner_sid"):
                        issues.append("owner_unavailable")
                    if not (permission["delete"]["allowed"] or permission["parent_delete_child"]["allowed"]):
                        issues.append("delete_access_denied")
                elif not permission["delete"] and not permission["parent_delete_child"]:
                    issues.append("delete_access_denied")
                if stat.S_ISDIR(info.st_mode):
                    pending.extend(path.iterdir())
            except OSError:
                issues.append("permission_inventory_unreadable")
        results.append({"path": str(target), "kind": item["target_kind"],
                        "allocated_bytes": item.get("allocated_bytes"),
                        "root_permissions": probes[0][1] if probes else None,
                        "checked_entries": len(probes), "blockers": sorted(set(issues))})
        blockers.extend(issues)
    try:
        state_permissions = _permission_probe(_session_file().parent)
        if os.name == "nt" and not state_permissions["add_file"]["allowed"]:
            blockers.append("journal_directory_write_denied")
    except OSError:
        state_permissions = None
        blockers.append("journal_directory_unavailable")
    skipped = [{"path": row["path"], "reasons": row.get("exclusion_reasons", [])}
               for row in report["entries"] + report["cache_cleanup_candidates"]
               if not row.get("eligible")]
    return {"schema_version": 1, "read_only": True, "disk": report["disk"],
            "estimated_reclaimable_bytes": sum(x["allocated_bytes"] or 0 for x in results),
            "targets": results, "skipped": skipped, "state_permissions": state_permissions,
            "blockers": sorted(set(blockers)), "qualification_ready": not blockers,
            "limitations": ["Access handles are point-in-time checks. Sharing violations and later ACL changes can still block deletion.",
                            "No deletion or write permission is exercised."]}


def format_summary(manifest: dict[str, Any]) -> str:
    summary = manifest.get("summary", {})
    disk = manifest.get("disk", {})
    free = disk.get("free_bytes")
    free_text = f"{free / (1024 ** 3):.2f} GiB free" if isinstance(free, int) else "free space unavailable"
    summary = (
        f"{free_text}; {summary.get('profile_directory_count', 0)} profile directories "
        f"({summary.get('registered_profile_count', 0)} registered, "
        f"{summary.get('unregistered_profile_count', 0)} ownership-unknown); "
        f"{summary.get('cache_targets_selected', 0)} cache targets selected "
        f"({summary.get('eligible_cache_targets', 0)} currently eligible)"
    )
    if "free_space_below_configured_minimum" in manifest.get("warnings", []):
        threshold = manifest.get("configuration", {}).get("minimum_free_bytes_warning", 0)
        summary += f"; WARNING: free space is below the configured {threshold / (1024 ** 3):.2f} GiB minimum"
    return summary
