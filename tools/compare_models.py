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
    evaluation_policy = data["workspaceConfig"].get("evaluation") or {}
    min_recall_by_class = evaluation_policy.get("minRecallByClass") or {}
    warnings = [] if min_recall_by_class else ["NO_RECALL_THRESHOLDS_CONFIGURED"]
    requested_class = data.get("className")
    if requested_class:
        target_thresholds = {requested_class: min_recall_by_class[requested_class]} if requested_class in min_recall_by_class else {}
    else:
        target_thresholds = dict(min_recall_by_class)
    per_class = cm.get("perClass") or {}
    reasons = []
    if delta["map50"] < 0:
        reasons.append("candidate mAP50 decreased")
    for class_name, threshold in target_thresholds.items():
        candidate_class = per_class.get(class_name, {})
        if candidate_class.get("recall") is None or candidate_class["recall"] < threshold:
            reasons.append(f"candidate {class_name} recall is below {threshold}")
    recommendation = "KEEP_BASELINE" if reasons else "PROMOTE_CANDIDATE"
    if not reasons:
        reasons.append("candidate does not reduce mAP50 and satisfies configured class recall thresholds")
    return {
        "source": "deterministic-evaluation-policy",
        "goldenChecksum": candidate["goldenChecksum"],
        "checkedClasses": sorted(target_thresholds.keys()),
        "delta": delta,
        "recommendation": recommendation,
        "reason": "; ".join(reasons),
        "warnings": warnings,
        "productionChanged": False,
    }


if __name__ == "__main__":
    run(compare)
