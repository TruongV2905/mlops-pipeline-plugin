from __future__ import annotations

import json
import os
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file, utc_now


def generate(request, data):
    comparison_checksum = data.get("comparison", {}).get("goldenChecksum")
    evaluation_checksum = data.get("evaluation", {}).get("goldenChecksum")
    if not comparison_checksum or comparison_checksum != evaluation_checksum:
        raise ToolError("INVALID_GOLDEN_SET", "Comparison and evaluation must reference the same Golden Test Set checksum")
    destination = guard_path(data["workspaceRoot"], data["destinationDir"], mutation=True)
    destination.mkdir(parents=True, exist_ok=True)
    json_path = destination / f"{request['runId']}-evaluation.json"
    md_path = destination / f"{request['runId']}-evaluation.md"
    if json_path.exists() or md_path.exists(): raise ToolError("REPORT_IMMUTABLE", "Report for this run already exists")
    report = {"schemaVersion": "1.0", "generatedAt": utc_now(), "workspaceId": request["workspaceId"], "runId": request["runId"], "traceId": request["traceId"], "evaluation": data["evaluation"], "comparison": data["comparison"], "productionChanged": False}
    write_atomic(json_path, json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    comparison = data["comparison"]
    markdown = f"# Evaluation report\n\n- Workspace: `{request['workspaceId']}`\n- Run: `{request['runId']}`\n- Recommendation: **{comparison.get('recommendation', 'UNKNOWN')}**\n- Reason: {comparison.get('reason', 'Not provided')}\n- Production model changed: **No**\n\n## Metric deltas\n\n```json\n{json.dumps(comparison.get('delta', {}), indent=2)}\n```\n"
    write_atomic(md_path, markdown)
    return {"source": "local-report-generator", "jsonPath": str(json_path), "markdownPath": str(md_path), "jsonSha256": sha256_file(json_path), "markdownSha256": sha256_file(md_path), "productionChanged": False}


def write_atomic(path: Path, content: str):
    temp = path.with_suffix(path.suffix + ".tmp"); temp.write_text(content, encoding="utf-8"); os.replace(temp, path)


if __name__ == "__main__":
    run(generate)
