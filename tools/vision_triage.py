from __future__ import annotations

import base64
import io
import json
import os
import shutil
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file

VALID_DECISIONS = {"KEPT", "REJECTED", "BORDERLINE"}
GATE_MAP = {"KEPT": "ACCEPT", "REJECTED": "REJECT", "BORDERLINE": "UNCERTAIN"}
SUPPORTED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".heic", ".heif"}
DEFAULT_CONCURRENCY = 4
MAX_CONCURRENCY = 16
MAX_BATCH_ITEMS = 512


def triage(_request, data):
    if data.get("imagePath"):
        image_path = guard_path(data["workspaceRoot"], data["imagePath"])
        return triage_one(data, image_path)
    return triage_batch(data)


def triage_one(data: dict, image_path: Path) -> dict:
    provider = data["provider"]
    context = data["context"]
    policy = data.get("visionPolicy") or {}

    if provider == "manual":
        result = {
            "decision": "BORDERLINE",
            "gateOutcome": "UNCERTAIN",
            "reason": "Manual review requested; no automated quality claim was made",
            "confidence": None,
            "source": "manual",
        }
        return attach_routing(data, image_path, result)
    if provider == "local_rule":
        return attach_routing(data, image_path, assess_local_quality(image_path, policy))
    if provider == "gemini":
        local_gate = assess_local_quality(image_path, policy) if policy.get("localQualityGate") == "shadow" else None
        result = gemini(image_path, context, policy)
        if local_gate is not None:
            result["shadowLocalGate"] = compact_shadow(local_gate)
        return attach_routing(data, image_path, result)
    if provider == "auto":
        gate_mode = policy.get("localQualityGate", "shadow")
        local_assessment = assess_local_quality(image_path, policy) if gate_mode != "disabled" else None
        if gate_mode == "enabled" and local_assessment is not None:
            if local_assessment["gateOutcome"] in ("ACCEPT", "REJECT"):
                return attach_routing(data, image_path, {**local_assessment, "gateMode": "enabled", "llmSkipped": True})
            if policy.get("uncertainAction") == "manual_review":
                result = {
                    "decision": "BORDERLINE",
                    "gateOutcome": "UNCERTAIN",
                    "reason": f"Local gate uncertain ({local_assessment['reason']}); routed to manual review",
                    "confidence": local_assessment["confidence"],
                    "source": "manual",
                    "gateMode": "enabled",
                    "perceptualHash": local_assessment.get("perceptualHash"),
                }
                return attach_routing(data, image_path, result)
        result = gemini(image_path, context, policy)
        if local_assessment is not None:
            result["shadowLocalGate"] = compact_shadow(local_assessment)
        result["gateMode"] = gate_mode
        return attach_routing(data, image_path, result)
    raise ToolError("INVALID_PROVIDER", "provider must be auto, gemini, local_rule, or manual")


def triage_batch(data: dict, worker=None) -> dict:
    image_paths = resolve_batch_images(data)
    if len(image_paths) > MAX_BATCH_ITEMS:
        raise ToolError("TRIAGE_BATCH_TOO_LARGE", f"Batch vision_triage is limited to {MAX_BATCH_ITEMS} images")
    concurrency = parse_concurrency(data.get("concurrency", DEFAULT_CONCURRENCY))
    workers = min(concurrency, max(1, len(image_paths)))
    started = time.monotonic()
    run_worker = worker or triage_one

    results: list[dict | None] = [None] * len(image_paths)
    failures: list[dict] = []

    def invoke(index: int, image_path: Path):
        if not image_path.is_file():
            raise ToolError("IMAGE_NOT_FOUND", "Input image does not exist")
        image_sha256 = sha256_file(image_path, 200 * 1024 * 1024)
        res = run_worker(data, image_path)
        return index, {
            **res,
            "imagePath": str(image_path),
            "imageSha256": image_sha256,
        }

    if image_paths:
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="vision-triage") as executor:
            futures = {executor.submit(invoke, index, item): (index, item) for index, item in enumerate(image_paths)}
            for future in as_completed(futures):
                index, item = futures[future]
                try:
                    _, outcome = future.result()
                    results[index] = outcome
                except ToolError as exc:
                    failures.append({"index": index, "imagePath": str(item), "code": exc.code, "message": str(exc)})
                except Exception as exc:
                    failures.append({"index": index, "imagePath": str(item), "code": "TRIAGE_FAILED", "message": str(exc)})

    failures.sort(key=lambda item: item["index"])
    kept_paths = []
    rejected_paths = []
    borderline_paths = []
    llm_skipped_count = 0
    for item in results:
        if not isinstance(item, dict):
            continue
        decision = item.get("decision")
        final_path = item.get("routedPath") or item.get("imagePath")
        if decision == "KEPT" and isinstance(final_path, str):
            kept_paths.append(final_path)
        elif decision == "REJECTED" and isinstance(final_path, str):
            rejected_paths.append(final_path)
        elif decision == "BORDERLINE" and isinstance(final_path, str):
            borderline_paths.append(final_path)
        if item.get("source") in ("local_rule", "manual"):
            llm_skipped_count += 1

    return {
        "mode": "batch",
        "totalCount": len(image_paths),
        "keptCount": len(kept_paths),
        "rejectedCount": len(rejected_paths),
        "borderlineCount": len(borderline_paths),
        "errorCount": len(failures),
        "llmSkippedCount": llm_skipped_count,
        "complete": not failures,
        "concurrency": workers if image_paths else 0,
        "durationMs": round((time.monotonic() - started) * 1000),
        "keptPaths": kept_paths,
        "rejectedPaths": rejected_paths,
        "borderlinePaths": borderline_paths,
        "results": results,
        "failures": failures,
    }


def resolve_batch_images(data: dict) -> list[Path]:
    raw_paths = data.get("imagePaths")
    source_dir_raw = data.get("sourceDir")
    if raw_paths is not None:
        if not isinstance(raw_paths, list):
            raise ToolError("TRIAGE_BATCH_INVALID", "imagePaths must be an array")
        return [guard_path(data["workspaceRoot"], item) for item in raw_paths]
    if isinstance(source_dir_raw, str) and source_dir_raw:
        source_dir = guard_path(data["workspaceRoot"], source_dir_raw)
        if not source_dir.is_dir():
            raise ToolError("SOURCE_NOT_DIRECTORY", "vision_triage sourceDir must be a directory")
        return sorted(
            item for item in source_dir.rglob("*")
            if item.is_file() and item.suffix.casefold() in SUPPORTED_EXTENSIONS
        )
    raise ToolError("TRIAGE_BATCH_INVALID", "Provide imagePath, imagePaths, or sourceDir")


def parse_concurrency(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_CONCURRENCY:
        raise ToolError("TRIAGE_BATCH_INVALID", f"concurrency must be an integer from 1 to {MAX_CONCURRENCY}")
    return value


def assess_local_quality(image_path: Path, policy: dict | None = None):
    policy = policy or {}
    reject_thresh = float(policy.get("blurRejectThreshold", 20.0))
    uncertain_thresh = float(policy.get("blurUncertainThreshold", 45.0))
    try:
        from PIL import Image, ImageFilter, ImageOps, ImageStat, UnidentifiedImageError
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "Pillow is required for local triage") from exc
    try:
        with Image.open(image_path) as opened:
            opened.verify()
        with Image.open(image_path) as opened:
            transposed = ImageOps.exif_transpose(opened)
            image = transposed.convert("L")
            width, height = image.size
            dhash = compute_dhash(image)
            if min(width, height) < 128:
                return {
                    "decision": "REJECTED",
                    "gateOutcome": "REJECT",
                    "reason": "Image resolution is too small for reliable foreground assessment",
                    "confidence": 0.95,
                    "source": "local_rule",
                    "perceptualHash": dhash,
                    "dimensions": {"width": width, "height": height},
                }
            center = image.crop((width // 4, height // 4, 3 * width // 4, 3 * height // 4))
            border_parts = [image.crop((0, 0, width, max(1, height // 5))), image.crop((0, 4 * height // 5, width, height))]
            center_edges = ImageStat.Stat(center.filter(ImageFilter.FIND_EDGES)).var[0]
            # Evaluate 3x3 patches so an off-center sharp subject against blurred bokeh is not penalized.
            patch_scores = []
            for row in range(3):
                for col in range(3):
                    box = (col * width // 3, row * height // 3, (col + 1) * width // 3, (row + 1) * height // 3)
                    patch_scores.append(ImageStat.Stat(image.crop(box).filter(ImageFilter.FIND_EDGES)).var[0])
            foreground_edges = max(center_edges, max(patch_scores))
            border_edges = sum(ImageStat.Stat(part.filter(ImageFilter.FIND_EDGES)).var[0] for part in border_parts) / len(border_parts)
            brightness = ImageStat.Stat(image).mean[0]
    except (OSError, UnidentifiedImageError) as exc:
        raise ToolError("CORRUPT_IMAGE", "Image could not be decoded") from exc

    metrics = {
        "centerEdges": round(center_edges, 2),
        "foregroundEdges": round(foreground_edges, 2),
        "borderEdges": round(border_edges, 2),
        "brightness": round(brightness, 2),
    }
    if brightness > 245 or brightness < 10:
        return {
            "decision": "REJECTED",
            "gateOutcome": "REJECT",
            "reason": "Severe overexposure or underexposure detected",
            "confidence": 0.9,
            "source": "local_rule",
            "perceptualHash": dhash,
            "metrics": metrics,
        }
    if foreground_edges < reject_thresh:
        return {
            "decision": "REJECTED",
            "gateOutcome": "REJECT",
            "reason": "Foreground subject appears strongly blurred",
            "confidence": 0.82,
            "source": "local_rule",
            "perceptualHash": dhash,
            "metrics": metrics,
        }
    if foreground_edges < uncertain_thresh:
        return {
            "decision": "BORDERLINE",
            "gateOutcome": "UNCERTAIN",
            "reason": "Foreground sharpness is uncertain",
            "confidence": 0.65,
            "source": "local_rule",
            "perceptualHash": dhash,
            "metrics": metrics,
        }
    reason = "Foreground is sharp enough"
    if border_edges < foreground_edges * 0.5:
        reason += "; soft background appears to be bokeh rather than foreground blur"
    return {
        "decision": "KEPT",
        "gateOutcome": "ACCEPT",
        "reason": reason,
        "confidence": 0.8,
        "source": "local_rule",
        "perceptualHash": dhash,
        "metrics": metrics,
    }


def gemini(image_path: Path, context: dict, policy: dict | None = None):
    policy = policy or {}
    try:
        from google import genai
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "google-genai is required for Gemini triage") from exc
    api_key = os.environ.get("GEMINI_API_KEY")
    model = os.environ.get("GEMINI_MODEL")
    if not api_key or not model:
        raise ToolError("CREDENTIAL_MISSING", "GEMINI_API_KEY and GEMINI_MODEL must be configured")

    encoded, original_dims, inference_dims, dhash = prepare_inference_image(
        image_path,
        max_dim=int(policy.get("maxInferenceDim", 1024)),
        quality=int(policy.get("inferenceJpegQuality", 85)),
    )
    schema = {
        "type": "object",
        "properties": {
            "decision": {"type": "string", "enum": sorted(VALID_DECISIONS)},
            "reason": {"type": "string"},
            "confidence": {"type": "number", "minimum": 0, "maximum": 1},
        },
        "required": ["decision", "reason", "confidence"],
    }
    prompt = (
        "Triage this training image. Distinguish a blurred foreground subject from harmless background bokeh. "
        "Reject strong glare, an absent target, or a blurred target. Use BORDERLINE whenever uncertain. "
        f"Context: {json.dumps(context, ensure_ascii=False)}"
    )
    max_output_tokens = policy.get("maxOutputTokens")
    kwargs: dict = {
        "model": model,
        "input": [{"type": "text", "text": prompt}, {"type": "image", "data": encoded, "mime_type": "image/jpeg"}],
        "response_format": {"type": "text", "mime_type": "application/json", "schema": schema},
    }
    if isinstance(max_output_tokens, int) and max_output_tokens > 0:
        kwargs["generation_config"] = {"max_output_tokens": max_output_tokens}

    try:
        client = genai.Client(api_key=api_key)
        response = client.interactions.create(**kwargs)
        result = json.loads(response.output_text)
    except Exception as exc:
        raise ToolError("GEMINI_API_ERROR", "Gemini triage failed; image was not accepted", {"error": str(exc)}) from exc
    if result.get("decision") not in VALID_DECISIONS or not isinstance(result.get("reason"), str) or not isinstance(result.get("confidence"), (int, float)):
        raise ToolError("GEMINI_INVALID_RESPONSE", "Gemini returned an invalid triage object")

    usage = extract_interaction_usage(getattr(response, "usage", None))
    return {
        **result,
        "gateOutcome": GATE_MAP[result["decision"]],
        "source": "gemini",
        "model": model,
        "requestId": getattr(response, "id", None) or f"gemini_{uuid.uuid4().hex}",
        "usage": usage,
        "originalDimensions": original_dims,
        "inferenceDimensions": inference_dims,
        **({"perceptualHash": dhash} if dhash else {}),
    }


def prepare_inference_image(image_path: Path, max_dim: int = 1024, quality: int = 85):
    try:
        from PIL import Image, ImageOps, UnidentifiedImageError
    except ImportError:
        raw = image_path.read_bytes()
        return base64.b64encode(raw).decode("ascii"), None, None, None
    try:
        with Image.open(image_path) as opened:
            opened.verify()
        with Image.open(image_path) as opened:
            image = ImageOps.exif_transpose(opened).convert("RGB")
            orig_w, orig_h = image.size
            dhash = compute_dhash(image.convert("L"))
            resized = image.copy()
            if max(orig_w, orig_h) > max_dim:
                resized.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
            inf_w, inf_h = resized.size
            buffer = io.BytesIO()
            resized.save(buffer, format="JPEG", quality=quality, optimize=True)
            encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
            return encoded, {"width": orig_w, "height": orig_h}, {"width": inf_w, "height": inf_h}, dhash
    except (OSError, UnidentifiedImageError) as exc:
        raise ToolError("CORRUPT_IMAGE", "Image could not be decoded") from exc


def extract_interaction_usage(raw_usage) -> dict:
    if raw_usage is None:
        return {
            "inputTokens": None,
            "outputTokens": None,
            "cachedInputTokens": None,
            "reasoningTokens": None,
            "totalTokens": None,
            "usageSource": "unknown",
        }
    def read_int(attr: str):
        val = raw_usage.get(attr) if isinstance(raw_usage, dict) else getattr(raw_usage, attr, None)
        return int(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else None

    input_tokens = read_int("total_input_tokens")
    output_tokens = read_int("total_output_tokens")
    cached_tokens = read_int("total_cached_tokens")
    thought_tokens = read_int("total_thought_tokens")
    total_tokens = read_int("total_tokens")
    if total_tokens is None and input_tokens is not None and output_tokens is not None:
        total_tokens = input_tokens + output_tokens
    return {
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cachedInputTokens": cached_tokens,
        "reasoningTokens": thought_tokens,
        "totalTokens": total_tokens,
        "usageSource": "provider" if total_tokens is not None else "unknown",
    }


def compute_dhash(gray_image) -> str:
    small = gray_image.resize((9, 8))
    pixels = list(small.getdata())
    bits = 0
    for row in range(8):
        offset = row * 9
        for col in range(8):
            bits = (bits << 1) | (1 if pixels[offset + col] > pixels[offset + col + 1] else 0)
    return f"{bits:016x}"


def compact_shadow(local_assessment: dict) -> dict:
    return {
        "decision": local_assessment["decision"],
        "gateOutcome": local_assessment["gateOutcome"],
        "reason": local_assessment["reason"],
        "confidence": local_assessment.get("confidence"),
        "perceptualHash": local_assessment.get("perceptualHash"),
    }


def attach_routing(data: dict, image_path: Path, result: dict) -> dict:
    routed = route_triaged_image(data, image_path, result.get("decision"))
    return {**result, **routed} if routed else result


def route_triaged_image(data: dict, image_path: Path, decision: str | None) -> dict:
    if decision not in VALID_DECISIONS:
        return {}
    workspace_root = data.get("workspaceRoot")
    if not isinstance(workspace_root, str) or not workspace_root or not image_path.is_file():
        return {}
    images_rel = ((data.get("workspaceConfig") or {}).get("paths") or {}).get("images") or "images"
    processed_dir = guard_path(workspace_root, str(Path(images_rel) / "processed"))
    borderline_dir = guard_path(workspace_root, str(Path(images_rel) / "borderline"), mutation=True)
    rejected_dir = guard_path(workspace_root, str(Path(images_rel) / "rejected"), mutation=True)

    target_dirs = {
        "REJECTED": rejected_dir,
        "BORDERLINE": borderline_dir,
        "KEPT": processed_dir,
    }
    target_dir = target_dirs[decision]
    in_processed = _is_under(image_path, processed_dir)
    in_borderline = _is_under(image_path, borderline_dir)
    in_rejected = _is_under(image_path, rejected_dir)

    if decision == "KEPT" and not in_borderline:
        return {}
    if _is_under(image_path, target_dir):
        return {"routedPath": str(image_path), "routedAction": f"already_in_{target_dir.name}"}

    target_dir.mkdir(parents=True, exist_ok=True)
    target = guard_path(workspace_root, str(target_dir / image_path.name), mutation=True)
    should_move = in_processed or in_borderline or in_rejected
    if should_move:
        shutil.move(str(image_path), str(target))
        action = "moved"
    else:
        shutil.copy2(str(image_path), str(target))
        action = "copied"
    return {"routedPath": str(target), "routedAction": action}


def _is_under(candidate: Path, parent: Path) -> bool:
    try:
        candidate.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


if __name__ == "__main__":
    run(triage)
