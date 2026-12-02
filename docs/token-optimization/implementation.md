# Token Optimization — Implementation Guide

## 1. Architecture Summary

The optimization layer integrates directly into the existing TypeScript control plane (`src/index.ts`, `src/registry.ts`, `src/orchestrator.ts`, `src/state-store.ts`, `src/adapters/dsh.ts`) and Python execution workers (`tools/vision_triage.py`, `tools/scan_images.py`). No separate SQLite writer, parallel approval engine, or frontend/REST server was added.

- **Single SQLite writer (`src/state-store.ts`):** Additive tables `token_usage`, `token_budget_reservations`, `token_budget_grants`, `vision_cache`, and `tool_artifacts`.
- **Single Approval Engine (`guardrails/approval_gate.ts`):** Budget increases use action `budget-increase` bound to `hashApprovalConfig({ extraTokens })`.
- **Workspace Isolation:** Context bundles, vision caches, tool artifacts, and usage/budget records are keyed by `workspaceId`.

## 2. New & Changed Modules

| File | Responsibility |
|---|---|
| `src/token-management/types.ts` | Shared types for routing, context bundles, tool descriptors, compaction, handoffs, usage, budgets, cache, and model routing |
| `src/token-management/estimation.ts` | Deterministic token estimation for text (`chars/4`), JSON payloads, and tiled image inputs |
| `src/token-management/deterministic-router.ts` | `TO-01`: Typed stage routing (`requiresLLM`), keeping idle watchers and fixed pipeline steps at 0 LLM calls |
| `src/token-management/context-manager.ts` | `TO-02`: Parses `AGENT.md`, workspace `AGENTS.md`, and `SKILL.md` into named sections, loads stage-relevant skills, preserves mandatory rules, invalidates by `policyHash` |
| `src/token-management/tool-selector.ts` | `TO-03`: Computes intersection of trusted `allowedAgents` and stage-relevant tools with compact schemas |
| `src/token-management/output-compactor.ts` | `TO-04`: Tool-specific compact projections + `paginateArtifactPayload()` for `read_tool_artifact` |
| `src/token-management/handoff-builder.ts` | `TO-05`: Typed, evidence-gated `StructuredHandoff` builder without raw chat history |
| `src/token-management/usage-tracker.ts` | `TO-08`: Provider/estimated/unknown usage persistence, `requestId+attempt` deduplication, `TOKEN_USAGE_RECORDED` events |
| `src/token-management/token-budget.ts` | `TO-09`: Transactional SQLite reservations, `observe`/`enforce` mode, `TOKEN_BUDGET_WARNING` / `TOKEN_BUDGET_PAUSED`, `ApprovalGate` budget increase |
| `src/token-management/cache-manager.ts` | `TO-10`: Version-aware exact vision cache (`workspaceId + imageSha256 + model + promptVersion + policyHash + preprocessingVersion`) |
| `src/token-management/session-compactor.ts` | `TO-07`: Bounded session compaction preserving tool-call/result pairs and authoritative SQLite state |
| `src/token-management/model-router.ts` | `TO-11`: Capability-checked routing (`deterministic` / `lightweight` / `complex`) and prompt-caching capability reporting |
| `src/tool-catalog.ts`, `src/registry.ts`, `src/adapters/dsh.ts` | Adds `read_tool_artifact`, supports `vision_triage` `provider: "auto"`, hooks cache/budget/usage/artifact storage into `ToolRegistry`, compacts DSH `output.render` |
| `src/orchestrator.ts`, `src/cli.ts`, `src/workspace.ts` | Adds `evaluateRouting()`, structured `handoff()`, `token_management` YAML validation, and CLI `usage` / `grant-budget` commands |
| `tools/vision_triage.py`, `tools/scan_images.py` | Local quality gate (`shadow`/`enabled`/`disabled`), 3x3 + center foreground vs bokeh check, inference-only image resizing, perceptual `dHash`, `max_output_tokens`, and real `google-genai` `Interaction.usage` extraction |

## 3. Configuration (`config.yaml`)

`token_management` is optional in workspace `config.yaml` (defaults to `enabled: true`, `mode: observe`, `vision.local_quality_gate: shadow`):

```yaml
token_management:
  enabled: true
  mode: observe             # observe | enforce
  run:
    soft_limit: 20000
    hard_limit: 30000
  agents:
    orchestrator: 3000
    data-agent: 12000
    trainer-agent: 5000
    evaluator-agent: 10000
  execution:
    max_llm_calls: 10
    max_agent_iterations: 5
    max_output_tokens_per_call: 1500
  context:
    max_context_tokens: 12000
    compact_at_tokens: 8000
    preserve_recent_messages: 6
    summary_max_tokens: 1000
  vision:
    local_quality_gate: shadow   # shadow | enabled | disabled
    cache_enabled: true
    uncertain_action: vision_or_manual_review
    max_inference_dim: 1024
    inference_jpeg_quality: 85
  overflow:
    pause_on_hard_limit: true
    require_approval_for_increase: true
```

To disable enforcement/optimization temporarily: set `token_management.enabled: false` (or `mode: observe` and `vision.local_quality_gate: disabled`, `vision.cache_enabled: false`).

## 4. Operations & Troubleshooting

- **Inspect usage & budget:**
  ```powershell
  npm.cmd run cli -- usage --workspace-root C:\mlops-workspaces --workspace oyster-v1 --run r_01
  ```
- **Approve and apply a budget increase:**
  ```powershell
  # budget-increase.json: {"extraTokens": 10000}
  npm.cmd run cli -- approve --workspace-root C:\mlops-workspaces --workspace oyster-v1 --run r_01 --action budget-increase --config-file .\budget-increase.json --approver operator@example.com
  npm.cmd run cli -- grant-budget --workspace-root C:\mlops-workspaces --workspace oyster-v1 --run r_01 --approval <approval-id> --extra-tokens 10000
  ```
- **`TOKEN_BUDGET_PAUSED`:** Budget hard limit or `max_llm_calls` reached in `enforce` mode. Grant a `budget-increase` approval via trusted CLI rather than weakening guardrails.
- **DSH runtime limitations:** DSH Desktop runtime hooks for per-turn tool filtering, native DSH session compaction, and host LLM token usage are unverified/unavailable locally (`CORE_READY_DSH_RUNTIME_UNVERIFIED`). Plugin enforces compaction in `output.render` and controls budget/usage on plugin-invoked Vision/summarization calls.
