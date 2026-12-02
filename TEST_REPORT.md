# Test report — 2026-12-02

Environment: Windows, Node.js 22.19.0, npm 10.9.3 (local `.venv` targets Python 3.12.9 at `D:\Python\python.exe` outside sandbox).

| Area | Command/evidence | Result |
|---|---|---|
| TypeScript type safety | `npm.cmd run typecheck` | PASS |
| Token optimization & onboarding unit tests | `node --test dist/tests/unit/bootstrap.test.js dist/tests/unit/token-optimization.test.js dist/tests/unit/dsh-adapter.test.js` | PASS — zero-CLI DSH onboarding (`Install → Configure → Enable → Use`), locked root guard, `.venv` auto-detection, TO-01..TO-11 & DSH compaction pass |
| Python registry & vision smoke | `npm.cmd run test:integration` | SKIP/BLOCKED in current sandbox (`py` launcher unavailable; `.venv` external interpreter outside sandbox); previously `hello_world` PASS with Python 3.12.9 |
| Deterministic token benchmark | `npm.cmd run build && node scripts/benchmark-tokens.mjs` | PASS (SIMULATED fixture benchmark; 0% live Gemini coverage; outputs written to `docs/token-optimization/benchmark.json`) |
| Workspace `.env` | dotenv parser, root vs per-workspace `.env` isolation, DSH adapter và subprocess environment tests | PASS — đọc `<workspaceRoot>/.env` và override theo `<workspaceRoot>/<workspaceId>/.env`, không mutate `process.env` |
| Workspace scaffolding | `initWorkspace` và `cli init-workspace` | PASS — tạo đủ thư mục runtime, `config.yaml`, `AGENTS.md`, `.env` cho nhiều domain, không ghi đè file đã tồn tại |
| DSH runtime load | DSH Desktop 0.2.2-rc.5 | BLOCKED — DSH runtime chưa cài cục bộ; per-turn tool filter, native session compaction & host LLM usage hooks unverified |
| Cloud Drive/Gemini/Roboflow | test credentials and cloud project | NOT_RUN — no credentials/project IDs supplied |
| Tiny real YOLO training/evaluation | Python, fixture dataset, local weights | NOT_RUN — Python/GPU/dataset/weights unavailable |

The unit suite covers one-time approval binding/replay/expiry/denial, workspace traversal and junction escape, protected paths, invalid/unknown/unauthorized tools, strict JSONL subprocess output, subprocess failure, root and per-workspace dotenv parsing/precedence/isolation, `initWorkspace` / CLI `init-workspace`, state transitions/recovery, watcher dedup/lifecycle, two-workspace isolation, missing config, and DSH `ctx.tools.register` adapter lifecycle. Simulated subprocess data is explicitly marked as a test fixture and is not reported as a real Python/tool result.
