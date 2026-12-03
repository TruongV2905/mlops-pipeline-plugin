from __future__ import annotations

import os
import subprocess
from pathlib import Path

from common import ToolError, guard_path, run


def probe(_request, data):
    try:
        import psutil
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "psutil is required for hardware probing") from exc
    cpu = {"logicalCores": psutil.cpu_count(logical=True), "physicalCores": psutil.cpu_count(logical=False)}
    ram_mb = round(psutil.virtual_memory().total / 1024 / 1024)
    gpu = []
    cuda_available = False
    torch_installed = False
    torch_cuda_build = None
    try:
        import torch
        torch_installed = True
        torch_cuda_build = getattr(torch.version, "cuda", None)
        cuda_available = torch.cuda.is_available()
        if cuda_available:
            for index in range(torch.cuda.device_count()):
                props = torch.cuda.get_device_properties(index)
                gpu.append({"index": index, "name": props.name, "vramMb": round(props.total_memory / 1024 / 1024)})
    except ImportError:
        pass
    physical_nvidia = detect_nvidia_gpus()
    limits = data["workspaceConfig"]["training"]
    local_model_path = discover_local_model_path(data.get("workspaceRoot"), data["workspaceConfig"])
    if gpu:
        vram = max(item["vramMb"] for item in gpu)
        batch = min(16 if vram >= 8192 else 8, int(limits["maxBatch"]))
        policy = {"device": gpu[0]["index"], "modelPath": local_model_path, "imgsz": min(640, int(limits["maxImageSize"])), "batch": batch, "epochs": min(5, int(limits["maxEpochs"])), "workers": 0}
        status = "GPU_AVAILABLE"
    elif physical_nvidia and not cuda_available:
        policy = None
        status = "TORCH_CPU_ONLY"
    elif limits.get("allowCpu"):
        policy = {"device": "cpu", "modelPath": local_model_path, "imgsz": min(640, int(limits["maxImageSize"])), "batch": min(2, int(limits["maxBatch"])), "epochs": min(5, int(limits["maxEpochs"])), "workers": 0}
        status = "CPU_ONLY_APPROVAL_REQUIRED"
    else:
        policy = None; status = "NO_GPU_CPU_DISALLOWED"
    warnings = []
    if physical_nvidia and not cuda_available:
        warnings.append("TORCH_CPU_ONLY_OR_CUDA_UNAVAILABLE")
    if not local_model_path:
        warnings.append("LOCAL_MODEL_WEIGHTS_MISSING")
    return {
        "source": "local-hardware-probe",
        "cpu": cpu,
        "ramMb": ram_mb,
        "cudaAvailable": cuda_available,
        "torchInstalled": torch_installed,
        "torchCudaBuild": torch_cuda_build,
        "gpus": gpu,
        "physicalNvidiaGpus": physical_nvidia,
        "status": status,
        "localModelAvailable": bool(local_model_path),
        "localModelPath": local_model_path,
        "requiresApproval": True,
        "warnings": warnings,
        "proposedConfig": policy,
    }


def discover_local_model_path(workspace_root: str | None, workspace_config: dict) -> str | None:
    if not workspace_root:
        return None
    models_rel = (workspace_config.get("paths") or {}).get("models", "models")
    models_dir = guard_path(workspace_root, models_rel)
    if not models_dir.is_dir():
        return None
    ws_resolved = Path(workspace_root).resolve()

    def valid_weight(candidate: Path) -> str | None:
        if not candidate.is_file() or candidate.suffix.casefold() != ".pt" or candidate.stat().st_size <= 0:
            return None
        guarded = guard_path(workspace_root, str(candidate.relative_to(ws_resolved)))
        return guarded.relative_to(ws_resolved).as_posix()

    direct_candidates = [
        models_dir / "yolo11n.pt",
    ]
    for item in direct_candidates:
        found = valid_weight(item)
        if found:
            return found

    for subdir_name in ("weights", "pretrained"):
        subdir = models_dir / subdir_name
        if subdir.is_dir():
            for item in sorted(subdir.glob("*.pt")):
                found = valid_weight(item)
                if found:
                    return found

    prod_found = valid_weight(models_dir / "production" / "best.pt")
    if prod_found:
        return prod_found

    uploaded_dir = models_dir / "uploaded"
    if uploaded_dir.is_dir():
        for item in sorted(uploaded_dir.glob("*.pt")):
            found = valid_weight(item)
            if found:
                return found

    for item in sorted(models_dir.glob("*.pt")):
        found = valid_weight(item)
        if found:
            return found
    return None


def detect_nvidia_gpus():
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=index,name,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, shell=False, timeout=5, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    output = []
    for line in result.stdout.splitlines():
        parts = [item.strip() for item in line.split(",", 2)]
        if len(parts) != 3:
            continue
        try:
            output.append({"index": int(parts[0]), "name": parts[1], "vramMb": int(parts[2])})
        except ValueError:
            continue
    return output


if __name__ == "__main__":
    run(probe)
