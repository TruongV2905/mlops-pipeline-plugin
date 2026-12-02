from __future__ import annotations

import base64
import json
import mimetypes
import os
from pathlib import Path

from common import ToolError, guard_path, run

VALID_DECISIONS = {"KEPT", "REJECTED", "BORDERLINE"}


def triage(_request, data):
    image_path = guard_path(data["workspaceRoot"], data["imagePath"])
    provider = data["provider"]
    context = data["context"]
    if provider == "manual":
        return {"decision": "BORDERLINE", "reason": "Manual review requested; no automated quality claim was made", "confidence": None, "source": "manual"}
    if provider == "local_rule":
        return local_rule(image_path)
    if provider == "gemini":
        return gemini(image_path, context)
    raise ToolError("INVALID_PROVIDER", "provider must be gemini, local_rule, or manual")


def local_rule(image_path: Path):
    try:
        from PIL import Image, ImageFilter, ImageStat, UnidentifiedImageError
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "Pillow is required for local triage") from exc
    try:
        with Image.open(image_path) as opened:
            image = opened.convert("L")
            width, height = image.size
            if min(width, height) < 128:
                return {"decision": "REJECTED", "reason": "Image resolution is too small for reliable foreground assessment", "confidence": 0.95, "source": "local_rule"}
            center = image.crop((width // 4, height // 4, 3 * width // 4, 3 * height // 4))
            border_parts = [image.crop((0, 0, width, height // 5)), image.crop((0, 4 * height // 5, width, height))]
            center_edges = ImageStat.Stat(center.filter(ImageFilter.FIND_EDGES)).var[0]
            border_edges = sum(ImageStat.Stat(part.filter(ImageFilter.FIND_EDGES)).var[0] for part in border_parts) / len(border_parts)
            brightness = ImageStat.Stat(image).mean[0]
    except (OSError, UnidentifiedImageError) as exc:
        raise ToolError("CORRUPT_IMAGE", "Image could not be decoded") from exc
    if brightness > 245:
        return {"decision": "REJECTED", "reason": "Severe overexposure detected", "confidence": 0.9, "source": "local_rule"}
    if center_edges < 20:
        return {"decision": "REJECTED", "reason": "Foreground center appears strongly blurred", "confidence": 0.82, "source": "local_rule"}
    if center_edges < 45:
        return {"decision": "BORDERLINE", "reason": "Foreground sharpness is uncertain", "confidence": 0.65, "source": "local_rule"}
    reason = "Foreground is sharp enough"
    if border_edges < center_edges * 0.5:
        reason += "; soft background appears to be bokeh rather than foreground blur"
    return {"decision": "KEPT", "reason": reason, "confidence": 0.78, "source": "local_rule"}


def gemini(image_path: Path, context: dict):
    try:
        from google import genai
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "google-genai is required for Gemini triage") from exc
    api_key = os.environ.get("GEMINI_API_KEY")
    model = os.environ.get("GEMINI_MODEL")
    if not api_key or not model:
        raise ToolError("CREDENTIAL_MISSING", "GEMINI_API_KEY and GEMINI_MODEL must be configured")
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
        f"Workspace context: {json.dumps(context, ensure_ascii=False)}"
    )
    mime = mimetypes.guess_type(image_path.name)[0] or "image/jpeg"
    encoded = base64.b64encode(image_path.read_bytes()).decode("ascii")
    try:
        client = genai.Client(api_key=api_key)
        response = client.interactions.create(
            model=model,
            input=[{"type": "text", "text": prompt}, {"type": "image", "data": encoded, "mime_type": mime}],
            response_format={"type": "text", "mime_type": "application/json", "schema": schema},
        )
        result = json.loads(response.output_text)
    except Exception as exc:
        raise ToolError("GEMINI_API_ERROR", "Gemini triage failed; image was not accepted", {"error": str(exc)}) from exc
    if result.get("decision") not in VALID_DECISIONS or not isinstance(result.get("reason"), str) or not isinstance(result.get("confidence"), (int, float)):
        raise ToolError("GEMINI_INVALID_RESPONSE", "Gemini returned an invalid triage object")
    return {**result, "source": "gemini", "model": model}


if __name__ == "__main__":
    run(triage)
