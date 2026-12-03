"""Shared deterministic JSONL protocol, redaction, and workspace guards."""
from __future__ import annotations

import hashlib
import contextlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

SCHEMA_VERSION = "1.0"
MAX_REQUEST_BYTES = 2 * 1024 * 1024
SECRET_PATTERN = re.compile(r"(api[_-]?key|token|secret|authorization|credential|password)", re.I)
BEARER_PATTERN = re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]+", re.I)


class ToolError(Exception):
    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def read_request() -> dict[str, Any]:
    raw = sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1)
    if not raw:
        raise ToolError("REQUEST_MISSING", "Expected one JSON request on stdin")
    if len(raw) > MAX_REQUEST_BYTES:
        raise ToolError("REQUEST_TOO_LARGE", "Request exceeds the 2 MiB limit")
    try:
        request = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ToolError("REQUEST_INVALID_JSON", "Request is not valid UTF-8 JSON") from exc
    if not isinstance(request, dict) or request.get("schemaVersion") != SCHEMA_VERSION or request.get("type") != "TOOL_REQUEST":
        raise ToolError("REQUEST_INVALID", "Unsupported request envelope")
    for key in ("tool", "workspaceId", "runId", "traceId", "timestamp"):
        if not isinstance(request.get(key), str) or not request[key]:
            raise ToolError("REQUEST_INVALID", f"{key} must be a non-empty string")
    if not isinstance(request.get("data"), dict):
        raise ToolError("REQUEST_INVALID", "data must be an object")
    return request


def emit(request: dict[str, Any], event_type: str, data: dict[str, Any]) -> None:
    envelope = {
        "schemaVersion": SCHEMA_VERSION,
        "type": event_type,
        "workspaceId": request["workspaceId"],
        "runId": request["runId"],
        "traceId": request["traceId"],
        "timestamp": utc_now(),
        "data": redact(data),
    }
    print(json.dumps(envelope, ensure_ascii=False, separators=(",", ":")), file=sys.__stdout__, flush=True)


def run(handler: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]]) -> None:
    request: dict[str, Any] | None = None
    try:
        request = read_request()
        # Third-party SDKs often print progress. Keep stdout exclusively JSONL.
        with contextlib.redirect_stdout(sys.stderr):
            result = handler(request, request["data"])
        if not isinstance(result, dict):
            raise ToolError("INVALID_HANDLER_RESULT", "Tool handler must return an object")
        emit(request, "TOOL_RESULT", result)
    except ToolError as exc:
        if request is None:
            request = _diagnostic_identity()
        emit(request, "TOOL_ERROR", {"code": exc.code, "message": str(exc), "details": exc.details})
        raise SystemExit(2) from None
    except Exception as exc:  # keep stdout machine-readable; traceback belongs on stderr
        print(f"{type(exc).__name__}: {redact_text(str(exc))}", file=sys.stderr, flush=True)
        if request is None:
            request = _diagnostic_identity()
        emit(request, "TOOL_ERROR", {"code": "UNEXPECTED_TOOL_ERROR", "message": redact_text(str(exc))})
        raise SystemExit(1) from None


def guard_path(workspace_root: str, candidate: str, mutation: bool = False) -> Path:
    if not isinstance(candidate, str) or not candidate or "\x00" in candidate:
        raise ToolError("INVALID_PATH", "Path is invalid")
    root = Path(workspace_root).resolve(strict=True)
    requested = Path(candidate)
    if not requested.is_absolute():
        requested = root / requested
    target = _resolve_future(requested)
    try:
        relative = target.relative_to(root)
    except ValueError as exc:
        raise ToolError("WORKSPACE_ESCAPE", "Path resolves outside the selected workspace") from exc
    normalized = str(relative).replace("\\", "/").casefold()
    if mutation and (
        normalized == "golden_test_set"
        or normalized.startswith("golden_test_set/")
        or normalized in ("models/production/best.pt", "models/production")
        or "golden_test_set/".startswith(normalized + "/")
        or "models/production/best.pt".startswith(normalized + "/")
    ):
        raise ToolError("PROTECTED_PATH", "Mutation of protected evaluation or production artifacts is forbidden")
    return target


def resolve_under_root(root: Path, raw: str) -> Path | None:
    """Resolve dataset paths without allowing access outside ``root``.

    Roboflow exports commonly write split paths such as ``../train/images``
    even though the extracted directory is ``root/train/images``.  We first
    try the path literally, then retry after stripping only leading ``.`` and
    ``..`` components.  Every candidate must still resolve below ``root``.
    """
    if not isinstance(raw, str) or not raw or "\x00" in raw:
        return None
    root_resolved = root.resolve(strict=True)
    requested = Path(raw)
    candidates = [requested]
    if not requested.is_absolute():
        parts = list(requested.parts)
        while parts and parts[0] in (".", ".."):
            parts.pop(0)
        if parts and tuple(parts) != requested.parts:
            candidates.append(Path(*parts))
    for candidate in candidates:
        try:
            target = candidate.resolve() if candidate.is_absolute() else (root_resolved / candidate).resolve()
            target.relative_to(root_resolved)
        except (OSError, ValueError):
            continue
        if target.exists():
            return target
    return None


class _SerialPool:
    """Small ThreadPool-compatible adapter for restricted Windows sandboxes."""

    def __init__(self, processes: int | None = None, *_args, **_kwargs):
        self.processes = processes

    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc, _traceback):
        return False

    def imap(self, func=None, iterable=None, *args, **kwargs):
        fn, items = self._resolve_map_args(func, iterable, args, kwargs)
        return map(fn, items)

    def imap_unordered(self, func=None, iterable=None, *args, **kwargs):
        fn, items = self._resolve_map_args(func, iterable, args, kwargs)
        return map(fn, items)

    def map(self, func=None, iterable=None, *args, **kwargs):
        fn, items = self._resolve_map_args(func, iterable, args, kwargs)
        return list(map(fn, items))

    @staticmethod
    def _resolve_map_args(func, iterable, args, kwargs):
        fn = func or kwargs.get("func") or kwargs.get("function")
        if fn is None:
            raise TypeError("_SerialPool missing callable argument ('func'/'function')")
        items = iterable
        if items is None:
            if "iterable" in kwargs:
                items = kwargs["iterable"]
            elif args:
                items = args[0]
            else:
                raise TypeError("_SerialPool missing 'iterable' argument")
        return fn, items

    def close(self):
        pass

    def join(self):
        pass

    def terminate(self):
        pass


def _noop_save_dataset_cache_file(*args, **kwargs) -> None:
    """Skip writing *.cache to read-only datasets while keeping Ultralytics's in-memory contract."""
    cache = kwargs.get("x") if "x" in kwargs else (args[2] if len(args) > 2 else None)
    version = kwargs.get("version") if "version" in kwargs else (args[3] if len(args) > 3 else None)
    if isinstance(cache, dict) and version is not None:
        cache["version"] = version


def configure_ultralytics_for_sandbox(read_only_dataset: bool = False) -> bool:
    """Avoid named-pipe label scans and optional cache writes in restricted hosts.

    Ultralytics imports ``ThreadPool`` into ``ultralytics.data.dataset``.  Some
    Windows sandboxes deny the named-pipe operations used by that pool.  The
    serial adapter preserves the SDK's iterator contract at the cost of a
    slower first scan.  Golden-set evaluation also disables the SDK cache
    writer so the protected dataset remains byte-for-byte unchanged.
    """
    enabled = os.environ.get("MLOPS_SERIAL_DATASET_SCAN", "1" if os.name == "nt" else "0").casefold()
    if enabled not in ("1", "true", "yes", "on") and not read_only_dataset:
        return False
    try:
        from ultralytics.data import dataset as dataset_module
    except (ImportError, ModuleNotFoundError):
        return False
    if enabled in ("1", "true", "yes", "on"):
        dataset_module.ThreadPool = _SerialPool
    if read_only_dataset and hasattr(dataset_module, "save_dataset_cache_file"):
        dataset_module.save_dataset_cache_file = _noop_save_dataset_cache_file
    return True


def sha256_file(file_path: Path, max_bytes: int | None = None) -> str:
    digest = hashlib.sha256()
    total = 0
    with file_path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            total += len(chunk)
            if max_bytes is not None and total > max_bytes:
                raise ToolError("FILE_TOO_LARGE", f"File exceeds {max_bytes} bytes")
            digest.update(chunk)
    return digest.hexdigest()


def require_env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise ToolError("CREDENTIAL_MISSING", f"Required secret environment variable {name} is not configured")
    return value


def redact(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: "[REDACTED]" if SECRET_PATTERN.search(str(key)) else redact(item) for key, item in value.items()}
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, str):
        return redact_text(value)
    return value


def redact_text(value: str) -> str:
    value = BEARER_PATTERN.sub("Bearer [REDACTED]", value)
    return re.sub(r"((?:api[_-]?key|token|secret|password|authorization)[=:\s]+)[^&\s]+", r"\1[REDACTED]", value, flags=re.I)


def _resolve_future(target: Path) -> Path:
    missing: list[str] = []
    cursor = target
    while not cursor.exists():
        parent = cursor.parent
        if parent == cursor:
            raise ToolError("INVALID_PATH", "No existing path ancestor")
        missing.append(cursor.name)
        cursor = parent
    resolved = cursor.resolve(strict=True)
    for part in reversed(missing):
        resolved /= part
    return resolved


def _diagnostic_identity() -> dict[str, Any]:
    return {
        "workspaceId": "invalid-request",
        "runId": "invalid-request",
        "traceId": "invalid-request",
    }
