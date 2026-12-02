from __future__ import annotations

import base64
import io
import json
import os
import uuid
from pathlib import Path

from common import ToolError, guard_path, run

VALID_DECISIONS = {"KEPT", "REJECTED", "BORDERLINE"}
GATE_MAP = {"KEPT": "ACCEPT", "REJECTED": "REJECT", "BORDERLINE": "UNCERTAIN"}


def triage(_request, data):
    image_path = guard_path(data["workspaceRoot"], data["imagePath"])
    provider = data["provider"]
    context = data["context"]
    policy = data.get("visionPolicy") or {}

    if provider == "manual":
        return {
            "decision": "BORDERLINE",
            "gateOutcome": "UNCERTAIN",
            "reason": "Manual review requested; no automated quality claim was made",
            "confidence": None,
            "source": "manual",
        }
    if provider == "local_rule":
        return assess_local_quality(image_path, policy)
    if provider == "gemini":
        local_gate = assess_local_quality(image_path, policy) if policy.get("localQualityGate") == "shadow" else None
        result = gemini(image_path, context, policy)
        if local_gate is not None:
            result["shadowLocalGate"] = compact_shadow(local_gate)
        return result
    if provider == "auto":
        gate_mode = policy.get("localQualityGate", "shadow")
        local_assessment = assess_local_quality(image_path, policy) if gate_mode != "disabled" else None
        if gate_mode == "enabled" and local_assessment is not None:
            if local_assessment["gateOutcome"] in ("ACCEPT", "REJECT"):
                return {**local_assessment, "gateMode": "enabled", "llmSkipped": True}
            if policy.get("uncertainAction") == "manual_review":
                return {
                    "decision": "BORDERLINE",
                    "gateOutcome": "UNCERTAIN",
                    "reason": f"Local gate uncertain ({local_assessment['reason']}); routed to manual review",
                    "confidence": local_assessment["confidence"],
                    "source": "manual",
                    "gateMode": "enabled",
                    "perceptualHash": local_assessment.get("perceptualHash"),
                }
        result = gemini(image_path, context, policy)
        if local_assessment is not None:
            result["shadowLocalGate"] = compact_shadow(local_assessment)
        result["gateMode"] = gate_mode
        return result
    raise ToolError("INVALID_PROVIDER", "provider must be auto, gemini, local_rule, or manual")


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


if __name__ == "__main__":
    run(triage)
