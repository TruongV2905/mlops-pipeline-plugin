# Token Optimization — Benchmark Report

- **Baseline commit SHA:** `c3e47f4c41511145e82a78671db1e8799ef2a112`
- **Candidate:** Working tree implementing `TO-01`..`TO-11` on `c3e47f4`
- **Provenance:** `SIMULATED_DETERMINISTIC_BENCHMARK` (`scripts/benchmark-tokens.mjs` -> `docs/token-optimization/benchmark.json`)
- **Live Provider Usage Coverage:** `0%` (`GEMINI_API_KEY` and live DSH Desktop runtime were unavailable in the test environment; live provider token counts and triage false-reject rate on human-labeled datasets remain `NOT_RUN`).

## 1. Methodology

1. **Static & Structural Measurements (Actual Repository Modules):**
   - `ContextManager.buildContext()` (`TO-02`) measured on real `agents/*/AGENT.md`, `skills/*/SKILL.md`, and scaffolded `ganoderma-v1/AGENTS.md`.
   - `selectToolsForStage()` (`TO-03`) measured on all 21 definitions in `src/tool-catalog.ts`.
   - `compactToolOutput()` (`TO-04`) measured on 20-, 100-, and 820-image `scan_images`, `audit_dataset`, and 200-line `read_stderr` payloads.
   - `SessionCompactor.compact()` (`TO-07`) measured on a 31-turn synthetic session fixture.
2. **Vision & End-to-End Batch Estimates (`SIMULATED`):**
   - Baseline assumes full-resolution images (`3024x4032`) sent to Gemini without dedup, local quality gating, or cache.
   - Candidate applies exact SHA-256 deduplication, local quality gate (`local_quality_gate: enabled`), `1024px` inference resize (`estimateImageTokens`), and warm-cache hit savings.
   - Output and reasoning tokens use fixed deterministic fixture constants (`35` tokens/image) and are **explicitly separated from live provider billing**.

## 2. Static Module Measurements

| Module | Baseline (est. tokens) | Candidate (est. tokens) | Delta | Notes |
|---|---|---|---|---|
| Context (`data-agent` `TRIAGING`) | 1,086 | 920 | -15.29% | `dataset-audit` skill omitted |
| Context (`trainer-agent` `TRAINING`) | 762 | 799 | +4.86% | Prepends authoritative 40-token policy summary |
| Context (`evaluator-agent` `EVALUATING`) | 710 | 747 | +5.21% | Prepends authoritative 40-token policy summary |
| Tool Schemas (`data-agent` `TRIAGING`) | 1,090 (12 tools) | 334 (4 tools) | -69.36% | Stage-filtered + concise descriptions |
| Tool Schemas (`trainer-agent` `TRAINING`) | 519 (6 tools) | 404 (5 tools) | -22.16% | Recovery/diagnostic tools retained |
| Tool Schemas (`evaluator-agent` `EVALUATING`) | 566 (5 tools) | 503 (5 tools) | -11.13% | Concise descriptions |
| Session Compaction (31 turns) | 2,456 | 510 | -79.23% | 24 older turns replaced by state summary |
| Tool Outputs (100 images + audit + stderr) | 7,640 | 644 | -91.57% | Full artifacts persisted in `tool_artifacts` |
| Tool Outputs (820 images + audit + stderr) | 39,257 | 645 | -98.36% | Constant-size LLM summary + `artifactRef` |

## 3. Scenario Comparison (SIMULATED)

| Metric | 20-image Cold (Base -> Cand) | 100-image Cold (Base -> Cand) | 100-image Warm (Base -> Cand) | 820-image Cold (Base -> Cand) |
|---|---|---|---|---|
| Input tokens (est.) | 134,388 -> 7,984 | 640,573 -> 19,501 | 640,573 -> 4,351 | 5,195,230 -> 125,552 |
| Output tokens (est.) | 1,060 -> 570 | 3,860 -> 1,235 | 3,860 -> 360 | 29,060 -> 7,360 |
| Total tokens (est.) | 135,448 -> 8,554 | 644,433 -> 20,736 | 644,433 -> 4,711 | 5,224,290 -> 132,912 |
| Simulated savings % | **93.68%** | **96.78%** | **99.27%** | **97.46%** |
| Actual usage coverage | 0% (SIMULATED) | 0% (SIMULATED) | 0% (SIMULATED) | 0% (SIMULATED) |
| LLM / Vision requests | 23 -> 7 | 103 -> 26 | 103 -> 1 | 823 -> 201 |
| Images sent to Vision | 20 -> 6 | 100 -> 25 | 100 -> 0 | 820 -> 200 |
| Cache hit rate | 0% -> 0% | 0% -> 0% | 0% -> 100% (unique) | 0% -> 0% |
| Execution duration | N/A (offline) | N/A (offline) | N/A (offline) | N/A (offline) |
| Task success / triage false-reject rate | NOT_RUN (no labeled dataset) | NOT_RUN | NOT_RUN | NOT_RUN |
| Guardrail / approval checks | Preserved (unit suite) | Preserved | Preserved | Preserved |
| Provider billed cost | N/A (unverified pricing) | N/A | N/A | N/A |

## 4. Limitations & Quality Warnings

1. **No live Gemini or DSH runtime measurements:** Real billed savings depend on actual Gemini image tokenization, model output length, and DSH host multi-turn prompts.
2. **Local quality gate calibration (`TO-06`):** `local_quality_gate` defaults to `shadow` so teams can measure false-reject rates against human-labeled images before enabling auto-accept/auto-reject (`enabled`).
3. **Single-skill roles (`trainer-agent`, `evaluator-agent`):** Adding the 40-token authoritative policy summary slightly increases static context size (~5%) when only one skill exists, which is offset by tool output compaction and deterministic routing.
