from __future__ import annotations

import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file

SUPPORTED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".heic", ".heif"}
DEFAULT_CONCURRENCY = 4
MAX_CONCURRENCY = 16
MAX_BATCH_ITEMS = 512


def process(_request, data):
    try:
        from PIL import Image, ImageOps, UnidentifiedImageError
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "Pillow is required for process_images") from exc
    try:
        from pillow_heif import register_heif_opener
        register_heif_opener()
    except ImportError:
        pass

    destination_dir = guard_path(data["workspaceRoot"], data["destinationDir"], mutation=True)
    destination_dir.mkdir(parents=True, exist_ok=True)
    max_pixels = int(data.get("maxPixels", 80_000_000))

    if data.get("imagePath"):
        source = guard_path(data["workspaceRoot"], data["imagePath"])
        return process_one(source, destination_dir, max_pixels, Image, ImageOps, UnidentifiedImageError)

    return process_batch(data, destination_dir, max_pixels, Image, ImageOps, UnidentifiedImageError)


def process_one(source: Path, destination_dir: Path, max_pixels: int, image_cls, image_ops_cls, invalid_error):
    if source.suffix.casefold() in {".heic", ".heif"}:
        try:
            import pillow_heif  # noqa: F401
        except ImportError as exc:
            raise ToolError("DEPENDENCY_MISSING", "pillow-heif is required for HEIC/HEIF input") from exc
    if not source.is_file():
        raise ToolError("IMAGE_NOT_FOUND", "Input image does not exist")
    original_hash = sha256_file(source, 200 * 1024 * 1024)
    reused = find_existing_processed(destination_dir, original_hash, image_cls, invalid_error)
    if reused is not None:
        existing_path, width, height = reused
        return {
            "source": "local-conversion-cache",
            "reused": True,
            "duplicateOf": str(existing_path),
            "originalPath": str(source),
            "processedPath": str(existing_path),
            "originalSha256": original_hash,
            "processedSha256": sha256_file(existing_path),
            "width": width,
            "height": height,
        }
    destination = destination_dir / f"{source.stem}-{original_hash[:12]}.jpg"
    temp = destination.with_name(f".{destination.stem}.{os.getpid()}.tmp")
    try:
        with image_cls.open(source) as opened:
            opened.verify()
        with image_cls.open(source) as opened:
            image = image_ops_cls.exif_transpose(opened)
            if image.width * image.height > max_pixels:
                raise ToolError("IMAGE_TOO_LARGE", f"Decoded image exceeds {max_pixels} pixels")
            image = image.convert("RGB")
            width, height = image.size
            image.save(temp, format="JPEG", quality=95, optimize=True)
        os.replace(temp, destination)
    except ToolError:
        temp.unlink(missing_ok=True)
        raise
    except (OSError, invalid_error) as exc:
        temp.unlink(missing_ok=True)
        raise ToolError("CORRUPT_IMAGE", "Image could not be decoded", {"error": str(exc)}) from exc
    return {
        "source": "local-conversion", "reused": False, "originalPath": str(source), "processedPath": str(destination),
        "originalSha256": original_hash, "processedSha256": sha256_file(destination), "width": width, "height": height,
    }


def process_batch(data, destination_dir: Path, max_pixels: int, image_cls, image_ops_cls, invalid_error):
    sources = resolve_batch_sources(data)
    if len(sources) > MAX_BATCH_ITEMS:
        raise ToolError("PROCESS_BATCH_TOO_LARGE", f"Batch process_images is limited to {MAX_BATCH_ITEMS} images")
    concurrency = parse_concurrency(data.get("concurrency", DEFAULT_CONCURRENCY))
    started = time.monotonic()

    results: list[dict | None] = [None] * len(sources)
    failures: list[dict] = []
    seen_hashes: dict[str, str] = {}
    work_items: list[tuple[int, Path, str]] = []
    deduplicated_count = 0

    for index, source in enumerate(sources):
        if not source.is_file():
            failures.append({"index": index, "originalPath": str(source), "code": "IMAGE_NOT_FOUND", "message": "Input image does not exist"})
            continue
        original_hash = sha256_file(source, 200 * 1024 * 1024)
        if original_hash in seen_hashes:
            deduplicated_count += 1
            results[index] = {
                "source": "batch-dedup",
                "reused": True,
                "duplicateOf": seen_hashes[original_hash],
                "originalPath": str(source),
                "originalSha256": original_hash,
                "skipped": True,
                "reason": "DUPLICATE_IN_BATCH",
            }
            continue
        seen_hashes[original_hash] = str(source)
        work_items.append((index, source, original_hash))

    workers = min(concurrency, max(1, len(work_items)))
    if work_items:
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="process-img") as executor:
            futures = {
                executor.submit(process_one, source, destination_dir, max_pixels, image_cls, image_ops_cls, invalid_error): (index, source)
                for index, source, _ in work_items
            }
            for future in as_completed(futures):
                index, source = futures[future]
                try:
                    results[index] = future.result()
                except ToolError as exc:
                    failures.append({"index": index, "originalPath": str(source), "code": exc.code, "message": str(exc)})
                except Exception as exc:
                    failures.append({"index": index, "originalPath": str(source), "code": "PROCESS_FAILED", "message": str(exc)})

    failures.sort(key=lambda item: item["index"])
    processed_paths = [
        item["processedPath"]
        for item in results
        if isinstance(item, dict) and isinstance(item.get("processedPath"), str)
    ]
    reused_count = sum(1 for item in results if isinstance(item, dict) and item.get("reused") is True)
    succeeded_count = sum(1 for item in results if isinstance(item, dict) and not item.get("skipped"))
    return {
        "source": "local-conversion",
        "mode": "batch",
        "totalCount": len(sources),
        "uniqueCount": len(work_items),
        "succeededCount": succeeded_count,
        "reusedCount": reused_count,
        "deduplicatedCount": deduplicated_count,
        "failureCount": len(failures),
        "complete": not failures,
        "concurrency": workers if work_items else 0,
        "durationMs": round((time.monotonic() - started) * 1000),
        "processedPaths": processed_paths,
        "results": results,
        "failures": failures,
    }


def resolve_batch_sources(data) -> list[Path]:
    raw_paths = data.get("imagePaths")
    source_dir_raw = data.get("sourceDir")
    if raw_paths is not None:
        if not isinstance(raw_paths, list) or not raw_paths:
            raise ToolError("PROCESS_BATCH_INVALID", "imagePaths must be a non-empty array")
        return [guard_path(data["workspaceRoot"], item) for item in raw_paths]
    if isinstance(source_dir_raw, str) and source_dir_raw:
        source_dir = guard_path(data["workspaceRoot"], source_dir_raw)
        if not source_dir.is_dir():
            raise ToolError("SOURCE_NOT_DIRECTORY", "process_images sourceDir must be a directory")
        return sorted(
            item for item in source_dir.rglob("*")
            if item.is_file() and item.suffix.casefold() in SUPPORTED_EXTENSIONS
        )
    raise ToolError("PROCESS_BATCH_INVALID", "Provide imagePath, imagePaths, or sourceDir")


def parse_concurrency(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_CONCURRENCY:
        raise ToolError("PROCESS_BATCH_INVALID", f"concurrency must be an integer from 1 to {MAX_CONCURRENCY}")
    return value


def find_existing_processed(destination_dir: Path, original_hash: str, image_cls, invalid_error):
    suffix = f"-{original_hash[:12]}.jpg"
    for candidate in sorted(destination_dir.glob(f"*{suffix}")):
        if not candidate.is_file():
            continue
        try:
            with image_cls.open(candidate) as opened:
                opened.verify()
            with image_cls.open(candidate) as opened:
                return candidate, opened.width, opened.height
        except (OSError, invalid_error):
            continue
    return None


if __name__ == "__main__":
    run(process)
