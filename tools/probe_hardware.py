from __future__ import annotations

import os

from common import ToolError, run


def probe(_request, data):
    try:
        import psutil
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "psutil is required for hardware probing") from exc
    cpu = {"logicalCores": psutil.cpu_count(logical=True), "physicalCores": psutil.cpu_count(logical=False)}
    ram_mb = round(psutil.virtual_memory().total / 1024 / 1024)
    gpu = []
    cuda_available = False
    try:
        import torch
        cuda_available = torch.cuda.is_available()
        if cuda_available:
            for index in range(torch.cuda.device_count()):
                props = torch.cuda.get_device_properties(index)
                gpu.append({"index": index, "name": props.name, "vramMb": round(props.total_memory / 1024 / 1024)})
    except ImportError:
        pass
    limits = data["workspaceConfig"]["training"]
    if gpu:
        vram = max(item["vramMb"] for item in gpu)
        batch = min(16 if vram >= 8192 else 8, int(limits["maxBatch"]))
        policy = {"device": gpu[0]["index"], "model": "yolo11n.pt", "imgsz": min(640, int(limits["maxImageSize"])), "batch": batch, "epochs": min(5, int(limits["maxEpochs"])), "workers": 0}
        status = "GPU_AVAILABLE"
    elif limits.get("allowCpu"):
        policy = {"device": "cpu", "model": "yolo11n.pt", "imgsz": min(640, int(limits["maxImageSize"])), "batch": min(2, int(limits["maxBatch"])), "epochs": min(5, int(limits["maxEpochs"])), "workers": 0, "requiresApproval": True}
        status = "CPU_ONLY_APPROVAL_REQUIRED"
    else:
        policy = None; status = "NO_GPU_CPU_DISALLOWED"
    return {"source": "local-hardware-probe", "cpu": cpu, "ramMb": ram_mb, "cudaAvailable": cuda_available, "gpus": gpu, "status": status, "proposedConfig": policy}


if __name__ == "__main__":
    run(probe)
