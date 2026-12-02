from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[2] / "tools"
sys.path.insert(0, str(TOOLS))

from audit_dataset import compare_classes, issue, resolve_images  # noqa: E402
from common import resolve_under_root  # noqa: E402
from roboflow_manager import export_yolo, normalize_data_yaml  # noqa: E402


class DatasetPathTests(unittest.TestCase):
    def test_resolve_under_root_accepts_roboflow_parent_prefix_but_not_external_absolute_path(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "dataset"
            images = root / "train" / "images"
            images.mkdir(parents=True)
            outside = Path(temp) / "outside"
            outside.mkdir()
            self.assertEqual(resolve_under_root(root, "../train/images"), images.resolve())
            self.assertIsNone(resolve_under_root(root, str(outside.resolve())))

    def test_resolve_images_reads_raw_roboflow_split(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "dataset"
            images = root / "train" / "images"
            images.mkdir(parents=True)
            (images / "one.jpg").write_bytes(b"one")
            (images / "two.png").write_bytes(b"two")
            self.assertEqual(len(resolve_images(root, "../train/images")), 2)


class ClassComparisonTests(unittest.TestCase):
    expected = ["primordium", "fruiting", "maturing", "harvest_ready"]

    def test_subset_is_warning(self):
        findings = compare_classes(["maturing"], self.expected)
        self.assertEqual(findings[0]["code"], "CLASS_SUBSET")
        self.assertEqual(findings[0]["severity"], "warning")

    def test_unknown_class_is_error(self):
        findings = compare_classes(["maturing", "unknown"], self.expected)
        self.assertEqual(findings[0]["code"], "CLASS_MAPPING_MISMATCH")
        self.assertEqual(findings[0]["severity"], "error")

    def test_ordered_subset_is_warning(self):
        findings = compare_classes(["fruiting", "maturing"], self.expected)
        self.assertEqual(findings[0]["code"], "CLASS_SUBSET")

    def test_reordered_subset_is_error(self):
        findings = compare_classes(["maturing", "fruiting"], self.expected)
        self.assertEqual(findings[0]["code"], "CLASS_ORDER_MISMATCH")
        self.assertEqual(findings[0]["severity"], "error")

    def test_issue_defaults_to_error(self):
        self.assertEqual(issue("CODE", "message")["severity"], "error")


class ExportTests(unittest.TestCase):
    def test_normalize_data_yaml_is_idempotent_and_keeps_original(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "dataset"
            (root / "train" / "images").mkdir(parents=True)
            yaml_path = root / "data.yaml"
            original = "train: ../train/images\nval: ../valid/images\ntest: ../test/images\nnc: 1\nnames: [maturing]\n"
            yaml_path.write_text(original, encoding="utf-8")
            normalize_data_yaml(root)
            first = yaml_path.read_text(encoding="utf-8")
            self.assertIn("train: train/images", first)
            self.assertNotIn("val:", first)
            self.assertNotIn("test:", first)
            self.assertEqual((root / "data.yaml.orig").read_text(encoding="utf-8"), original)
            normalize_data_yaml(root)
            self.assertEqual(yaml_path.read_text(encoding="utf-8"), first)

    def test_export_downloads_when_empty_destination_already_exists(self):
        with tempfile.TemporaryDirectory() as temp:
            workspace = Path(temp)
            destination = workspace / "datasets" / "v1"
            destination.mkdir(parents=True)
            calls = []

            class Version:
                def download(self, model_format, location, overwrite=False):
                    calls.append((model_format, Path(location), overwrite))
                    location_path = Path(location)
                    (location_path / "train" / "images").mkdir(parents=True)
                    (location_path / "data.yaml").write_text(
                        "train: ../train/images\nnc: 1\nnames: [maturing]\n",
                        encoding="utf-8",
                    )
                    return type("Dataset", (), {"location": str(location_path)})()

            class Project:
                def version(self, value):
                    self.value = value
                    return Version()

            result = export_yolo(Project(), {
                "workspaceRoot": str(workspace),
                "destination": "datasets/v1",
                "versionId": "1",
            })
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], "yolov11")
            self.assertTrue(calls[0][2])
            self.assertNotEqual(calls[0][1], destination)
            self.assertTrue((destination / "data.yaml").is_file())
            self.assertEqual(Path(result["dataYaml"]), destination / "data.yaml")


if __name__ == "__main__":
    unittest.main()
