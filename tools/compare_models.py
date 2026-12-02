from __future__ import annotations

from common import ToolError, run


def compare(_request, data):
    baseline = data.get("baseline"); candidate = data.get("candidate")
    if not baseline or not isinstance(baseline, dict): raise ToolError("BASELINE_MISSING", "Baseline evaluation is required")
    if not candidate or not isinstance(candidate, dict): raise ToolError("CANDIDATE_MISSING", "Candidate evaluation is required")
    if baseline.get("goldenChecksum") != candidate.get("goldenChecksum"):
        raise ToolError("INVALID_GOLDEN_SET", "Baseline and candidate must use the same golden checksum")
    bm = baseline.get("metrics") or {}; cm = candidate.get("metrics") or {}
    required = ("map50", "map50_95", "precision", "recall")
    if any(not isinstance(bm.get(key), (int, float)) or not isinstance(cm.get(key), (int, float)) for key in required):
        raise ToolError("EVALUATION_INVALID", "Evaluation metrics are incomplete")
    delta = {key: float(cm[key]) - float(bm[key]) for key in required}
    class_name = data.get("className") or "harvest_ready"
    threshold = (data["workspaceConfig"].get("evaluation") or {}).get("minRecallByClass", {}).get(class_name)
    candidate_class = (cm.get("perClass") or {}).get(class_name, {})
    reasons = []
    if delta["map50"] < 0: reasons.append("candidate mAP50 decreased")
    if threshold is not None and (candidate_class.get("recall") is None or candidate_class["recall"] < threshold):
        reasons.append(f"candidate {class_name} recall is below {threshold}")
    recommendation = "KEEP_BASELINE" if reasons else "PROMOTE_CANDIDATE"
    if not reasons: reasons.append("candidate does not reduce mAP50 and satisfies configured class recall thresholds")
    return {"source": "deterministic-evaluation-policy", "goldenChecksum": candidate["goldenChecksum"], "delta": delta, "recommendation": recommendation, "reason": "; ".join(reasons), "productionChanged": False}


if __name__ == "__main__":
    run(compare)
