from __future__ import annotations

import time
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file

EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".heic", ".heif"}
MAX_FILE_BYTES = 200 * 1024 * 1024


def scan(_request, data):
    source = guard_path(data["workspaceRoot"], data["source"])
    if not source.is_dir():
        raise ToolError("SOURCE_NOT_DIRECTORY", "scan_images source must be a directory")
    stable_seconds = int(data.get("stableSeconds", 2))
    now = time.time()
    unique: dict[str, dict] = {}
    skipped: list[dict] = []
    for item in sorted(source.rglob("*")):
        if not item.is_file() or item.suffix.casefold() not in EXTENSIONS:
            continue
        before = item.stat()
        if now - before.st_mtime < stable_seconds:
            skipped.append({"path": str(item), "reason": "FILE_NOT_STABLE"})
            continue
        checksum = sha256_file(item, MAX_FILE_BYTES)
        previous = unique.get(checksum)
        if previous:
            skipped.append({"path": str(item), "reason": "DUPLICATE_SHA256", "duplicateOf": previous["path"]})
            continue
        unique[checksum] = {"path": str(item), "sha256": checksum, "size": before.st_size, "sourceId": None}
    return {"source": "local-filesystem", "images": list(unique.values()), "skipped": skipped, "count": len(unique)}


if __name__ == "__main__":
    run(scan)
