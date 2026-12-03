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

- **Data stage (`data-agent` or `all`):** `scan_images` -> `process_images` (batch via `imagePaths[]` or `sourceDir`) -> `vision_triage` (batch via `imagePaths[]` or `sourceDir` with `provider: "auto"`; automatically moves `REJECTED` to `images/rejected` and `BORDERLINE` to `images/borderline`) -> (`drive_list`/`drive_download` batch via `fileIds[]`+`destinations[]`, `roboflow_upload` batch via `sourceDir: "images/processed"` or `imagePaths[]`). The user annotates and creates dataset versions directly on Roboflow.
  - When handling multiple images, always call the batch/parallel parameters once instead of looping one image per LLM turn.
- **Training stage (`trainer-agent` or `all`):**
  - If mounted in single-role mode and `roleLocked` is false, switch live with `switch_agent_role({ role: "trainer-agent" })` (or ask the user to run `/mlops-role trainer-agent`) instead of restarting DSH.
  - Run `probe_hardware` -> fetch the latest dataset version from Roboflow via `export_yolo` (defaults to `versionId: "latest"` into `datasets/v<N>`, or use local dataset) -> run `audit_dataset` (`passed: true` required) -> request human CLI approval (`start-training`) -> `start_training`.
  - On `CUDA_OOM` with `attempts < 2`: `read_stderr` -> `propose_heal_config` -> request new approval (`retry-training`) -> `start_training`.
- **Evaluation & comparison (`evaluator-agent` or `all`):**
  - Switch live with `switch_agent_role({ role: "evaluator-agent" })` (or `/mlops-role evaluator-agent`).
  - Check `hasProductionModel` (returned by `start_training` and `list_workspaces`):
    - **Branch A (`hasProductionModel: true`):** Immediately call `eval_golden_set({ modelRole: "both", baselineModelPath: "models/production/best.pt", candidateModelPath: "<trained best.pt>", goldenDataYaml, config })` (`goldenChecksum` is auto-computed and verified immutable when omitted) -> `compare_models` -> `generate_report`.
    - **Branch B (`hasProductionModel: false`):** Notify the user/UI to add a `.pt` model under `models/uploaded/<file>.pt`. When the user clicks re-compare, call `eval_golden_set({ modelRole: "both", baselineModelPath: "<trained best.pt>", candidateModelPath: "models/uploaded/<file>.pt", goldenDataYaml, config })` -> `compare_models` -> `generate_report`. Never overwrite `models/production/best.pt`.

## 3. Where to Read in `docs/` If Unsure

- Full flow & docs map: `docs/harness-flow.md`
- CLI, `.env` rules, tool catalog, DSH config: `docs/documentation.md`
- State machine, evidence gates, approvals, guardrails: `docs/architecture.md`
- Storage layout, Python/Node requirements, ACLs: `docs/infrastructure.md`
- Token optimization (`TO-01`..`TO-11`): `docs/token-optimization/implementation.md` and `docs/token-optimization/checklist.md`
