from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

from common import ToolError, configure_ultralytics_for_sandbox, emit, guard_path, run, sha256_file, utc_now

ALLOWED_CONFIG = {"modelPath", "imgsz", "batch", "epochs", "workers", "device", "patience", "seed"}


def dispatch(request, data):
    action = data["action"]
    if action == "start": return start(request, data)
    if action == "stop": return stop(request, data)
    if action == "read_stderr": return read_stderr(request, data)
    if action == "propose_heal_config": return propose_heal(data)
    raise ToolError("UNKNOWN_ACTION", f"Unsupported training action {action}")


def start(request, data):
    try:
        from ultralytics import YOLO
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "ultralytics is required for training") from exc
    configure_ultralytics_for_sandbox()
    dataset = guard_path(data["workspaceRoot"], data["datasetPath"])
    golden = guard_path(data["workspaceRoot"], data["workspaceConfig"]["paths"]["goldenTestSet"])
    try:
        dataset.relative_to(golden)
        raise ToolError("GOLDEN_SET_TRAINING_FORBIDDEN", "Golden Test Set cannot be used for training")
    except ValueError:
        pass
    config = dict(data["config"])
    unknown = set(config) - ALLOWED_CONFIG
    if unknown: raise ToolError("TRAIN_CONFIG_INVALID", f"Unknown training config keys: {sorted(unknown)}")
    limits = data["workspaceConfig"]["training"]
    validate_config(config, limits)
    model_path = guard_path(data["workspaceRoot"], config.pop("modelPath"))
    if not model_path.is_file(): raise ToolError("MODEL_WEIGHTS_MISSING", "Approved local model weights do not exist")
    run_dir = guard_path(data["workspaceRoot"], str(Path(data["workspaceConfig"]["paths"]["runs"]) / request["runId"]), mutation=True)
    run_dir.mkdir(parents=True, exist_ok=True)
    pid_file = run_dir / "training-process.json"
    log_file = run_dir / "training-stderr.log"
    pid_file.write_text(json.dumps({"pid": os.getpid(), "runId": request["runId"], "startedAt": utc_now(), "status": "RUNNING"}), encoding="utf-8")
    try:
        model = YOLO(str(model_path))

        def progress(trainer):
            epoch = int(getattr(trainer, "epoch", 0)) + 1
            metrics = serializable_metrics(getattr(trainer, "metrics", {}) or {})
            emit(request, "STAGE_PROGRESS", {"stage": "TRAINING", "epoch": epoch, "totalEpochs": config["epochs"], "metrics": metrics})

        model.add_callback("on_train_epoch_end", progress)
        with log_file.open("a", encoding="utf-8") as log:
            tee = Tee(sys.stderr, log)
            with contextlib.redirect_stdout(tee), contextlib.redirect_stderr(tee):
                results = model.train(data=str(dataset), project=str(run_dir), name=f"attempt-{data['attempt']}", exist_ok=False, **config)
        save_dir = Path(str(results.save_dir))
        candidate = save_dir / "weights" / "best.pt"
        if not candidate.is_file() or candidate.stat().st_size == 0:
            raise ToolError("CHECKPOINT_MISSING", "Training completed without a valid best.pt")
        pid_file.write_text(json.dumps({"pid": os.getpid(), "runId": request["runId"], "finishedAt": utc_now(), "status": "COMPLETED"}), encoding="utf-8")
        production_model = guard_path(data["workspaceRoot"], str(Path(data["workspaceConfig"]["paths"]["models"]) / "production" / "best.pt"))
        has_production_model = production_model.is_file() and production_model.stat().st_size > 0
        return {
            "source": "ultralytics-local",
            "status": "COMPLETED",
            "attempt": data["attempt"],
            "candidatePath": str(candidate),
            "candidateSha256": sha256_file(candidate),
            "saveDir": str(save_dir),
            "hasProductionModel": has_production_model,
            "productionModelPath": str(production_model) if has_production_model else None,
            "metrics": serializable_metrics(getattr(results, "results_dict", {}) or {}),
        }
    except ToolError as exc:
        pid_file.write_text(json.dumps({"pid": os.getpid(), "runId": request["runId"], "finishedAt": utc_now(), "status": "FAILED", "errorCode": exc.code}), encoding="utf-8")
        raise
    except Exception as exc:
        message = str(exc)
        pid_file.write_text(json.dumps({"pid": os.getpid(), "runId": request["runId"], "finishedAt": utc_now(), "status": "FAILED"}), encoding="utf-8")
        if "out of memory" in message.casefold() and "cuda" in message.casefold():
            raise ToolError("CUDA_OOM", "CUDA out of memory during training", {"attempt": data["attempt"]}) from exc
        if "no usable temporary directory" in message.casefold():
            raise ToolError("TEMP_DIR_MISSING", "No writable temporary directory is available for training") from exc
        if "torchvision::nms" in message.casefold() or ("nms" in message.casefold() and "cuda" in message.casefold()):
            raise ToolError("NMS_CUDA_MISMATCH", "Torch and torchvision CUDA builds are incompatible", {"error": message}) from exc
        if "_winapi" in message.casefold() or "named pipe" in message.casefold():
            raise ToolError("SANDBOX_DATASET_SCAN_FAILED", "Dataset label scan was blocked by the Windows sandbox", {"error": message}) from exc
        raise ToolError("TRAINING_FAILED", "Ultralytics training failed", {"error": message}) from exc


def stop(request, data):
    run_dir = guard_path(data["workspaceRoot"], str(Path(data["workspaceConfig"]["paths"]["runs"]) / request["runId"]), mutation=True)
    if not run_dir.exists():
        # Registry does not duplicate envelope identity into data. Find exactly one active record only inside this workspace.
        candidates = list(guard_path(data["workspaceRoot"], data["workspaceConfig"]["paths"]["runs"]).glob("*/training-process.json"))
        active = [item for item in candidates if json.loads(item.read_text(encoding="utf-8")).get("status") == "RUNNING"]
        if len(active) != 1: raise ToolError("TRAINING_PROCESS_AMBIGUOUS", "Could not identify exactly one active training process")
        pid_file = active[0]
    else: pid_file = run_dir / "training-process.json"
    if not pid_file.is_file(): raise ToolError("TRAINING_PROCESS_NOT_FOUND", "No training process record exists")
    record = json.loads(pid_file.read_text(encoding="utf-8")); pid = int(record["pid"])
    if record.get("status") != "RUNNING":
        return {"source": "training-process-record", "status": "NOOP", "reason": "TRAINING_ALREADY_FINISHED", "pid": pid, "confirmedStopped": False}
    if not process_alive(pid):
        record.update({"status": "FINISHED", "finishedAt": utc_now()}); pid_file.write_text(json.dumps(record), encoding="utf-8")
        return {"source": "training-process-record", "status": "NOOP", "reason": "TRAINING_PROCESS_NOT_RUNNING", "pid": pid, "confirmedStopped": False}
    if os.name == "nt":
        completed = subprocess.run(["taskkill.exe", "/pid", str(pid), "/T", "/F"], capture_output=True, text=True, shell=False, timeout=20)
        if completed.returncode != 0 and process_alive(pid): raise ToolError("CANCEL_FAILED", "taskkill did not stop the training process")
    else:
        try: os.kill(pid, signal.SIGTERM)
        except ProcessLookupError: pass
    deadline = time.time() + 10
    while process_alive(pid) and time.time() < deadline: time.sleep(0.2)
    if process_alive(pid): raise ToolError("CANCEL_FAILED", "Training process remains alive")
    record.update({"status": "CANCELLED", "finishedAt": utc_now()}); pid_file.write_text(json.dumps(record), encoding="utf-8")
    return {"source": "os-process-tree", "status": "CANCELLED", "pid": pid, "confirmedStopped": True}


def read_stderr(request, data):
    run_dir = guard_path(data["workspaceRoot"], str(Path(data["workspaceConfig"]["paths"]["runs"]) / request["runId"]))
    log = run_dir / "training-stderr.log"
    if not log.is_file(): raise ToolError("TRAINING_LOG_NOT_FOUND", "No training stderr log exists for this run")
    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()[-int(data.get("maxLines", 100)):]
    return {"source": "local-redacted-log", "path": str(log), "lines": lines}


def propose_heal(data):
    attempts = int(data["attempts"]); old = dict(data["oldConfig"])
    if attempts >= 2: raise ToolError("RETRY_LIMIT_REACHED", "At most two retry attempts are allowed")
    error_code = data["errorCode"]
    if error_code == "CUDA_OOM":
        batch = int(old.get("batch", 0)); new_batch = max(2, batch // 2)
        if new_batch >= batch and int(old.get("workers", 0)) == 0: raise ToolError("NO_USEFUL_HEALING_CHANGE", "No useful bounded config change remains")
        healed = {**old, "batch": new_batch, "workers": 0}
        return {"source": "deterministic-policy", "supported": True, "newConfig": healed, "reason": "CUDA OOM: halve batch to a minimum of 2 and set workers=0", "nextAttempt": attempts + 1, "approvalRequired": True}
    if error_code == "TEMP_DIR_MISSING":
        return {"source": "deterministic-policy", "supported": True, "newConfig": old, "runtimeRecovery": "WORKSPACE_RUNTIME_DIRS_RECREATED", "reason": "Retry with plugin-managed workspace temp and matplotlib directories", "nextAttempt": attempts + 1, "approvalRequired": True}
    if error_code == "SANDBOX_DATASET_SCAN_FAILED":
        return {"source": "deterministic-policy", "supported": True, "newConfig": {**old, "workers": 0}, "runtimeRecovery": "SERIAL_DATASET_SCAN", "reason": "Retry with the sandbox-safe serial Ultralytics label scanner", "nextAttempt": attempts + 1, "approvalRequired": True}
    if error_code == "NMS_CUDA_MISMATCH":
        return {"source": "deterministic-policy", "supported": False, "requiredAction": "bootstrap_python_env", "bootstrapProfile": "gpu", "reason": "Reinstall the pinned matching CUDA torch/torchvision pair before requesting a fresh training approval", "approvalRequired": False}
    raise ToolError("UNSUPPORTED_RETRY_ERROR", f"No deterministic healing policy exists for {error_code}")


def validate_config(config, limits):
    required = {"modelPath", "imgsz", "batch", "epochs", "workers", "device"}
    if not required.issubset(config): raise ToolError("TRAIN_CONFIG_INVALID", f"Missing keys: {sorted(required - set(config))}")
    for key in ("imgsz", "batch", "epochs", "workers"):
        if not isinstance(config[key], int) or config[key] < (0 if key == "workers" else 1): raise ToolError("TRAIN_CONFIG_INVALID", f"{key} must be a bounded integer")
    if config["epochs"] > int(limits["maxEpochs"]) or config["batch"] > int(limits["maxBatch"]) or config["imgsz"] > int(limits["maxImageSize"]):
        raise ToolError("TRAIN_LIMIT_EXCEEDED", "Approved config exceeds workspace training limits")
    if config["device"] == "cpu" and not limits.get("allowCpu"): raise ToolError("CPU_TRAINING_DISALLOWED", "Workspace policy does not allow CPU training")


def serializable_metrics(metrics):
    output = {}
    for key, value in dict(metrics).items():
        try: output[str(key)] = float(value)
        except (TypeError, ValueError): continue
    return output


def process_alive(pid):
    try:
        if os.name == "nt":
            result = subprocess.run(["tasklist.exe", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, shell=False, timeout=5)
            return str(pid) in result.stdout
        os.kill(pid, 0); return True
    except (ProcessLookupError, PermissionError, subprocess.SubprocessError): return False


class Tee:
    def __init__(self, *streams): self.streams = streams
    def write(self, value):
        for stream in self.streams: stream.write(value); stream.flush()
        return len(value)
    def flush(self):
        for stream in self.streams: stream.flush()


if __name__ == "__main__":
    run(dispatch)
