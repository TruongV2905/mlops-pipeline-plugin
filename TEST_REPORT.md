# Test report — 2026-12-02

Environment: Windows, Node.js 22.19.0, npm 10.9.3, Python 3.12.9 từ `.venv`.

| Area | Command/evidence | Result |
|---|---|---|
| TypeScript type safety | `npm.cmd run typecheck` | PASS |
| Core unit tests | `npm.cmd run test:unit` | PASS — 22 unit tests pass (1 symlink test skipped by OS policy) |
| Python registry smoke | `npm.cmd run test:integration` | SKIP/BLOCKED in current sandbox (`py` launcher unavailable); previously PASS with Python 3.12.9 from `.venv` |
| Workspace `.env` | dotenv parser, root vs per-workspace `.env` isolation, DSH adapter và subprocess environment tests | PASS — đọc `<workspaceRoot>/.env` và override theo `<workspaceRoot>/<workspaceId>/.env`, không mutate `process.env` |
| Workspace scaffolding | `initWorkspace` và `cli init-workspace` | PASS — tạo đủ thư mục runtime, `config.yaml`, `AGENTS.md`, `.env` cho nhiều domain, không ghi đè file đã tồn tại |
| DSH runtime load | DSH Desktop 0.2.2-rc.5 | BLOCKED — cần push/cài lại bundle rồi chạy catalog/tool smoke trên runtime |
| Cloud Drive/Gemini/Roboflow | test credentials and cloud project | NOT_RUN — no credentials/project IDs supplied |
| Tiny real YOLO training/evaluation | Python, fixture dataset, local weights | NOT_RUN — Python/GPU/dataset/weights unavailable |

The unit suite covers one-time approval binding/replay/expiry/denial, workspace traversal and junction escape, protected paths, invalid/unknown/unauthorized tools, strict JSONL subprocess output, subprocess failure, root and per-workspace dotenv parsing/precedence/isolation, `initWorkspace` / CLI `init-workspace`, state transitions/recovery, watcher dedup/lifecycle, two-workspace isolation, missing config, and DSH `ctx.tools.register` adapter lifecycle. Simulated subprocess data is explicitly marked as a test fixture and is not reported as a real Python/tool result.
