from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[2] / "tools"
sys.path.insert(0, str(TOOLS))

from audit_dataset import audit, compare_classes, issue, resolve_images  # noqa: E402
from common import resolve_under_root  # noqa: E402
from evaluate_model import checksum_tree  # noqa: E402
from generate_report import generate  # noqa: E402
from roboflow_manager import export_yolo, generate_version, normalize_data_yaml  # noqa: E402
from train_yolo import stop  # noqa: E402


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

    def test_generate_version_reads_mapping_response_id(self):
        with tempfile.TemporaryDirectory() as temp:
            workspace = Path(temp)
            evidence = workspace / "evidence.json"
            evidence.write_text('{"batchId":"b1","expectedRemoteIds":["img1"],"images":[{"remoteImageId":"img1","annotated":true}]}', encoding="utf-8")

            class Project:
                def generate_version(self, _settings):
                    return {"version": 7}

            result = generate_version(Project(), {
                "workspaceRoot": str(workspace), "evidencePath": "evidence.json",
                "batchId": "b1", "settings": {"augmentation": {}, "preprocessing": {}},
            })
            self.assertEqual(result["versionId"], "7")


class GoldenSetTests(unittest.TestCase):
    def test_checksum_ignores_ultralytics_cache_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "data.yaml").write_text("names: [target]\n", encoding="utf-8")
            before = checksum_tree(root)
            (root / "labels.cache").write_bytes(b"generated cache")
            self.assertEqual(checksum_tree(root), before)

    def test_audit_auto_detects_configured_golden_leakage(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            dataset = root / "datasets" / "v1"
            golden = root / "golden_test_set" / "images"
            for split in ("train", "val"):
                (dataset / split / "images").mkdir(parents=True)
                (dataset / split / "labels").mkdir(parents=True)
                image = dataset / split / "images" / f"{split}.jpg"
                Image.new("RGB", (8, 8), "white").save(image)
                (dataset / split / "labels" / f"{split}.txt").write_text("0 0.5 0.5 0.5 0.5\n", encoding="utf-8")
            (dataset / "data.yaml").write_text("train: train/images\nval: val/images\nnc: 1\nnames: [target]\n", encoding="utf-8")
            golden.mkdir(parents=True)
            (golden / "leak.jpg").write_bytes((dataset / "train" / "images" / "train.jpg").read_bytes())
            result = audit({}, {
                "workspaceRoot": str(root), "datasetPath": "datasets/v1",
                "workspaceConfig": {"classes": ["target"], "negativeImagesAllowed": False, "minSamplesPerClass": 0, "paths": {"goldenTestSet": "golden_test_set"}},
            })
            self.assertFalse(result["passed"])
            self.assertEqual(len(result["goldenLeakage"]), 1)

    def test_report_rejects_mismatched_golden_checksum(self):
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(Exception, "same Golden Test Set checksum"):
                generate({"workspaceId": "ws", "runId": "r1", "traceId": "t1"}, {
                    "workspaceRoot": temp, "destinationDir": "reports",
                    "comparison": {"goldenChecksum": "a"}, "evaluation": {"goldenChecksum": "b"},
                })


class TrainingLifecycleTests(unittest.TestCase):
    def test_stop_is_noop_for_completed_training_record(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            run_dir = root / "runs" / "r1"
            run_dir.mkdir(parents=True)
            (run_dir / "training-process.json").write_text('{"pid":1,"runId":"r1","status":"COMPLETED"}', encoding="utf-8")
            result = stop({"runId": "r1"}, {"workspaceRoot": str(root), "workspaceConfig": {"paths": {"runs": "runs"}}})
            self.assertEqual(result["status"], "NOOP")
            self.assertFalse(result["confirmedStopped"])


if __name__ == "__main__":
    unittest.main()
