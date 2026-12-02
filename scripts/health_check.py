from __future__ import annotations

import importlib.util
import json
import os
import platform
import sys

MODULES = ["PIL", "pillow_heif", "google.genai", "googleapiclient", "google.auth", "roboflow", "ultralytics", "psutil", "yaml"]
SECRETS = ["GEMINI_API_KEY", "ROBOFLOW_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"]

report = {
    "python": sys.version.split()[0],
    "platform": platform.platform(),
    "supportedPython": sys.version_info >= (3, 11),
    "modules": {},
    "configuration": {name: bool(os.environ.get(name)) for name in SECRETS},
    "geminiModelConfigured": bool(os.environ.get("GEMINI_MODEL")),
}
for name in MODULES:
    try:
        report["modules"][name] = importlib.util.find_spec(name) is not None
    except (ImportError, ModuleNotFoundError):
        report["modules"][name] = False
report["localReady"] = report["supportedPython"] and all(report["modules"][name] for name in ("PIL", "ultralytics", "psutil", "yaml"))
print(json.dumps(report, indent=2))
