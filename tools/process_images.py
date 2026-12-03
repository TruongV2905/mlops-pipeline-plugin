from __future__ import annotations

import os
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file


def process(_request, data):
    try:
        from PIL import Image, ImageOps, UnidentifiedImageError
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "Pillow is required for process_images") from exc
    try:
        from pillow_heif import register_heif_opener
        register_heif_opener()
    except ImportError:
        if Path(data["imagePath"]).suffix.casefold() in {".heic", ".heif"}:
            raise ToolError("DEPENDENCY_MISSING", "pillow-heif is required for HEIC/HEIF input")
    source = guard_path(data["workspaceRoot"], data["imagePath"])
    destination_dir = guard_path(data["workspaceRoot"], data["destinationDir"], mutation=True)
    if not source.is_file():
        raise ToolError("IMAGE_NOT_FOUND", "Input image does not exist")
    destination_dir.mkdir(parents=True, exist_ok=True)
    original_hash = sha256_file(source, 200 * 1024 * 1024)
    reused = find_existing_processed(destination_dir, original_hash, Image, UnidentifiedImageError)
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
    temp = destination.with_suffix(".tmp")
    max_pixels = int(data.get("maxPixels", 80_000_000))
    try:
        with Image.open(source) as opened:
            opened.verify()
        with Image.open(source) as opened:
            image = ImageOps.exif_transpose(opened)
            if image.width * image.height > max_pixels:
                raise ToolError("IMAGE_TOO_LARGE", f"Decoded image exceeds {max_pixels} pixels")
            image = image.convert("RGB")
            width, height = image.size
            image.save(temp, format="JPEG", quality=95, optimize=True)
        os.replace(temp, destination)
    except ToolError:
        temp.unlink(missing_ok=True)
        raise
    except (OSError, UnidentifiedImageError) as exc:
        temp.unlink(missing_ok=True)
        raise ToolError("CORRUPT_IMAGE", "Image could not be decoded", {"error": str(exc)}) from exc
    return {
        "source": "local-conversion", "reused": False, "originalPath": str(source), "processedPath": str(destination),
        "originalSha256": original_hash, "processedSha256": sha256_file(destination), "width": width, "height": height,
    }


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
