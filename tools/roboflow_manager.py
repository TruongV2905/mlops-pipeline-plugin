from __future__ import annotations

import json
import shutil
import uuid
from pathlib import Path

from common import ToolError, guard_path, require_env, resolve_under_root, run, sha256_file


def dispatch(_request, data):
    action = data["action"]
    if action == "verify_batch":
        return verify_batch(data)
    project = get_project(data)
    if action == "upload":
        return upload(project, data)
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


def upload(project, data):
    mapping = []
    failures = []
    seen = set()
    for raw_path in data["imagePaths"]:
        image = guard_path(data["workspaceRoot"], raw_path)
        checksum = sha256_file(image, 200 * 1024 * 1024)
        if checksum in seen:
            continue
        seen.add(checksum)
        try:
            response = project.upload(
                str(image),
                batch_name=data["batchId"],
                num_retry_uploads=2,
                tag_names=[f"sha256-{checksum[:16]}"],
                metadata={"sha256": checksum},
            )
            remote_id = _remote_id(response)
            mapping.append({"sha256": checksum, "remoteImageId": remote_id, "path": str(image)})
        except Exception as exc:
            failures.append({"sha256": checksum, "path": str(image), "error": str(exc)})
    return {"source": "roboflow-python-sdk", "mapping": mapping, "failures": failures, "complete": not failures}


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
    try:
        version = project.generate_version(data["settings"])
    except Exception as exc:
        raise ToolError("ROBOFLOW_VERSION_FAILED", "Roboflow dataset version generation failed", {"error": str(exc)}) from exc
    if isinstance(version, dict):
        version_id = version.get("version") or version.get("id") or _remote_id(version)
    else:
        version_id = getattr(version, "version", None) or getattr(version, "id", None) or _remote_id(version)
    if version_id is None or str(version_id).casefold() == "none":
        raise ToolError("ROBOFLOW_VERSION_ID_MISSING", "Roboflow created a version but did not return a usable version ID")
    return {
        "source": "roboflow-python-sdk", "versionId": str(version_id), "batchId": data["batchId"],
        "evidenceSha256": sha256_file(evidence), "previousDataRetention": "SDK_PROJECT_VERSION_SEMANTICS_NOT_COUNT_VERIFIED",
    }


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
