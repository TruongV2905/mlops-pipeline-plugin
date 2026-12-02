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
    tm = data.get("workspaceConfig", {}).get("tokenManagement") or {}
    hamming_threshold = int((tm.get("vision") or {}).get("nearDuplicateHammingThreshold", 6))
    now = time.time()
    unique: dict[str, dict] = {}
    skipped: list[dict] = []
    near_duplicates: list[dict] = []
    seen_hashes: list[tuple[str, str]] = []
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
        entry: dict = {"path": str(item), "sha256": checksum, "size": before.st_size, "sourceId": None}
        dhash = optional_dhash(item)
        if dhash is not None:
            entry["perceptualHash"] = dhash
            match = find_near_duplicate(dhash, seen_hashes, hamming_threshold)
            if match is not None:
                entry["nearDuplicateOf"] = match[0]
                entry["nearDuplicateDistance"] = match[1]
                near_duplicates.append({"path": str(item), "nearDuplicateOf": match[0], "distance": match[1]})
            seen_hashes.append((str(item), dhash))
        unique[checksum] = entry
    return {
        "source": "local-filesystem",
        "images": list(unique.values()),
        "skipped": skipped,
        "nearDuplicates": near_duplicates,
        "count": len(unique),
    }


def optional_dhash(image_path: Path) -> str | None:
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return None
    try:
        with Image.open(image_path) as opened:
            gray = ImageOps.exif_transpose(opened).convert("L").resize((9, 8))
            pixels = list(gray.getdata())
            bits = 0
            for row in range(8):
                offset = row * 9
                for col in range(8):
                    bits = (bits << 1) | (1 if pixels[offset + col] > pixels[offset + col + 1] else 0)
            return f"{bits:016x}"
    except Exception:
        return None


def find_near_duplicate(candidate: str, existing: list[tuple[str, str]], threshold: int):
    c_val = int(candidate, 16)
    for other_path, other_hash in existing:
        dist = (c_val ^ int(other_hash, 16)).bit_count()
        if dist <= threshold:
            return other_path, dist
    return None


if __name__ == "__main__":
    run(scan)
