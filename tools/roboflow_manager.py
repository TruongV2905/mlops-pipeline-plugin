from __future__ import annotations

import contextlib
import json
import shutil
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from common import ToolError, guard_path, require_env, resolve_under_root, run, sha256_file

SUPPORTED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
DEFAULT_CONCURRENCY = 8
MAX_CONCURRENCY = 16
MAX_BATCH_ITEMS = 512


def dispatch(_request, data):
    action = data["action"]
    if action == "verify_batch":
        return verify_batch(data)
    with contextlib.redirect_stdout(sys.stderr):
        if action == "upload":
            return upload(None, data)
        project = get_project(data)
        if action == "generate_version":
            return generate_version(project, data)
        if action == "export_yolo":
            return export_yolo(project, data)
    raise ToolError("UNKNOWN_ACTION", f"Unsupported Roboflow action {action}")


def get_project(data):
    try:
        from roboflow import Roboflow
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "roboflow is required for cloud dataset actions") from exc
    config = data["workspaceConfig"].get("roboflow") or {}
    workspace_id = config.get("workspaceId")
    project_id = config.get("projectId")
    if not workspace_id or not project_id:
        raise ToolError("ROBOFLOW_CONFIG_MISSING", "Roboflow workspaceId/projectId are required in workspace config")
    try:
        return Roboflow(api_key=require_env("ROBOFLOW_API_KEY")).workspace(workspace_id).project(project_id)
    except Exception as exc:
        raise ToolError("ROBOFLOW_AUTH_FAILED", "Roboflow project could not be initialized", {"error": str(exc)}) from exc


def upload(project, data, project_factory=None, worker=None):
    raw_paths = resolve_upload_paths(data)
    if len(raw_paths) > MAX_BATCH_ITEMS:
        raise ToolError("ROBOFLOW_BATCH_TOO_LARGE", f"Roboflow batch upload is limited to {MAX_BATCH_ITEMS} images")
    concurrency = parse_concurrency(data.get("concurrency", DEFAULT_CONCURRENCY))
    started = time.monotonic()

    seen = set()
    unique_items: list[tuple[Path, str]] = []
    skipped_duplicate_count = 0
    for image in raw_paths:
        if not image.is_file():
            raise ToolError("IMAGE_NOT_FOUND", f"Upload image does not exist: {image}")
        checksum = sha256_file(image, 200 * 1024 * 1024)
        if checksum in seen:
            skipped_duplicate_count += 1
            continue
        seen.add(checksum)
        unique_items.append((image, checksum))

    workers = min(concurrency, max(1, len(unique_items)))
    factory = project_factory or (lambda: project if project is not None else get_project(data))
    local_state = threading.local()

    def get_thread_project():
        if not hasattr(local_state, "project"):
            local_state.project = factory()
        return local_state.project

    def upload_one(proj, image: Path, checksum: str):
        response = proj.upload(
            str(image),
            batch_name=data["batchId"],
            num_retry_uploads=2,
            tag_names=[f"sha256-{checksum[:16]}"],
            metadata={"sha256": checksum},
        )
        remote_id = _remote_id(response)
        return {"sha256": checksum, "remoteImageId": remote_id, "path": str(image)}

    run_worker = worker or upload_one
    ordered_mapping: list[dict | None] = [None] * len(unique_items)
    failures: list[dict] = []

    if unique_items:
        if workers == 1:
            proj = get_thread_project()
            for index, (image, checksum) in enumerate(unique_items):
                try:
                    ordered_mapping[index] = run_worker(proj, image, checksum)
                except Exception as exc:
                    failures.append({"index": index, "sha256": checksum, "path": str(image), "error": str(exc)})
        else:
            with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="roboflow-up") as executor:
                futures = {
                    executor.submit(lambda img=image, csum=checksum: run_worker(get_thread_project(), img, csum)): (index, image, checksum)
                    for index, (image, checksum) in enumerate(unique_items)
                }
                for future in as_completed(futures):
                    index, image, checksum = futures[future]
                    try:
                        ordered_mapping[index] = future.result()
                    except Exception as exc:
                        failures.append({"index": index, "sha256": checksum, "path": str(image), "error": str(exc)})

    mapping = [item for item in ordered_mapping if item is not None]
    failures.sort(key=lambda item: item["index"])
    remote_ids = [item["remoteImageId"] for item in mapping if item.get("remoteImageId")]
    return {
        "source": "roboflow-python-sdk",
        "mode": "batch" if len(unique_items) > 1 or bool(data.get("sourceDir")) else "single",
        "uploadedCount": len(mapping),
        "skippedDuplicateCount": skipped_duplicate_count,
        "failureCount": len(failures),
        "concurrency": workers if unique_items else 0,
        "durationMs": round((time.monotonic() - started) * 1000),
        "mapping": mapping,
        "remoteIds": remote_ids,
        "failures": failures,
        "complete": not failures,
    }


def resolve_upload_paths(data) -> list[Path]:
    image_paths = data.get("imagePaths")
    source_dir_raw = data.get("sourceDir")
    if image_paths is not None:
        if not isinstance(image_paths, list) or not image_paths:
            raise ToolError("ROBOFLOW_BATCH_INVALID", "imagePaths must be a non-empty array")
        return [guard_path(data["workspaceRoot"], item) for item in image_paths]
    if isinstance(source_dir_raw, str) and source_dir_raw:
        source_dir = guard_path(data["workspaceRoot"], source_dir_raw)
        if not source_dir.is_dir():
            raise ToolError("SOURCE_NOT_DIRECTORY", "roboflow_upload sourceDir must be a directory")
        return sorted(
            item for item in source_dir.rglob("*")
            if item.is_file() and item.suffix.casefold() in SUPPORTED_EXTENSIONS
        )
    raise ToolError("ROBOFLOW_BATCH_INVALID", "Provide imagePaths or sourceDir")


def parse_concurrency(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_CONCURRENCY:
        raise ToolError("ROBOFLOW_BATCH_INVALID", f"concurrency must be an integer from 1 to {MAX_CONCURRENCY}")
    return value


def verify_batch(data):
    remote_ids = set(data["remoteIds"])
    evidence_path = data.get("evidencePath")
    if not evidence_path:
        return {
            "verified": False, "source": "manual", "batchId": data["batchId"], "annotated": 0,
            "unannotated": len(remote_ids), "missingIds": sorted(remote_ids),
            "reason": "The verified SDK surface does not expose annotation completeness; provide a signed/exported evidence JSON file",
        }
    evidence = guard_path(data["workspaceRoot"], evidence_path)
    try:
        document = json.loads(evidence.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ToolError("INVALID_VERIFICATION_EVIDENCE", "Evidence file is not valid JSON") from exc
    if document.get("batchId") != data["batchId"] or not isinstance(document.get("images"), list):
        raise ToolError("INVALID_VERIFICATION_EVIDENCE", "Evidence batchId/images are invalid")
    statuses = {str(item.get("remoteImageId")): item.get("annotated") is True for item in document["images"] if isinstance(item, dict)}
    missing = sorted(remote_ids - statuses.keys())
    annotated = sorted(item for item in remote_ids if statuses.get(item) is True)
    unannotated = sorted(item for item in remote_ids if item in statuses and not statuses[item])
    verified = not missing and not unannotated and len(annotated) == len(remote_ids)
    return {
        "verified": verified, "source": "manual_evidence", "batchId": data["batchId"], "annotated": len(annotated),
        "unannotated": len(unannotated), "missingIds": missing, "evidencePath": str(evidence), "evidenceSha256": sha256_file(evidence),
    }


def generate_version(project, data):
    evidence = guard_path(data["workspaceRoot"], data["evidencePath"])
    try:
        document = json.loads(evidence.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ToolError("INVALID_VERIFICATION_EVIDENCE", "Evidence file is not valid JSON") from exc
    if document.get("batchId") != data["batchId"] or not isinstance(document.get("expectedRemoteIds"), list) or not isinstance(document.get("images"), list):
        raise ToolError("INVALID_VERIFICATION_EVIDENCE", "Evidence requires batchId, expectedRemoteIds, and images")
    expected = {str(item) for item in document["expectedRemoteIds"]}
    statuses = {str(item.get("remoteImageId")): item.get("annotated") is True for item in document["images"] if isinstance(item, dict)}
    if not expected or set(statuses) != expected or not all(statuses.values()):
        raise ToolError("BATCH_NOT_VERIFIED", "Every expected remote image must have explicit annotated=true evidence")
    settings = normalize_version_settings(data.get("settings"))
    try:
        version = project.generate_version(settings)
    except Exception as exc:
        raise ToolError("ROBOFLOW_VERSION_FAILED", "Roboflow dataset version generation failed", {"error": str(exc)}) from exc
    if isinstance(version, (int, str)) and not isinstance(version, bool):
        version_id = str(version).strip()
    elif isinstance(version, dict):
        version_id = version.get("version") or version.get("id") or _remote_id(version)
    else:
        version_id = getattr(version, "version", None) or getattr(version, "id", None) or _remote_id(version)
    if not version_id or str(version_id).casefold() == "none":
        raise ToolError("ROBOFLOW_VERSION_ID_MISSING", "Roboflow created a version but did not return a usable version ID")
    return {
        "source": "roboflow-python-sdk", "versionId": str(version_id), "batchId": data["batchId"],
        "appliedSettings": settings,
        "evidenceSha256": sha256_file(evidence), "previousDataRetention": "SDK_PROJECT_VERSION_SEMANTICS_NOT_COUNT_VERIFIED",
    }


def normalize_version_settings(raw_settings) -> dict:
    settings = dict(raw_settings) if isinstance(raw_settings, dict) else {}
    if settings.get("preprocessing") is None:
        settings["preprocessing"] = {
            "auto-orient": True,
            "resize": {"width": 640, "height": 640, "format": "Stretch to"},
        }
    if settings.get("augmentation") is None:
        settings["augmentation"] = {}
    return settings


def export_yolo(project, data):
    version_value, canonical_version_id = normalize_version_id(
        data["versionId"],
        ((data.get("workspaceConfig") or {}).get("roboflow") or {}).get("projectId"),
    )
    destination = guard_path(data["workspaceRoot"], data["destination"], mutation=True)
    if destination.exists():
        if not destination.is_dir() or any(destination.iterdir()):
            raise ToolError("VERSION_IMMUTABLE", "Export destination already exists and is not empty")
        destination.rmdir()
    destination.parent.mkdir(parents=True, exist_ok=True)
    staging = destination.with_name(f".{destination.name}.{uuid.uuid4().hex}.partial")
    try:
        project.version(version_value).download("yolov11", location=str(staging), overwrite=True)
        yaml_path = normalize_data_yaml(staging)
        split_info = ensure_val_split_if_missing(yaml_path)
        staging.rename(destination)
    except Exception as exc:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        if isinstance(exc, ToolError):
            raise
        raise ToolError("ROBOFLOW_EXPORT_FAILED", "Roboflow YOLO export failed", {"error": str(exc)}) from exc
    final_yaml = destination / yaml_path.relative_to(staging)
    return {
        "source": "roboflow-python-sdk", "versionId": canonical_version_id,
        "exportPath": str(destination), "dataYaml": str(final_yaml), "datasetLocation": str(destination),
        **split_info,
    }


def normalize_version_id(raw_version_id, configured_project_id=None):
    raw = str(raw_version_id).strip().strip("/")
    parts = raw.split("/")
    if len(parts) == 1:
        version = parts[0]
    elif len(parts) == 2:
        project_id, version = parts
        if configured_project_id and project_id != str(configured_project_id):
            raise ToolError("ROBOFLOW_VERSION_ID_INVALID", "Roboflow version project does not match workspace configuration")
    else:
        raise ToolError("ROBOFLOW_VERSION_ID_INVALID", "Roboflow versionId must be a positive version number or <project>/<version>")
    if not version.isdigit() or int(version) < 1:
        raise ToolError("ROBOFLOW_VERSION_ID_INVALID", "Roboflow versionId must end with a positive numeric version")
    canonical = str(int(version))
    return int(canonical), canonical


def normalize_data_yaml(root: Path) -> Path:
    try:
        import yaml
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "PyYAML is required to normalize a Roboflow export") from exc
    yaml_path = next(root.rglob("data.yaml"), None)
    if yaml_path is None:
        raise ToolError("DATA_YAML_MISSING", "Roboflow export completed without data.yaml")
    try:
        original = yaml_path.read_text(encoding="utf-8")
        config = yaml.safe_load(original) or {}
    except Exception as exc:
        raise ToolError("DATA_YAML_INVALID", "Roboflow data.yaml could not be parsed", {"error": str(exc)}) from exc
    if not isinstance(config, dict):
        raise ToolError("DATA_YAML_INVALID", "Roboflow data.yaml root must be a mapping")
    changed = False
    for split in ("train", "val", "test"):
        if split not in config:
            continue
        was_list = isinstance(config[split], list)
        raw_values = config[split] if was_list else [config[split]]
        fixed = []
        for raw in raw_values:
            if not isinstance(raw, str):
                raise ToolError("SPLIT_INVALID", f"Roboflow {split} path must be a string")
            target = resolve_under_root(root, raw)
            if target is None:
                changed = True
                continue
            relative = target.relative_to(root.resolve()).as_posix()
            changed = changed or relative != raw
            fixed.append(relative)
        if fixed:
            config[split] = fixed if was_list else fixed[0]
        else:
            del config[split]
            changed = True
    if changed:
        original_path = yaml_path.with_suffix(".yaml.orig")
        if not original_path.exists():
            original_path.write_text(original, encoding="utf-8")
        yaml_path.write_text(yaml.safe_dump(config, sort_keys=False, allow_unicode=True), encoding="utf-8")
    return yaml_path


def ensure_val_split_if_missing(yaml_path: Path) -> dict:
    import yaml

    dataset_root = yaml_path.parent
    raw_text = yaml_path.read_text(encoding="utf-8")
    config = yaml.safe_load(raw_text) or {}
    if not isinstance(config, dict):
        return {"autoSplitValFromTrain": False}

    val_images = _collect_split_images(dataset_root, config.get("val"))
    if val_images:
        return {"autoSplitValFromTrain": False}

    train_images = _collect_split_images(dataset_root, config.get("train"))
    if not train_images:
        return {"autoSplitValFromTrain": False}
    if len(train_images) < 2:
        raise ToolError(
            "SPLIT_MISSING",
            "Roboflow export has no validation split and fewer than 2 training images; add at least 2 annotated images or enable a valid split on Roboflow",
        )

    val_count = min(len(train_images) - 1, max(1, round(len(train_images) * 0.2)))
    selected_indices = {int(i * len(train_images) / val_count) for i in range(val_count)}
    cursor = len(train_images) - 1
    while len(selected_indices) < val_count and cursor >= 0:
        selected_indices.add(cursor)
        cursor -= 1

    val_images_dir = dataset_root / "val" / "images"
    val_labels_dir = dataset_root / "val" / "labels"
    val_images_dir.mkdir(parents=True, exist_ok=True)
    val_labels_dir.mkdir(parents=True, exist_ok=True)

    for index in sorted(selected_indices):
        img = train_images[index]
        target_img = _unique_target(val_images_dir, img.name)
        shutil.move(str(img), str(target_img))
        src_label = _label_for_image(img)
        if src_label.is_file():
            target_label = (val_labels_dir / target_img.name).with_suffix(".txt")
            shutil.move(str(src_label), str(target_label))

    config["val"] = "val/images"
    original_path = yaml_path.with_suffix(".yaml.orig")
    if not original_path.exists():
        original_path.write_text(raw_text, encoding="utf-8")
    yaml_path.write_text(yaml.safe_dump(config, sort_keys=False, allow_unicode=True), encoding="utf-8")
    return {
        "autoSplitValFromTrain": True,
        "splitCounts": {"train": len(train_images) - len(selected_indices), "val": len(selected_indices)},
    }


def _collect_split_images(dataset_root: Path, split_value) -> list[Path]:
    if not split_value:
        return []
    values = split_value if isinstance(split_value, list) else [split_value]
    found: list[Path] = []
    for raw in values:
        if not isinstance(raw, str):
            continue
        target = resolve_under_root(dataset_root, raw)
        if target is None:
            continue
        if target.is_dir():
            found.extend(item for item in target.rglob("*") if item.is_file() and item.suffix.casefold() in SUPPORTED_EXTENSIONS)
        elif target.is_file() and target.suffix.casefold() == ".txt":
            for line in target.read_text(encoding="utf-8-sig").splitlines():
                stripped = line.strip()
                if not stripped:
                    continue
                item = resolve_under_root(dataset_root, stripped)
                if item is not None and item.is_file() and item.suffix.casefold() in SUPPORTED_EXTENSIONS:
                    found.append(item)
    return sorted(set(found))


def _label_for_image(image: Path) -> Path:
    parts = list(image.parts)
    indices = [index for index, part in enumerate(parts) if part.casefold() == "images"]
    if indices:
        parts[indices[-1]] = "labels"
        return Path(*parts).with_suffix(".txt")
    return image.with_suffix(".txt")


def _unique_target(directory: Path, name: str) -> Path:
    candidate = directory / name
    if not candidate.exists():
        return candidate
    stem = Path(name).stem
    suffix = Path(name).suffix
    counter = 1
    while True:
        alt = directory / f"{stem}_{counter}{suffix}"
        if not alt.exists():
            return alt
        counter += 1


def _remote_id(value):
    if isinstance(value, list) and value:
        return _remote_id(value[0])
    if isinstance(value, dict):
        if isinstance(value.get("image"), dict) and value["image"].get("id"):
            return str(value["image"]["id"])
        for key in ("id", "imageId", "success"):
            if value.get(key) not in (None, True, False):
                return str(value[key])
    for key in ("id", "image_id"):
        item = getattr(value, key, None)
        if item:
            return str(item)
    return None


if __name__ == "__main__":
    run(dispatch)
