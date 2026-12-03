from __future__ import annotations

import contextlib
import hashlib
import json
import sys
from pathlib import Path

from common import ToolError, configure_ultralytics_for_sandbox, emit, guard_path, run, sha256_file


ALLOWED_CONFIG_KEYS = {"imgsz", "batch", "device", "workers", "conf", "iou", "seed"}


def evaluate(request, data):
    try:
        from ultralytics import YOLO
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "ultralytics is required for evaluation") from exc
    model_path = guard_path(data["workspaceRoot"], data["modelPath"])
    golden_yaml = guard_path(data["workspaceRoot"], data["goldenDataYaml"])
    if not model_path.is_file(): raise ToolError("MODEL_MISSING", "Evaluation model does not exist")
    if not golden_yaml.is_file(): raise ToolError("INVALID_GOLDEN_SET", "Golden data.yaml does not exist")
    actual_checksum = checksum_tree(golden_yaml.parent)
    if data["goldenChecksum"] != actual_checksum:
        raise ToolError(
            "INVALID_GOLDEN_SET",
            "Golden manifest checksum does not match the fixed set",
            {"expected": data["goldenChecksum"], "actual": actual_checksum, "actualChecksum": actual_checksum},
        )
    configure_ultralytics_for_sandbox(read_only_dataset=True)
    emit(request, "STAGE_PROGRESS", {"stage": "EVALUATING", "modelRole": data["modelRole"], "status": "STARTED"})
    allowed, ignored_keys = validate_eval_config(data["config"])
    eval_run_dir = guard_path(data["workspaceRoot"], str(Path(data["workspaceConfig"]["paths"]["runs"]) / request["runId"]), mutation=True)
    eval_run_dir.mkdir(parents=True, exist_ok=True)
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = YOLO(str(model_path)).val(
                data=str(golden_yaml),
                project=str(eval_run_dir),
                name=f"eval-{data['modelRole']}",
                exist_ok=True,
                **allowed,
            )
    except Exception as exc:
        raise ToolError("EVALUATION_FAILED", "Ultralytics evaluation failed", {"error": str(exc)}) from exc
    box = result.box
    names = result.names
    per_class = {}
    maps_value = getattr(box, "maps", None); maps = list(maps_value) if maps_value is not None else []
    precision_value = getattr(box, "p", None); precision = list(precision_value) if precision_value is not None else []
    recall_value = getattr(box, "r", None); recall = list(recall_value) if recall_value is not None else []
    name_items = names.items() if isinstance(names, dict) else enumerate(names)
    for index, class_name in name_items:
        per_class[str(class_name)] = {"map50_95": number_at(maps, index), "precision": number_at(precision, index), "recall": number_at(recall, index)}
    matrix = getattr(getattr(result, "confusion_matrix", None), "matrix", None)
    metrics = {
        "map50": float(box.map50), "map50_95": float(box.map), "precision": float(box.mp), "recall": float(box.mr),
        "perClass": per_class, "confusionMatrix": matrix.tolist() if hasattr(matrix, "tolist") else None,
    }
    emit(request, "EVAL_SUMMARY", {"modelRole": data["modelRole"], "goldenChecksum": actual_checksum, **metrics})
    final_checksum = checksum_tree(golden_yaml.parent)
    if final_checksum != actual_checksum:
        raise ToolError("GOLDEN_SET_MUTATED", "Evaluation changed protected Golden Test Set content", {"before": actual_checksum, "after": final_checksum})
    return {"source": "ultralytics-local", "modelRole": data["modelRole"], "modelPath": str(model_path), "modelSha256": sha256_file(model_path), "goldenChecksum": actual_checksum, "metrics": metrics, "ignoredConfigKeys": ignored_keys}


def validate_eval_config(config):
    if not isinstance(config, dict):
        raise ToolError("EVAL_CONFIG_INVALID", "Evaluation config must be an object")
    allowed = {key: value for key, value in config.items() if key in ALLOWED_CONFIG_KEYS}
    ignored_keys = sorted(set(config) - ALLOWED_CONFIG_KEYS)
    for key in ("imgsz", "batch"):
        if key in allowed and (isinstance(allowed[key], bool) or not isinstance(allowed[key], int) or allowed[key] < 1):
            raise ToolError("EVAL_CONFIG_INVALID", f"{key} must be a positive integer")
    for key in ("workers", "seed"):
        if key in allowed and (isinstance(allowed[key], bool) or not isinstance(allowed[key], int) or allowed[key] < 0):
            raise ToolError("EVAL_CONFIG_INVALID", f"{key} must be a non-negative integer")
    for key in ("conf", "iou"):
        if key in allowed and (isinstance(allowed[key], bool) or not isinstance(allowed[key], (int, float)) or not 0 <= allowed[key] <= 1):
            raise ToolError("EVAL_CONFIG_INVALID", f"{key} must be a number between 0 and 1")
    if "device" in allowed and (isinstance(allowed["device"], bool) or not isinstance(allowed["device"], (str, int))):
        raise ToolError("EVAL_CONFIG_INVALID", "device must be a string or integer")
    return allowed, ignored_keys


def checksum_tree(root: Path):
    digest = hashlib.sha256()
    for item in sorted(path for path in root.rglob("*") if path.is_file() and item_is_golden_content(path)):
        digest.update(item.relative_to(root).as_posix().encode("utf-8")); digest.update(b"\0"); digest.update(sha256_file(item).encode("ascii")); digest.update(b"\n")
    return digest.hexdigest()


def item_is_golden_content(path: Path):
    return path.suffix.casefold() != ".cache" and not path.name.casefold().endswith(".cache")


def number_at(values, index):
    try: return float(values[index])
    except (IndexError, TypeError, ValueError): return None


if __name__ == "__main__":
    run(evaluate)
