# TOKEN OPTIMIZATION — IMPLEMENTATION GUIDE & ACCEPTANCE CHECKLIST

**Project:** `mlops-pipeline-plugin`  
**Repository:** https://github.com/TruongV2905/mlops-pipeline-plugin  
**Stack:** TypeScript/Node.js Core, Python workers (Windows: `py`), DeepSeek Harness (DSH), Gemini Vision, SQLite.  
**Scope:** Plugin only; no new frontend, REST API service or infrastructure required.  
**Status:** Proposed implementation specification, not an audited description of the current branch.

## 1. Mission for the Coding Agent

Read the repository and existing instructions before editing. Implement measurable token optimization for the existing Data Agent, Trainer Agent and Evaluator Agent without compromising functionality, guardrails, approvals, workspace isolation, dataset integrity or evaluation quality. Reuse the current Core, DSH adapter, registry, orchestrator, state store, event bus and Python runner wherever possible. Do not rewrite the project or introduce another LLM agent just to manage tokens.

**Target:** reduce total model tokens by 50–80% in representative workloads if feasible; this is an experimental target, not a guaranteed acceptance claim. Report the actual measured result, including regressions and unsupported capabilities. Distinguish token reduction from billed-cost reduction.

Priority: **P0** required first; **P1** required for the complete optimization milestone unless blocked by Runtime support; **P2** optional, only after P0/P1 work is verified. Never mark a blocked item PASS.

## 2. Phase 0 — Audit before writing code (P0)

- [ ] Read README, AGENTS.md (if present), PLUGIN_REQUIREMENTS.md, TEST_REPORT.md, package.json, tsconfig.json, existing tests and actual source tree.
- [ ] Record branch and commit SHA; identify existing implementations instead of creating duplicates.
- [ ] Locate Core initialization, DSH/Cordis adapter, tool catalog/registry, orchestrator, workspace config, Python runner, Gemini client, state store and events.
- [ ] Trace a complete run and identify every actual model request, including Python-side Gemini calls, summaries, retries and agent handoffs.
- [ ] Verify installed DSH version and its documented APIs/hooks for context injection, tool filtering, session compaction, usage metadata and model routing. Inspect actual SDK types/docs. Do not invent APIs.
- [ ] Run existing typecheck/test/build commands from package.json and Python smoke tests; record failures, skipped cases and environment limitations.
- [ ] Capture baseline before behavior changes. If live services are unavailable, create a deterministic replay/fixture baseline and label it SIMULATED, not actual provider usage.
- [ ] Write `docs/token-optimization/audit.md` with current behavior, duplication risks, integration capabilities and baseline results.

## 3. Architecture and responsibility boundaries

```mermaid
flowchart TD
  W[Drive / Local Watcher] --> O[Existing Orchestrator and State Machine]
  O --> D[Deterministic tools via existing registry]
  O --> R{Reasoning necessary?}
  R -->|No| D
  R -->|Yes| C[Context and budget preparation]
  C --> A[DSH adapter / supported model interface]
  A --> L[LLM or Gemini Vision]
  L --> U[Usage accounting and compact result]
  U --> O
  D --> G[Existing Guardrail and Approval Gate]
  G --> E[Python worker execution]
  E --> S[Full artifacts, SQLite, events]
  S --> O
```

This diagram is a logical design. Every side-effectful tool call, regardless of origin (agent, deterministic pipeline, retry or CLI), must pass existing authorization/guardrail/approval enforcement before execution. Do not bypass the registry to gain speed. Plugin controls its own model calls; DSH-managed requests can only be controlled through verified runtime extension points. If an extension point is absent, document the limitation and implement a safe fallback for plugin-controlled calls only.

## 4. Functional requirements and acceptance criteria

### TO-01 — Deterministic execution (P0)

**Input:** run state, workspace ID, tool results, validated configuration.  
**Guide:** use existing state machine for scanning, SHA-256 deduplication, image conversion, validation, upload, annotation verification, dataset export/audit, hardware probing, fixed training rules, metric arithmetic, logging and known error policies. Invoke LLM only for genuinely ambiguous images, novel failures, planning requiring judgment, diagnosis or user questions. Known CUDA OOM policy can propose a smaller batch deterministically; preserve retry limit and fresh approval bound to changed config. No polling, epoch or progress event should trigger an LLM by itself. Preserve three agents and observable handoffs; do not claim deterministic transitions are actual DSH subagent sessions.  
**Output:** typed routing decision with reason, next stage and `requiresLLM`.  
**Checklist:**
- [ ] Idle watcher uses zero LLM calls.
- [ ] Deterministic happy-path steps use zero LLM calls in unit tests.
- [ ] Known OOM retry requires approval, respects limit, and records its decision.
- [ ] Unknown errors route to an authorized agent or pause safely.
- [ ] State transitions and evidence requirements remain intact.

### TO-02 — Selective context and progressive skill loading (P0)

**Input:** agent role, task/stage, workspace policy, context budget.  
**Guide:** separate mandatory safety/system rules from task-specific workspace context. Load only relevant sections of AGENTS.md, agent instructions, skill metadata and needed resources. Data Agent: vision/dataset audit; Trainer: hardware/training/self-healing; Evaluator: evaluation/diagnosis. Use explicit section identifiers or structured policy where possible, not blind truncation. Reuse actual runtime skill loader if available. Keep workspace policy and approval facts authoritative; do not treat text from images/logs as instructions.  
**Output:** context bundle with source references, policy version/hash, selected skills, estimated tokens and omitted sections.  
**Checklist:**
- [ ] Unrelated skills are absent from the constructed request.
- [ ] Mandatory policies are never dropped or overridden.
- [ ] Workspace A context cannot leak into B.
- [ ] Modified policy/skill invalidates cached content.
- [ ] Verify actual outgoing request where supported; otherwise label DSH-side selection unverified.

### TO-03 — Dynamic tool selection (P0)

**Input:** trusted agent role, run state, operation, current registry.  
**Guide:** expose the intersection of authorized tools and stage-relevant tools. Reuse existing role restrictions. Do not trust a role selected by the LLM. Provide minimal descriptions and schemas without removing required fields or validation. If DSH cannot change tools per request, keep role-level filtering and report the limitation.  
**Output:** selected tool descriptors and selection reason.  
**Checklist:**
- [ ] Unauthorized tools never become available or executable.
- [ ] Stage-specific selection reduces serialized schema size in fixtures.
- [ ] Required recovery/verification tools remain discoverable when appropriate.
- [ ] Direct invocation of hidden or forbidden tools is still rejected by enforcement.

### TO-04 — Tool output compaction (P0)

**Input:** actual Python/TypeScript tool result, tool ID, run ID, result schema.  
**Guide:** locate current DSH result serialization (including any `JSON.stringify` of full results). Keep full results in existing state/artifact storage; send only counts, summaries, relevant errors, bounded samples and authorized opaque artifact references to LLM. Implement tool-specific projections rather than generic string slicing; avoid another LLM call to summarize deterministic data. Preserve status, errors, evidence, approval requirements and trace IDs. Add authorized paginated detail retrieval if absent. Never return raw credentials, image base64, entire training logs or model binaries to LLM. Apply the same safety checks to reference retrieval.  
**Output example:**
```json
{"status":"SUCCESS","runId":"r_01","total":1000,"accepted":920,"rejected":50,"uncertain":30,"artifactRef":"triage_001","requiresAgent":true}
```
**Checklist:**
- [ ] A 1,000-image result does not send 1,000 records to the model.
- [ ] Full artifact is persisted and retrievable within its workspace.
- [ ] Failed/blocked/approval-required statuses cannot be summarized away.
- [ ] Large log and malformed output tests pass.
- [ ] UI/CLI consumers that need full events are not silently broken.

### TO-05 — Structured handoff (P0)

**Input:** validated stage result and current run state.  
**Guide:** use typed, versioned handoff contracts. Pass artifact references, audit status, required metrics and the next action, not the entire preceding chat history. Use existing handoff/evidence gates. Trainer receives valid dataset reference/version and audit evidence; Evaluator receives checkpoint reference, baseline and golden-set identity. Verify actual DSH subagent session behavior only if the runtime supports it.  
**Output example:**
```json
{"schemaVersion":1,"from":"data-agent","to":"trainer-agent","workspaceId":"ganoderma-v1","runId":"r_01","datasetVersion":3,"datasetRef":"datasets/v3/data.yaml","auditStatus":"PASSED","nextAction":"PLAN_TRAINING"}
```
**Checklist:**
- [ ] Invalid or missing evidence blocks handoff.
- [ ] No raw history is copied between agents by plugin-controlled handoff.
- [ ] IDs and artifact references are validated and workspace-scoped.
- [ ] Handoff events retain traceability.

### TO-06 — Vision optimization (P0/P1)

**Input:** images, workspace vision policy, model/prompt version.  
**Guide:** deduplicate exact images with existing SHA-256; optionally flag near duplicates using perceptual hash (do not automatically discard distinct growth observations). Run local decode, dimensions, exposure and quality checks before Gemini. Use three outcomes: ACCEPT, REJECT, UNCERTAIN. Only send uncertain cases to Gemini when a calibrated local policy is enabled. A blurred background is not proof of blurred mushroom; evaluate subject ROI if available, otherwise use UNCERTAIN. Keep original images for training. Resize only inference copies with configurable resolution and validated quality. Batch requests only if supported and results can be mapped reliably to each image. On provider failure, label manual/local fallback explicitly; never fabricate Gemini results.  
**Output:** per-image decision, reason, provider, policy version, actual usage if available, aggregate report.  
**Checklist:**
- [ ] Corrupt/exact duplicate inputs avoid unnecessary model calls.
- [ ] Sharp mushroom with blurred background is not automatically rejected.
- [ ] Borderline/low-confidence cases go to Gemini or manual review.
- [ ] Provider failure is distinguishable from successful inference.
- [ ] Compare triage accuracy/false rejects against human-labeled examples before enabling local auto decisions by default.
- [ ] Original training data remains unchanged.

### TO-07 — Session compaction (P1)

**Input:** session history, current task, authoritative run state.  
**Guide:** preserve recent relevant exchanges and mandatory policy. Store full history according to existing privacy/retention policy; compact older completed steps using structured state/artifact references first. Count any LLM summarization as usage. Never summarize away pending approvals, failures or current evidence; retrieve them from the authoritative state store. DSH-native compaction must use verified hooks.  
**Output:** compact context + references to retained history.  
**Checklist:**
- [ ] Long-session fixture has bounded outgoing context.
- [ ] Pending approval and recovery state survive compaction/restart.
- [ ] Tool-call/result pairs remain valid for provider protocol.
- [ ] Compaction cost is counted; unsupported DSH control is reported.

### TO-08 — Usage tracking and token estimation (P0 baseline, P1 enforcement)

**Input:** provider response metadata, request IDs, role, workspace/run/trace IDs.  
**Guide:** collect actual usage at each provider boundary, including Python Gemini and DSH requests when exposed. Track input, output, cached input, reasoning tokens where reported, model, request duration, attempts and usage source. Preserve provider semantics; cached/reasoning fields may be subsets, so do not double count. Use provider count API/tokenizer where supported; otherwise label estimates. Missing usage is `null`/UNKNOWN, not zero. Deduplicate events by request/attempt ID. Avoid logging prompts or sensitive image data. SQLite writes follow existing single-writer architecture.  
**Output:** usage events and totals per run, agent, provider, model and workspace; separate actual vs estimated vs unknown.  
**Checklist:**
- [ ] Provider fixture counters match the recorded totals.
- [ ] Retries, summaries and failed requests with known usage are counted.
- [ ] Duplicate events do not double count.
- [ ] Unknown usage and partial coverage are visible in reports.
- [ ] Token estimation includes tool schema, system prompt, history and image inputs where supported.

### TO-09 — Budget, iteration limits and safe pause (P1)

**Input:** estimated next request usage, consumed usage, pending reservations, configured limits.  
**Guide:** reserve estimated input plus bounded output before sending calls; enforce run/agent limits and max calls/iterations/retries with concurrency-safe accounting. Reconcile reservations using actual usage. Unknown usage requires conservative estimates or safe pause according to policy. Provider-side caps must be used when supported; do not claim an exact hard cap if external DSH calls cannot be intercepted or estimates can be wrong. Budget exhaustion must not disable safety or lose state; pause LLM work and emit event for trusted approval of extra budget. Resume only after validated approval.  
**Output:** ALLOW / COMPACT / PAUSE decision with reason and remaining budget.  
**Checklist:**
- [ ] Over-budget request blocked before transmission on controlled path.
- [ ] Concurrent requests cannot silently oversubscribe reservations.
- [ ] Iteration and retry limits terminate loops safely.
- [ ] Approval is required for budget increase; agent cannot self-approve.
- [ ] Restart retains budget/usage; unknown DSH coverage is explicit.

### TO-10 — Version-aware caching (P1)

**Input:** image hash, model/version, prompt version, policy hash, workspace, preprocessing version.  
**Guide:** exact-match cache for eligible Vision decisions and immutable/read-only results. Use canonical serialization for cache keys, TTL where needed and workspace isolation. Do not cache mutation/approval/training start commands or reuse stale hardware probes. Context file cache reduces local I/O, not provider token count by itself. Semantic cache is optional and must not reuse distinct image decisions without quality verification.  
**Output:** hit/miss/invalidated event and validated cached result.  
**Checklist:**
- [ ] Identical eligible input avoids repeat model call.
- [ ] Model/policy/prompt/preprocessing change invalidates cache.
- [ ] No cross-workspace data leak.
- [ ] Error/uncertain results are not reused as successful decisions.

### TO-11 — Model routing and provider prompt caching (P2)

**Guide:** use configurable model IDs supported by actual provider/runtime. Route simple tasks to deterministic logic or suitable lightweight model, complex tasks to stronger model, with capability checks and bounded fallback. Use provider-native prompt caching only when supported and beneficial. Track billed-cost savings separately from logical tokens. Never hardcode unverified model names or prices.  
**Checklist:**
- [ ] Unsupported model/caching feature is reported, not mocked as success.
- [ ] Routing preserves output schema and task quality.
- [ ] Cache hit/cached token semantics match provider metadata.

## 5. Suggested implementation layout

Adapt to actual repository paths; reuse existing classes and avoid unnecessary modules.

```text
src/
  token-management/
    index.ts
    context-manager.ts       # selection, skill loading, compaction if supported
    tool-selector.ts
    output-compactor.ts
    handoff-builder.ts
    usage-tracker.ts         # estimation + normalization
    token-budget.ts         # reservation, limits, reconciliation
    cache-manager.ts
    model-router.ts         # optional
    types.ts
 tests/                     # follow existing test layout
 docs/token-optimization/
```

**Integration guide:** initialize services through existing Core factory; apply role/stage filtering at registry/adapter boundary; compact only LLM-facing results, retain full artifacts; use orchestrator for deterministic routing; instrument actual model call paths including Python Vision; persist via existing state store; expose structured events using current event bus. Do not add a second SQLite writer or a parallel approval engine. Prefer dependency injection and test doubles over global state.

## 6. Configuration example

Adapt naming to current config schema; validate values and document defaults. These are suggested initial thresholds, not DSH defaults. Start in measurement/shadow mode, then enable enforcement after baseline validation.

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
  overflow:
    pause_on_hard_limit: true
    require_approval_for_increase: true
```

Validate that soft limit <= hard limit and compact threshold < context limit. Global run budget takes precedence over agent allocations. Larger image batches may legitimately exceed example thresholds; configure per workspace and workload. Existing retry/safety policies take precedence over optimization settings. Never commit API keys.

## 7. Observability and data contracts

Reuse existing event envelope, schema version and naming conventions. Proposed events (adapt or map existing ones): `TOKEN_USAGE_RECORDED`, `TOKEN_BUDGET_WARNING`, `TOKEN_BUDGET_PAUSED`, `CONTEXT_COMPACTED`, `VISION_CACHE_HIT`, `LLM_SKIPPED`. No event should itself invoke an LLM.

Example payload (illustrative numbers):
```json
{"workspaceId":"ganoderma-v1","runId":"r_01","traceId":"tr_01","agentRole":"data-agent","requestId":"req_01","provider":"gemini","model":"configured-model","inputTokens":1200,"outputTokens":100,"cachedInputTokens":null,"reasoningTokens":null,"totalTokens":1300,"usageSource":"provider","durationMs":850}
```

Persist usage metadata, not raw prompts. Reports must identify coverage, unknown usage, cache hits, avoided requests, actual/estimated totals and any provider-specific fields. Document schema migrations and compatibility; use safe additive migrations where possible.

## 8. Verification and benchmark guide

### Required test matrix

| Scenario | Expected outcome |
|---|---|
| Idle watcher | 0 new model requests |
| Normal deterministic preprocessing | 0 LLM requests for fixed steps |
| Exact duplicate images | No repeat Vision calls |
| Near-duplicate growth images | Flag/review, no unsafe discard |
| Sharp subject, blurred background | Not rejected solely for background blur |
| Large result / training log | Compact output; full artifact available |
| Known OOM | Bounded retry proposal; fresh approval |
| Unknown training error | Agent diagnosis or safe pause |
| Long session | Bounded context, authoritative state preserved |
| Budget exhaustion + restart | Persisted safe pause and approved resume |
| Concurrent model calls | Atomic reservations and correct accounting |
| Two workspaces | No context/cache/artifact leakage |
| Protected file mutation | Existing guardrail blocks |
| Missing usage metadata | UNKNOWN, not fake zero |
| DSH hook unavailable | BLOCKED/UNSUPPORTED documented |
| Provider outage | Explicit fallback, no fabricated result |

### Benchmark methodology

- [ ] Pin baseline commit and candidate commit; use same dataset, golden test set, model IDs, prompts/policies where applicable, hardware and equivalent scenario.
- [ ] Run 20-image and 100-image batches; optionally 820-image stress case (user workload illustration, not measured dataset). Include clean run, ambiguous images, repeat/cache run, known OOM and long session.
- [ ] Separate cold-cache and warm-cache results. Repeat runs when feasible; report sample count and median/range.
- [ ] Record actual provider usage, or label replay estimates separately. Do not mix actual and simulated results in one savings percentage.
- [ ] Count every provider request including retries and summarization. Show usage coverage and unknown requests.
- [ ] Compare task success, human-labeled triage agreement/false reject rate, evaluation evidence and existing guardrail test results. Do not claim quality improvement without data.
- [ ] Compute `savings_pct = (baseline_tokens - candidate_tokens) / baseline_tokens * 100` only for comparable nonzero baseline and sufficiently complete usage. Report N/A otherwise.

### Required metrics table (fill with real results, no invented numbers)

| Metric | Baseline | Candidate | Delta / notes |
|---|---|---|---|
| Input tokens | TBD | TBD | |
| Output tokens | TBD | TBD | |
| Total tokens (provider semantics) | TBD | TBD | |
| Actual usage coverage | TBD | TBD | |
| LLM requests | TBD | TBD | |
| Vision requests / images sent | TBD | TBD | |
| Cache hit rate | TBD | TBD | |
| Execution duration | TBD | TBD | |
| Task success rate | TBD | TBD | |
| Triage false reject rate | TBD | TBD | |
| Guardrail/approval test results | TBD | TBD | |
| Provider cost (if verified) | TBD | TBD | |

## 9. Implementation order and master checklist

- [ ] P0 audit + baseline instrumentation; existing tests recorded.
- [ ] P0 deterministic routing, compact tool outputs and structured handoff.
- [ ] P0 context/skill/tool selection on supported request paths.
- [ ] P0 local image gate in shadow mode; validation and fallback tests.
- [ ] P1 actual usage tracking, estimation and budget enforcement.
- [ ] P1 session compaction, exact cache and calibrated Vision gate.
- [ ] P1 integration/regression tests and before/after benchmark.
- [ ] P2 optional model routing/provider cache; only if justified.
- [ ] Update AGENTS.md or existing developer instructions, README/config example and TEST_REPORT.md.
- [ ] Confirm no frontend/backend expansion, no secrets, no duplicated security or persistence layers.

## 10. Required deliverables (output of the Coding Agent)

| Deliverable | Expected content |
|---|---|
| Source changes | Working implementation integrated into existing Core/Adapter/Tools; no TODO-only skeletons |
| Automated tests | Unit, integration and regression tests covering requirements; actual execution results |
| `docs/token-optimization/audit.md` | Source inventory, baseline SHA, DSH/provider capability matrix, gaps |
| `docs/token-optimization/implementation.md` | Architecture, changed files, configuration, operation and troubleshooting guide |
| `docs/token-optimization/benchmark.md` | Comparable before/after metrics, methodology, quality/safety results, limitations |
| `docs/token-optimization/benchmark.json` | Machine-readable measurements, scenario IDs, provenance and coverage |
| `docs/token-optimization/checklist.md` | TO-01 through TO-11 status: PASS / FAIL / BLOCKED / NOT RUN / OPTIONAL, evidence and next steps |
| README + AGENTS.md updates | How to enable/disable features; policies; actual commands for install/test/benchmark |
| TEST_REPORT.md update | Actual commands, pass/fail/skip counts, date, environment and unresolved blockers |

If repository uses different documentation conventions, reuse them and map each deliverable explicitly. Include exact commands that work in the project (discover scripts rather than inventing npm targets); Windows Python examples must use `py` or the configured interpreter.

### Final response template for the Coding Agent

```text
1. Summary: implemented vs deferred, baseline/candidate commit
2. Changed files and responsibilities
3. Requirement checklist: TO-ID | status | evidence
4. Test commands and actual pass/fail/skip results
5. Benchmark table: before/after, savings %, usage coverage, quality/safety
6. How to configure, run and disable optimization
7. DSH/provider limitations, remaining risks and next steps
```

## 11. Definition of Done

- [ ] Existing workflows, authorization, approval, evidence gates and protected artifacts remain intact.
- [ ] No new model requests occur for idle watchers or purely deterministic operations.
- [ ] LLM-facing results and context are demonstrably smaller for relevant fixtures.
- [ ] Budget controls and cache isolation pass tests on controlled paths.
- [ ] Actual usage is measured where available; coverage gaps explicitly reported.
- [ ] Before/after benchmark is reproducible and does not hide quality regression or token overhead.
- [ ] Required docs and test reports are delivered; unsupported Runtime capabilities are marked BLOCKED rather than claimed complete.
- [ ] No secret leakage, fake benchmark, silent failure or fabricated DSH integration.

**Instruction:** Implement directly in the existing repository, in priority order. Inspect first, then make incremental changes and run tests after each phase. If an external service, SDK feature, GPU or credential is unavailable, complete independent work, test using clearly labeled fixtures, and report the blocker. Do not claim live end-to-end success without evidence. Do not change the task scope to a new framework or replace the existing Plugin architecture without explicit approval.
