from __future__ import annotations

import argparse
import importlib.util
import json
import os
import platform
import sys

MODULES = ["PIL", "pillow_heif", "google.genai", "googleapiclient", "google.auth", "roboflow", "ultralytics", "psutil", "yaml"]
SECRETS = ["GEMINI_API_KEY", "ROBOFLOW_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"]

parser = argparse.ArgumentParser()
parser.add_argument("--profile", choices=("core", "full"), default="full")
args = parser.parse_args()

report = {
    "python": sys.version.split()[0],
    "platform": platform.platform(),
    "supportedPython": sys.version_info >= (3, 11),
    "modules": {},
    "configuration": {name: bool(os.environ.get(name)) for name in SECRETS},
    "geminiModelConfigured": bool(os.environ.get("GEMINI_MODEL")),
    "profile": args.profile,
}
for name in MODULES:
    try:
        report["modules"][name] = importlib.util.find_spec(name) is not None
    except (ImportError, ModuleNotFoundError):
        report["modules"][name] = False
report["torch"] = {"installed": False, "cudaBuild": None, "cudaAvailable": False}
if args.profile == "full" and importlib.util.find_spec("torch") is not None:
    try:
        import torch
        report["torch"] = {
            "installed": True,
            "cudaBuild": getattr(torch.version, "cuda", None),
            "cudaAvailable": bool(torch.cuda.is_available()),
        }
    except Exception as exc:
        report["torch"]["loadError"] = type(exc).__name__
required = ("PIL", "psutil", "yaml") if args.profile == "core" else ("PIL", "ultralytics", "psutil", "yaml")
report["localReady"] = report["supportedPython"] and all(report["modules"][name] for name in required)
report["warnings"] = []
if args.profile == "full" and report["torch"]["installed"] and not report["torch"]["cudaBuild"]:
    report["warnings"].append("cpu_torch_detected")
print(json.dumps(report, indent=2))
