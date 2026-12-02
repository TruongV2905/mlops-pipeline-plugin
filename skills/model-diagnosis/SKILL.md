---
name: model-diagnosis
description: >-
  Evaluate baseline vs candidate models on the fixed golden test set, check
  mAP50 and per-class recall thresholds, and produce evidence-based
  recommendations without modifying production weights.
---

# Model Diagnosis

Use this skill after evaluation on the fixed golden set.

Read mAP50, mAP50-95, precision, recall, per-class values, and confusion matrix when present. Compare baseline and candidate only when golden checksum, class mapping, and evaluation config match. Compute delta as candidate minus baseline.

If any class recall is below 0.65, inspect sample counts, imbalance, missing labels, and confusion pairs, then recommend collecting or correcting data; do not mutate the dataset. Prioritize every critical-class recall target configured in the active workspace `config.yaml` (`evaluation.minRecallByClass`) and `AGENTS.md`. Always keep the baseline recommendation if mAP50 decreases or a configured critical recall target is missed. Never promote a model; output a recommendation and evidence artifact only.
