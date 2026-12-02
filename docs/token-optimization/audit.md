# Token Optimization — Phase 0 Source Audit & Baseline

- **Repository:** `mlops-pipeline-plugin` (`https://github.com/TruongV2905/mlops-pipeline-plugin`)
- **Branch:** `main`
- **Baseline commit SHA:** `c3e47f4c41511145e82a78671db1e8799ef2a112` (untracked `TOKEN_OPTIMIZATION_REQUIREMENTS.md` present in working tree)
- **Audit date:** 2026-12-02

## 1. Current Architecture & Existing Component Inventory

| Component | File | Current Responsibility | Duplication Risk / Reuse Plan |
|---|---|---|---|
| Plugin entry & config | `src/index.ts`, `src/env-file.ts` | Initializes `WorkspaceRegistry`, `StateStore`, `EventBus`, `ApprovalGate`, `PythonRunner`, `ToolRegistry`, `Orchestrator`; exports DSH `apply(ctx, config)` & Schemastery `Config` | Reuse `createPluginCore()` to attach `tokenManagement` services without introducing a parallel factory |
| DSH Adapter | `src/adapters/dsh.ts` | Registers tools for one `runtimeAgentRole` via `ctx.tools.register()`, cleans up via `ctx.effect()`, currently renders outputs via `JSON.stringify(value)` | Replace raw `JSON.stringify(value)` in `output.render` with `OutputCompactor`; do **not** invent DSH hooks |
| Tool Catalog & Registry | `src/tool-catalog.ts`, `src/registry.ts` | 21 tools (`20` Python + `1` `@core`), enforces agent allowlist, JSON schema, path guards, preconditions, one-time approvals, per-workspace `.env` loading | Keep as the single enforcement boundary; attach compaction, cache lookup, usage extraction & artifact persistence here |
| Orchestrator | `src/orchestrator.ts` | 14-stage deterministic state machine, evidence gates (`audit_dataset`, `start_training`, `generate_report`), max 2 retries, `recoverWorkspace()`, `HANDOFF` & `SESSION_LOG` events | Reuse `Orchestrator` for deterministic routing (`TO-01`) and structured handoff (`TO-05`) |
| State Store | `src/state-store.ts` | Single-writer `node:sqlite` (`DatabaseSync`, WAL, FK, `busy_timeout=5000`) with `workspaces`, `manifests`, `runs`, `approvals`, `events`, `evaluations` | Extend via safe additive SQLite migrations (`token_usage`, `token_budget_reservations`, `token_budget_grants`, `vision_cache`, `tool_artifacts`); **no second writer** |
| Guardrails & Approval | `guardrails/workspace_guard.ts`, `guardrails/protected_paths.ts`, `guardrails/approval_gate.ts` | Canonical path containment, read-only `golden_test_set` & `models/production/best.pt`, SHA-256 config-bound one-time approvals | Reuse `ApprovalGate` for `budget-increase` approvals; never bypass guardrails |
| Watchers | `watchers/local_watcher.ts`, `watchers/drive_watcher.ts` | Polling with re-entry lock, `automation.enabled` check, SHA-256 / Drive fileId dedup | Keep zero LLM calls on idle/discovery ticks |
| Python Tools | `tools/*.py`, `tools/common.py` | Stdin JSON request, stdout JSONL protocol v1.0, defense-in-depth path guard, redaction | Extend `tools/vision_triage.py` for local quality gate, inference resize, near-duplicate hashing, `max_output_tokens`, and real `google-genai` usage extraction |
| Agents & Skills | `agents/*/AGENT.md`, `skills/*/SKILL.md` | Role contracts (`data-agent`, `trainer-agent`, `evaluator-agent`) and 4 operational skills | Parse into named sections for selective/progressive context loading (`TO-02`) |

## 2. Trace of Current Model Requests & Token Waste Sources

1. **DSH Host Agent Tool Calls (`src/adapters/dsh.ts`):**
   - Registers all tools allowed for `runtimeAgentRole` statically (`data-agent`: 12 tools / 3,908 schema chars / ~977 est. tokens; `trainer-agent`: 6 tools / 1,634 chars / ~409 est. tokens; `evaluator-agent`: 5 tools / 1,825 chars / ~457 est. tokens).
   - `output.render` executes `JSON.stringify(value)` on the **entire** Python/Core return object, pushing every scanned image record, every audit finding path, and up to 500 stderr lines directly into LLM context.
2. **Python Gemini Vision Triage (`tools/vision_triage.py`):**
   - Calls `client.interactions.create(...)` with raw original image bytes (`base64.b64encode(image_path.read_bytes())`) regardless of resolution, increasing vision input tokens and latency.
   - No local quality gate (sharp/blur/exposure) or version-aware exact cache before calling Gemini.
   - No `generation_config.max_output_tokens` cap.
   - Completely discards `response.usage` (`total_input_tokens`, `total_output_tokens`, `total_cached_tokens`, `total_thought_tokens`, `total_tokens`), so zero provider token accounting exists.
3. **Context & Skill Loading:**
   - No progressive loader exists; loading full role `AGENT.md` + all skills + workspace `AGENTS.md` consumes:
     - `data-agent`: `1995 + 952 + 805 + 533 = 4,285` chars (~1,073 est. tokens)
     - `trainer-agent`: `1603 + 855 + 533 = 2,991` chars (~749 est. tokens)
     - `evaluator-agent`: `1428 + 824 + 533 = 2,785` chars (~697 est. tokens)
4. **Handoffs, Retries, Budget & Session Management:**
   - `Orchestrator.handoff()` emits `{ from, to, reason }` without structured dataset/checkpoint/audit references.
   - No deterministic routing decision helper (`requiresLLM`) exists to short-circuit routine stages.
   - No session compaction, token budget reservation/enforcement, or usage deduplication exists.

## 3. DSH & Provider Capability Matrix (Verified Locally)

| Capability | Verification Source | Status | Notes |
|---|---|---|---|
| DSH tool registration & lifecycle | `src/adapters/dsh.ts`, `node_modules/@deepseek-ai/schemastery` (3.19.0), `@deepseek-ai/cosmokit` | **PARTIAL / STATIC** | `ctx.tools.register` & `ctx.effect` verified in contract/unit tests; DSH Desktop runtime not installed locally (`CORE_READY_DSH_RUNTIME_UNVERIFIED`) |
| DSH per-turn dynamic tool filtering | `node_modules/@deepseek-ai/*`, `src/adapters/dsh.ts` | **BLOCKED / UNSUPPORTED** | `DshToolsService` only exposes static `register(...)` at mount; no per-turn filter hook verified |
| DSH-native session compaction / context injection / usage metadata | `node_modules/@deepseek-ai/*` | **BLOCKED / UNSUPPORTED** | DSH Desktop SDK hooks for native session history, compaction, and host LLM token usage are not present/verified locally |
| Gemini Vision (`google-genai==3.6.1`) | `.venv/Lib/site-packages/google/genai/_gaos/types/interactions/{usage,interaction,createmodelinteraction}.py` | **SDK VERIFIED (LIVE UNRUN)** | `client.interactions.create(...)` accepts `generation_config`, `system_instruction`, `response_format` and returns `Interaction.usage` (`total_input_tokens`, `total_output_tokens`, `total_cached_tokens`, `total_thought_tokens`, `total_tokens`). Live API key not supplied in sandbox |
| Python runtime (`py` / `.venv`) | `tests/smoke.ts`, `run_command` | **BLOCKED IN SANDBOX** | `.venv` references `D:\Python\python.exe` outside sandbox; `py` launcher is unavailable inside sandbox |

## 4. Phase 0 Baseline Execution Results

- **Commands run on baseline (`c3e47f4`):**
  - `npm.cmd run typecheck`: **PASS**
  - `npm.cmd test`: **19 pass, 0 fail, 2 skip** (`real Python hello_world` skipped due to missing `py` launcher in sandbox; `symlink escape` skipped by OS policy). Note: parallel `mkdir` in `tests/helpers.ts` can intermittently raise transient `EPERM` inside the Windows sandbox.
- **Baseline token measurements (SIMULATED / static repository baseline):**
  - Tool schema sizes: `data-agent` 3,908 chars (~977 est. tokens), `trainer-agent` 1,634 chars (~409 est. tokens), `evaluator-agent` 1,825 chars (~457 est. tokens).
  - Instruction + all role skills + workspace `AGENTS.md`: `data-agent` ~1,073 est. tokens, `trainer-agent` ~749 est. tokens, `evaluator-agent` ~697 est. tokens.
  - Uncompacted 20-image & 100-image `scan_images` / `audit_dataset` / `read_stderr` payloads will be measured side-by-side against compacted projections in `docs/token-optimization/benchmark.md` (`SIMULATED` fixture baseline, clearly separated from live Gemini usage).
