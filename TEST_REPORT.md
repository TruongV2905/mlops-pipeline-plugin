# Test report — 2026-12-03

Environment: Windows, Node.js 22.19.0, npm 10.9.3. Python 3.12.9 is available at `D:\Python\python.exe`; that interpreter has PyYAML but not Pillow/Ultralytics.

| Area | Command/evidence | Result |
|---|---|---|
| TypeScript type safety | `npm.cmd run typecheck` | PASS |
| Unit suite | `npm.cmd run test:unit` | PASS — 44/44, including incremental live role registration, workspace runtime dirs, recoverable training errors, artifact object pagination and onboarding directory filtering |
| Python regression source | `D:\Python\python.exe tests\python\test_mlops_bugs.py -v` | PARTIAL — 13 PASS, 1 SKIP because Pillow is absent; generate-version dict response, stop-training NOOP, cache-stable golden checksum and report checksum gate pass |
| Python registry/integration | `$env:PYTHON_EXECUTABLE='D:\Python\python.exe'; npm.cmd run test:integration` | PARTIAL — 3 PASS, 1 SKIP (`vision_triage` needs Pillow). No failed integration test. |
| Build | `npm.cmd run build` | PASS |
| Deterministic token benchmark | `npm.cmd run build && node scripts/benchmark-tokens.mjs` | PASS (SIMULATED fixture benchmark; 0% live Gemini coverage; outputs written to `docs/token-optimization/benchmark.json`) |
| Workspace `.env` | dotenv parser, root vs per-workspace `.env` isolation, DSH adapter và subprocess environment tests | PASS — đọc `<workspaceRoot>/.env` và override theo `<workspaceRoot>/<workspaceId>/.env`, không mutate `process.env` |
| Workspace scaffolding | `initWorkspace` và `cli init-workspace` | PASS — tạo đủ thư mục runtime, `config.yaml`, `AGENTS.md`, `.env` cho nhiều domain, không ghi đè file đã tồn tại |
| DSH runtime load | DSH Desktop 0.2.2-rc.5 evidence in `PLUGIN-E2E-FIXES.md` | PARTIAL — real E2E was previously completed, but this patch's incremental re-registration change has only been unit-tested and must be reloaded in DSH to confirm host routing |
| Cloud Drive/Gemini/Roboflow | test credentials and cloud project | NOT_RUN — no credentials/project IDs supplied |
| Tiny real YOLO training/evaluation | Existing external `ganoderma` evidence | NOT_RERUN for this patch — previous real run reached `COMPLETED`; current repo sandbox does not contain its dataset/weights/credentials |

The unit suite covers one-time approval binding/replay/expiry/denial, workspace traversal and junction escape, protected paths, invalid/unknown/unauthorized tools, strict JSONL subprocess output, subprocess failure, root and per-workspace dotenv parsing/precedence/isolation, `initWorkspace` / CLI `init-workspace`, state transitions/recovery, watcher dedup/lifecycle, two-workspace isolation, missing config, and DSH `ctx.tools.register` adapter lifecycle. Simulated subprocess data is explicitly marked as a test fixture and is not reported as a real Python/tool result. Cloud calls and real YOLO were not rerun, so this report does not claim a new live E2E pass.
