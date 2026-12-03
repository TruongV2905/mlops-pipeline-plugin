---
name: mlops-pipeline-flow
description: >-
  End-to-end MLOps pipeline runbook, onboarding sequence, live role switching
  (switch_agent_role / /mlops-role), approval gates, and docs lookup map for
  the mlops-pipeline-plugin. Use whenever the agent needs to orient itself in
  the pipeline flow or verify which docs file covers a subsystem.
---

# MLOps Pipeline Flow & Docs Map

Follow this deterministic lifecycle when operating `mlops-pipeline-plugin`:

## 1. Onboarding Sequence (Bootstrap)

1. Call `mlops_onboarding_status()` to check `workspaceRoot`, `python`, discovered `workspaces`, `activeRole`, and `docs`.
2. If `status === "NEEDS_WORKSPACE_ROOT"`, call `configure_workspace_root({ workspaceRoot })`.
3. If no valid workspace exists yet, call `init_workspace({ workspaceId, domain, classes, mode, confirmPythonBootstrap: true, pythonProfile: "core" | "full" | "gpu" })` to run the 7-step readiness flow (validate root, scaffold workspace, inspect `.venv`, bootstrap Python when approved, check per-capability dependencies, probe CPU/GPU/RAM, and return UI readiness).
4. If Python dependencies were not bootstrapped yet during `init_workspace`, call `bootstrap_python_env({ confirm: true, profile: "core" | "full" })` (reuses ready `.venv` or `py` automatically unless `force: true`).
5. Call `create_run({ workspaceId, runId? })` before calling any pipeline tool.

## 2. Pipeline Stages & Role Switching (No DSH Restart Needed)

- **Data stage (`data-agent` or `all`):** `scan_images` -> `process_images` (batch via `imagePaths[]` or `sourceDir`) -> `vision_triage` (batch via `imagePaths[]` or `sourceDir` with `provider: "auto"`; automatically moves `REJECTED` to `images/rejected` and `BORDERLINE` to `images/borderline`) -> (`drive_*` batch via `fileIds[]`+`destinations[]`/`sources[]`, `roboflow_upload` batch via `sourceDir: "images/processed"` or `imagePaths[]`, `verify_batch`, `generate_version` [requires `dataset-version` approval], `export_yolo`) -> `audit_dataset`.
  - When handling multiple images, always call the batch/parallel parameters once instead of looping one image per LLM turn.
  - Required gate before training: `audit_dataset` must pass (`passed: true`).
- **Training stage (`trainer-agent` or `all`):**
  - If mounted in single-role mode and `roleLocked` is false, switch live with `switch_agent_role({ role: "trainer-agent" })` (or ask the user to run `/mlops-role trainer-agent`) instead of restarting DSH.
  - Run `probe_hardware` -> request human CLI approval (`start-training`) -> `start_training`.
  - On `CUDA_OOM` with `attempts < 2`: `read_stderr` -> `propose_heal_config` -> request new approval (`retry-training`) -> `start_training`.
- **Evaluation & comparison (`evaluator-agent` or `all`):**
  - Switch live with `switch_agent_role({ role: "evaluator-agent" })` (or `/mlops-role evaluator-agent`).
  - Run `eval_golden_set` twice on the same `goldenDataYaml` and `goldenChecksum`: once with `modelRole: "baseline"` (old/production model) and once with `modelRole: "candidate"` (newly trained `best.pt`).
  - Run `compare_models` -> `generate_report`. Never overwrite `models/production/best.pt`.

## 3. Where to Read in `docs/` If Unsure

- Full flow & docs map: `docs/harness-flow.md`
- CLI, `.env` rules, tool catalog, DSH config: `docs/documentation.md`
- State machine, evidence gates, approvals, guardrails: `docs/architecture.md`
- Storage layout, Python/Node requirements, ACLs: `docs/infrastructure.md`
- Token optimization (`TO-01`..`TO-11`): `docs/token-optimization/implementation.md` and `docs/token-optimization/checklist.md`
