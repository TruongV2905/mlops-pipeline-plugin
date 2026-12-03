from __future__ import annotations

import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[2] / "tools"
sys.path.insert(0, str(TOOLS))

from audit_dataset import audit, compare_classes, issue, resolve_images  # noqa: E402
from common import ToolError, _SerialPool, _noop_save_dataset_cache_file, resolve_under_root  # noqa: E402
from evaluate_model import checksum_tree, validate_eval_config  # noqa: E402
from drive_manager import download_batch, upload_batch  # noqa: E402
from generate_report import generate  # noqa: E402
from process_images import process as process_image  # noqa: E402
from probe_hardware import discover_local_model_path  # noqa: E402
from roboflow_manager import export_yolo, normalize_data_yaml, normalize_version_id, resolve_latest_version_id, upload as roboflow_upload  # noqa: E402
from train_yolo import propose_heal, stop  # noqa: E402
from vision_triage import triage  # noqa: E402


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

    def test_process_images_reuses_existing_output_for_renamed_identical_image(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            incoming = root / "images" / "incoming"
            processed = root / "images" / "processed"
            incoming.mkdir(parents=True)
            first_src = incoming / "original_name.png"
            Image.new("RGB", (16, 16), "green").save(first_src)
            renamed_src = incoming / "renamed_copy.png"
            renamed_src.write_bytes(first_src.read_bytes())

            first = process_image({}, {"workspaceRoot": str(root), "imagePath": "images/incoming/original_name.png", "destinationDir": "images/processed"})
            second = process_image({}, {"workspaceRoot": str(root), "imagePath": "images/incoming/renamed_copy.png", "destinationDir": "images/processed"})
            self.assertFalse(first["reused"])
            self.assertTrue(second["reused"])
            self.assertEqual(second["processedPath"], first["processedPath"])
            self.assertEqual(len(list(processed.glob("*.jpg"))), 1)

    def test_vision_triage_routes_rejected_and_borderline_images(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            incoming = root / "images" / "incoming"
            processed = root / "images" / "processed"
            borderline = root / "images" / "borderline"
            rejected = root / "images" / "rejected"
            incoming.mkdir(parents=True)
            processed.mkdir(parents=True)

            tiny_processed = processed / "tiny.jpg"
            Image.new("RGB", (32, 32), "white").save(tiny_processed)
            manual_processed = processed / "ambiguous.jpg"
            Image.new("RGB", (256, 256), "gray").save(manual_processed)
            tiny_incoming = incoming / "tiny_orig.jpg"
            Image.new("RGB", (32, 32), "white").save(tiny_incoming)

            cfg = {"paths": {"images": "images"}}
            rej_res = triage({}, {"workspaceRoot": str(root), "workspaceConfig": cfg, "imagePath": "images/processed/tiny.jpg", "provider": "local_rule", "context": {}})
            self.assertEqual(rej_res["decision"], "REJECTED")
            self.assertEqual(rej_res["routedAction"], "moved")
            self.assertFalse(tiny_processed.exists())
            self.assertTrue((rejected / "tiny.jpg").is_file())

            bor_res = triage({}, {"workspaceRoot": str(root), "workspaceConfig": cfg, "imagePath": "images/processed/ambiguous.jpg", "provider": "manual", "context": {}})
            self.assertEqual(bor_res["decision"], "BORDERLINE")
            self.assertEqual(bor_res["routedAction"], "moved")
            self.assertFalse(manual_processed.exists())
            self.assertTrue((borderline / "ambiguous.jpg").is_file())

            inc_res = triage({}, {"workspaceRoot": str(root), "workspaceConfig": cfg, "imagePath": "images/incoming/tiny_orig.jpg", "provider": "local_rule", "context": {}})
            self.assertEqual(inc_res["decision"], "REJECTED")
            self.assertEqual(inc_res["routedAction"], "copied")
            self.assertTrue(tiny_incoming.is_file())
            self.assertTrue((rejected / "tiny_orig.jpg").is_file())

    def test_process_images_and_vision_triage_batch_from_source_dir(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            incoming = root / "images" / "incoming"
            processed = root / "images" / "processed"
            rejected = root / "images" / "rejected"
            incoming.mkdir(parents=True)
            img1 = incoming / "a.png"
            Image.new("RGB", (256, 256), "gray").save(img1)
            (incoming / "a_dup.png").write_bytes(img1.read_bytes())
            Image.new("RGB", (32, 32), "white").save(incoming / "tiny.png")

            proc_res = process_image({}, {
                "workspaceRoot": str(root),
                "sourceDir": "images/incoming",
                "destinationDir": "images/processed",
                "concurrency": 2,
            })
            self.assertEqual(proc_res["mode"], "batch")
            self.assertEqual(proc_res["totalCount"], 3)
            self.assertEqual(proc_res["deduplicatedCount"], 1)
            self.assertEqual(len(list(processed.glob("*.jpg"))), 2)

            triage_res = triage({}, {
                "workspaceRoot": str(root),
                "workspaceConfig": {"paths": {"images": "images"}},
                "sourceDir": "images/processed",
                "provider": "local_rule",
                "context": {},
                "concurrency": 2,
            })
            self.assertEqual(triage_res["mode"], "batch")
            self.assertEqual(triage_res["totalCount"], 2)
            self.assertEqual(triage_res["rejectedCount"], 1)
            self.assertEqual(len(list(rejected.glob("*.jpg"))), 1)
            self.assertEqual(len(list(processed.glob("*.jpg"))), 1)

    def test_roboflow_upload_batch_runs_concurrently_and_deduplicates_source_dir(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            processed = root / "images" / "processed"
            processed.mkdir(parents=True)
            (processed / "one.jpg").write_bytes(b"img-one")
            (processed / "two.jpg").write_bytes(b"img-two")
            (processed / "dup.jpg").write_bytes(b"img-one")

            active = 0
            max_active = 0
            lock = threading.Lock()

            def fake_worker(_project, image: Path, checksum: str):
                nonlocal active, max_active
                with lock:
                    active += 1
                    max_active = max(max_active, active)
                time.sleep(0.03)
                with lock:
                    active -= 1
                return {"sha256": checksum, "remoteImageId": f"rf_{image.stem}", "path": str(image)}

            res = roboflow_upload(
                None,
                {"workspaceRoot": str(root), "sourceDir": "images/processed", "batchId": "b1", "concurrency": 2},
                project_factory=lambda: object(),
                worker=fake_worker,
            )
            self.assertTrue(res["complete"])
            self.assertEqual(res["uploadedCount"], 2)
            self.assertEqual(res["skippedDuplicateCount"], 1)
            self.assertEqual(len(res["remoteIds"]), 2)
            self.assertGreater(max_active, 1)


class DriveBatchTests(unittest.TestCase):
    def test_download_batch_runs_concurrently_and_preserves_input_order(self):
        active = 0
        max_active = 0
        lock = threading.Lock()

        def worker(_service, data):
            nonlocal active, max_active
            with lock:
                active += 1
                max_active = max(max_active, active)
            time.sleep(0.03)
            with lock:
                active -= 1
            return {"fileId": data["fileId"], "localPath": data["destination"]}

        result = download_batch({
            "workspaceRoot": "unused", "fileIds": ["a", "b", "c", "d"],
            "destinations": ["1.jpg", "2.jpg", "3.jpg", "4.jpg"], "concurrency": 4,
        }, service_factory=lambda: object(), worker=worker)
        self.assertTrue(result["complete"])
        self.assertEqual(result["succeededCount"], 4)
        self.assertEqual([item["fileId"] for item in result["results"]], ["a", "b", "c", "d"])
        self.assertGreater(max_active, 1)

    def test_upload_batch_keeps_partial_failures_without_losing_successes(self):
        def worker(_service, data):
            if data["source"] == "bad.jpg":
                raise ToolError("DRIVE_UPLOAD_FAILED", "simulated failure")
            return {"fileId": f"remote-{data['source']}", "localPath": data["source"]}

        result = upload_batch({
            "workspaceRoot": "unused", "sources": ["ok.jpg", "bad.jpg", "ok2.jpg"],
            "folderId": "folder", "concurrency": 3,
        }, service_factory=lambda: object(), worker=worker)
        self.assertFalse(result["complete"])
        self.assertEqual(result["succeededCount"], 2)
        self.assertEqual(result["failureCount"], 1)
        self.assertEqual(result["failures"][0]["index"], 1)
        self.assertIsNone(result["results"][1])

    def test_batch_validation_rejects_mismatched_or_duplicate_paths(self):
        with self.assertRaises(ToolError) as mismatch:
            download_batch({"fileIds": ["a", "b"], "destinations": ["one.jpg"]}, service_factory=lambda: object())
        self.assertEqual(mismatch.exception.code, "DRIVE_BATCH_INVALID")
        with self.assertRaises(ToolError):
            upload_batch({"sources": ["same.jpg", "same.jpg"], "folderId": "folder"}, service_factory=lambda: object())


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

    def test_reordered_subset_is_warning(self):
        findings = compare_classes(["harvest_ready", "maturing"], self.expected)
        codes = [item["code"] for item in findings]
        self.assertEqual(codes, ["CLASS_ORDER_MISMATCH", "CLASS_SUBSET"])
        self.assertTrue(all(item["severity"] == "warning" for item in findings))

    def test_reordered_full_set_is_warning_only(self):
        findings = compare_classes(["harvest_ready", "maturing", "fruiting", "primordium"], self.expected)
        self.assertEqual([item["code"] for item in findings], ["CLASS_ORDER_MISMATCH"])
        self.assertEqual(findings[0]["severity"], "warning")

    def test_audit_passes_with_roboflow_az_subset_and_fails_with_unknown_class(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        with tempfile.TemporaryDirectory() as temp:
            ws = Path(temp)
            for split in ("train", "val"):
                (ws / "datasets" / "v1" / split / "images").mkdir(parents=True)
                (ws / "datasets" / "v1" / split / "labels").mkdir(parents=True)
                img = ws / "datasets" / "v1" / split / "images" / f"{split}_0.jpg"
                Image.new("RGB", (64, 64), "green" if split == "train" else "blue").save(img)
                (ws / "datasets" / "v1" / split / "labels" / f"{split}_0.txt").write_text("0 0.5 0.5 0.3 0.3\n", encoding="utf-8")
            yaml_path = ws / "datasets" / "v1" / "data.yaml"
            yaml_path.write_text("train: train/images\nval: val/images\nnc: 2\nnames: [harvest_ready, maturing]\n", encoding="utf-8")
            ws_cfg = {"classes": self.expected, "minSamplesPerClass": 10, "paths": {"goldenTestSet": "golden_test_set"}}

            passed_res = audit({}, {"workspaceRoot": str(ws), "datasetPath": "datasets/v1", "workspaceConfig": ws_cfg})
            self.assertTrue(passed_res["passed"])
            warning_codes = {item["code"] for item in passed_res["warnings"]}
            self.assertIn("CLASS_ORDER_MISMATCH", warning_codes)
            self.assertIn("CLASS_SUBSET", warning_codes)
            self.assertIn("CLASS_UNDERREPRESENTED", warning_codes)

            yaml_path.write_text("train: train/images\nval: val/images\nnc: 2\nnames: [harvest_ready, alien_class]\n", encoding="utf-8")
            failed_res = audit({}, {"workspaceRoot": str(ws), "datasetPath": "datasets/v1", "workspaceConfig": ws_cfg})
            self.assertFalse(failed_res["passed"])
            self.assertTrue(any(item["code"] == "CLASS_MAPPING_MISMATCH" and item["severity"] == "error" for item in failed_res["findings"]))

    def test_issue_defaults_to_error(self):
        self.assertEqual(issue("CODE", "message")["severity"], "error")


class ProbeHardwareTests(unittest.TestCase):
    def test_discover_local_model_path_priority(self):
        with tempfile.TemporaryDirectory() as temp:
            ws = Path(temp)
            cfg = {"paths": {"models": "models"}}
            (ws / "models" / "uploaded").mkdir(parents=True)
            (ws / "models" / "production").mkdir(parents=True)
            (ws / "models" / "pretrained").mkdir(parents=True)
            self.assertIsNone(discover_local_model_path(str(ws), cfg))

            (ws / "models" / "uploaded" / "u.pt").write_bytes(b"weights")
            self.assertEqual(discover_local_model_path(str(ws), cfg), "models/uploaded/u.pt")

            (ws / "models" / "production" / "best.pt").write_bytes(b"weights")
            self.assertEqual(discover_local_model_path(str(ws), cfg), "models/production/best.pt")

            (ws / "models" / "pretrained" / "base.pt").write_bytes(b"weights")
            self.assertEqual(discover_local_model_path(str(ws), cfg), "models/pretrained/base.pt")

            (ws / "models" / "yolo11n.pt").write_bytes(b"weights")
            self.assertEqual(discover_local_model_path(str(ws), cfg), "models/yolo11n.pt")


class ExportTests(unittest.TestCase):
    def test_version_reference_is_validated_and_normalized_before_export(self):
        self.assertEqual(normalize_version_id("ganoderma/7", "ganoderma"), (7, "7"))
        self.assertEqual(normalize_version_id("007"), (7, "7"))
        with self.assertRaises(ToolError) as mismatch:
            normalize_version_id("other/7", "ganoderma")
        self.assertEqual(mismatch.exception.code, "ROBOFLOW_VERSION_ID_INVALID")
        with self.assertRaises(ToolError):
            normalize_version_id("latest")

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

    def test_export_yolo_resolves_latest_version_and_auto_splits_missing_val(self):
        with tempfile.TemporaryDirectory() as temp:
            workspace = Path(temp)
            requested = []

            class Version:
                def download(self, _fmt, location, overwrite=False):
                    loc = Path(location)
                    (loc / "train" / "images").mkdir(parents=True)
                    (loc / "train" / "labels").mkdir(parents=True)
                    for idx in range(5):
                        (loc / "train" / "images" / f"img_{idx}.jpg").write_bytes(f"img-{idx}".encode("ascii"))
                        (loc / "train" / "labels" / f"img_{idx}.txt").write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")
                    (loc / "data.yaml").write_text("train: ../train/images\nval: ../valid/images\nnc: 1\nnames: [maturing]\n", encoding="utf-8")
                    return type("Dataset", (), {"location": str(loc)})()

            class Project:
                def versions(self):
                    return [
                        type("V", (), {"id": "ws/proj/2", "version": 2})(),
                        {"id": "ws/proj/9", "version": "9"},
                        type("V", (), {"id": "ws/proj/5", "version": 5})(),
                    ]

                def version(self, value):
                    requested.append(value)
                    return Version()

            self.assertEqual(resolve_latest_version_id(Project()), (9, "9"))
            exp_res = export_yolo(Project(), {
                "workspaceRoot": str(workspace),
            })
            self.assertEqual(requested, [9])
            self.assertEqual(exp_res["versionId"], "9")
            self.assertTrue(exp_res["resolvedLatest"])
            self.assertTrue(exp_res["autoSplitValFromTrain"])
            self.assertEqual(exp_res["splitCounts"], {"train": 4, "val": 1})
            dest = workspace / "datasets" / "v9"
            self.assertEqual(len(list((dest / "train" / "images").glob("*.jpg"))), 4)
            self.assertEqual(len(list((dest / "val" / "images").glob("*.jpg"))), 1)
            self.assertEqual(len(list((dest / "val" / "labels").glob("*.txt"))), 1)
            self.assertIn("val: val/images", (dest / "data.yaml").read_text(encoding="utf-8"))


class GoldenSetTests(unittest.TestCase):
    def test_noop_cache_writer_sets_version_without_mutating_disk(self):
        with tempfile.TemporaryDirectory() as temp:
            cache_path = Path(temp) / "labels.cache"
            cache_dict = {"results": (1, 0, 0, 0, 1)}
            _noop_save_dataset_cache_file("val: ", cache_path, cache_dict, "1.0.3")
            self.assertEqual(cache_dict.pop("version"), "1.0.3")
            self.assertFalse(cache_path.exists())

    def test_checksum_ignores_ultralytics_cache_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "data.yaml").write_text("names: [target]\n", encoding="utf-8")
            before = checksum_tree(root)
            (root / "labels.cache").write_bytes(b"generated cache")
            self.assertEqual(checksum_tree(root), before)

    def test_eval_config_reports_unknown_keys_and_rejects_invalid_supported_values(self):
        allowed, ignored = validate_eval_config({"imgsz": 640, "workers": 0, "foo": 1})
        self.assertEqual(allowed, {"imgsz": 640, "workers": 0})
        self.assertEqual(ignored, ["foo"])
        with self.assertRaises(ToolError) as invalid:
            validate_eval_config({"workers": "zero"})
        self.assertEqual(invalid.exception.code, "EVAL_CONFIG_INVALID")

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
    def test_healing_policies_cover_runtime_and_cuda_compatibility_failures(self):
        old = {"batch": 8, "workers": 2}
        temp = propose_heal({"attempts": 0, "oldConfig": old, "errorCode": "TEMP_DIR_MISSING"})
        self.assertTrue(temp["supported"])
        self.assertEqual(temp["runtimeRecovery"], "WORKSPACE_RUNTIME_DIRS_RECREATED")
        sandbox = propose_heal({"attempts": 0, "oldConfig": old, "errorCode": "SANDBOX_DATASET_SCAN_FAILED"})
        self.assertEqual(sandbox["newConfig"]["workers"], 0)
        nms = propose_heal({"attempts": 0, "oldConfig": old, "errorCode": "NMS_CUDA_MISMATCH"})
        self.assertFalse(nms["supported"])
        self.assertEqual(nms["requiredAction"], "bootstrap_python_env")
        self.assertEqual(nms["bootstrapProfile"], "gpu")

    def test_stop_is_noop_for_completed_training_record(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            run_dir = root / "runs" / "r1"
            run_dir.mkdir(parents=True)
            (run_dir / "training-process.json").write_text('{"pid":1,"runId":"r1","status":"COMPLETED"}', encoding="utf-8")
            result = stop({"runId": "r1"}, {"workspaceRoot": str(root), "workspaceConfig": {"paths": {"runs": "runs"}}})
            self.assertEqual(result["status"], "NOOP")
            self.assertFalse(result["confirmedStopped"])

    def test_serial_pool_supports_positional_and_keyword_arguments(self):
        with _SerialPool(4) as pool:
            self.assertEqual(list(pool.imap(lambda x: x + 1, [1, 2, 3], chunksize=2)), [2, 3, 4])
            self.assertEqual(list(pool.imap(func=lambda x: x * 2, iterable=[1, 2, 3])), [2, 4, 6])
            self.assertEqual(list(pool.imap_unordered(function=lambda x: x - 1, iterable=[3, 4])), [2, 3])
            self.assertEqual(pool.map(func=lambda x: x + 10, iterable=[1, 2]), [11, 12])


if __name__ == "__main__":
    unittest.main()
