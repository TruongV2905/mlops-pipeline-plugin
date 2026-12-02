from __future__ import annotations

import hashlib
from collections import Counter, defaultdict
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def audit(_request, data):
    try:
        import yaml
        from PIL import Image, UnidentifiedImageError
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "PyYAML and Pillow are required for dataset audit") from exc
    root = guard_path(data["workspaceRoot"], data["datasetPath"])
    yaml_path = root / "data.yaml" if root.is_dir() else root
    root = yaml_path.parent
    if not yaml_path.is_file():
        raise ToolError("DATA_YAML_MISSING", "Dataset data.yaml is missing")
    try:
        config = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ToolError("DATA_YAML_INVALID", "data.yaml could not be parsed", {"error": str(exc)}) from exc
    classes = parse_classes(config)
    expected = data["workspaceConfig"]["classes"]
    findings = []
    if classes != expected:
        findings.append(issue("CLASS_MAPPING_MISMATCH", f"data.yaml classes {classes} do not match workspace classes {expected}"))
    split_files: dict[str, list[Path]] = {}
    for split in ("train", "val", "test"):
        if split not in config:
            if split != "test": findings.append(issue("SPLIT_MISSING", f"Required split {split} is missing"))
            continue
        try:
            split_files[split] = resolve_images(root, config[split])
        except ToolError as exc:
            findings.append(issue(exc.code, str(exc), split=split))
            split_files[split] = []
    class_counts = Counter()
    hashes: dict[str, list[tuple[str, str]]] = defaultdict(list)
    missing_labels, corrupt_images, invalid_labels = [], [], []
    allow_negative = bool(data["workspaceConfig"].get("negativeImagesAllowed", False))
    for split, images in split_files.items():
        for image_path in images:
            try:
                with Image.open(image_path) as opened:
                    opened.verify()
            except (OSError, UnidentifiedImageError):
                corrupt_images.append(str(image_path))
                continue
            digest = sha256_file(image_path, 200 * 1024 * 1024)
            hashes[digest].append((split, str(image_path)))
            label = label_for_image(image_path)
            if not label.exists():
                missing_labels.append(str(label))
                continue
            lines = label.read_text(encoding="utf-8-sig").splitlines()
            if not lines and not allow_negative:
                invalid_labels.append({"path": str(label), "line": 0, "reason": "EMPTY_NEGATIVE_NOT_ALLOWED"})
            for index, line in enumerate(lines, 1):
                parsed = parse_label(line, len(classes))
                if isinstance(parsed, str):
                    invalid_labels.append({"path": str(label), "line": index, "reason": parsed})
                else:
                    class_counts[parsed] += 1
    leakage = [{"sha256": digest, "occurrences": values} for digest, values in hashes.items() if len({item[0] for item in values}) > 1]
    golden_leakage = []
    golden_raw = data.get("goldenPath")
    if golden_raw:
        golden = guard_path(data["workspaceRoot"], golden_raw)
        golden_hashes = {sha256_file(item, 200 * 1024 * 1024) for item in golden.rglob("*") if item.is_file() and item.suffix.casefold() in IMAGE_EXTENSIONS}
        golden_leakage = [{"sha256": digest, "dataset": values} for digest, values in hashes.items() if digest in golden_hashes]
    minimum = int(data["workspaceConfig"].get("minSamplesPerClass", 0))
    underrepresented = {classes[index]: class_counts[index] for index in range(len(classes)) if class_counts[index] < minimum}
    if missing_labels: findings.append(issue("MISSING_LABELS", f"{len(missing_labels)} images have no label"))
    if corrupt_images: findings.append(issue("CORRUPT_IMAGES", f"{len(corrupt_images)} images are corrupt"))
    if invalid_labels: findings.append(issue("INVALID_LABELS", f"{len(invalid_labels)} invalid label lines"))
    if leakage: findings.append(issue("SPLIT_LEAKAGE", f"{len(leakage)} image hashes occur across splits"))
    if golden_leakage: findings.append(issue("GOLDEN_SET_LEAKAGE", f"{len(golden_leakage)} golden images occur in the dataset"))
    if underrepresented: findings.append(issue("CLASS_UNDERREPRESENTED", "Classes are below the configured minimum"))
    return {
        "source": "local-dataset-audit", "passed": not findings, "dataYaml": str(yaml_path), "classes": classes,
        "splitCounts": {key: len(value) for key, value in split_files.items()},
        "classDistribution": {classes[index]: class_counts[index] for index in range(len(classes))},
        "missingLabels": missing_labels, "corruptImages": corrupt_images, "invalidLabels": invalid_labels,
        "leakage": leakage, "goldenLeakage": golden_leakage, "underrepresented": underrepresented, "findings": findings,
    }


def parse_classes(config):
    if not isinstance(config, dict):
        raise ToolError("DATA_YAML_INVALID", "data.yaml root must be a mapping")
    names = config.get("names")
    if isinstance(names, list) and all(isinstance(item, str) for item in names):
        classes = names
    elif isinstance(names, dict):
        try: classes = [names[index] if index in names else names[str(index)] for index in range(len(names))]
        except (KeyError, TypeError): raise ToolError("CLASS_MAPPING_INVALID", "names mapping must use contiguous IDs") from None
    else:
        raise ToolError("CLASS_MAPPING_INVALID", "data.yaml names must be a list or contiguous mapping")
    if config.get("nc") is not None and config["nc"] != len(classes):
        raise ToolError("CLASS_COUNT_MISMATCH", "data.yaml nc does not equal len(names)")
    return classes


def resolve_images(root: Path, value) -> list[Path]:
    values = value if isinstance(value, list) else [value]
    output = []
    for raw in values:
        if not isinstance(raw, str): raise ToolError("SPLIT_INVALID", "Split path must be a string")
        target = (root / raw).resolve() if not Path(raw).is_absolute() else Path(raw).resolve()
        try: target.relative_to(root.resolve())
        except ValueError: raise ToolError("WORKSPACE_ESCAPE", "Dataset split escapes the dataset root") from None
        if target.is_file() and target.suffix.casefold() == ".txt":
            for line in target.read_text(encoding="utf-8-sig").splitlines():
                item = (root / line).resolve()
                if item.is_file(): output.append(item)
        elif target.is_dir():
            output.extend(item for item in target.rglob("*") if item.is_file() and item.suffix.casefold() in IMAGE_EXTENSIONS)
        else: raise ToolError("SPLIT_PATH_MISSING", f"Split path does not exist: {raw}")
    return sorted(set(output))


def label_for_image(image: Path) -> Path:
    parts = list(image.parts)
    indices = [index for index, part in enumerate(parts) if part.casefold() == "images"]
    if indices:
        parts[indices[-1]] = "labels"
        return Path(*parts).with_suffix(".txt")
    return image.with_suffix(".txt")


def parse_label(line: str, class_count: int):
    parts = line.split()
    if len(parts) != 5: return "EXPECTED_FIVE_VALUES"
    try:
        class_value = float(parts[0]); class_id = int(class_value); coords = [float(item) for item in parts[1:]]
    except ValueError: return "NON_NUMERIC_VALUE"
    if class_value != class_id or class_id < 0 or class_id >= class_count: return "CLASS_ID_OUT_OF_RANGE"
    x, y, width, height = coords
    if not all(0 <= item <= 1 for item in coords) or width <= 0 or height <= 0: return "BBOX_NOT_NORMALIZED"
    if x - width / 2 < 0 or x + width / 2 > 1 or y - height / 2 < 0 or y + height / 2 > 1: return "BBOX_EXTENDS_OUTSIDE_IMAGE"
    return class_id


def issue(code, message, **extra): return {"code": code, "message": message, **extra}


if __name__ == "__main__":
    run(audit)
