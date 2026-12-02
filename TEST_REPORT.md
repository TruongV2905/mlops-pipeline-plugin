# Test report — 2026-12-02

Environment: Windows, Node.js 22.19.0, npm 10.9.3. Python launcher is not installed in the execution environment.

| Area | Command/evidence | Result |
|---|---|---|
| TypeScript type safety | `npm.cmd run typecheck` | PASS |
| Core unit tests | `npm.cmd run test:unit` | PASS — 16 tests |
| Python registry smoke | `npm.cmd run test:integration` | BLOCKED — `py` reports no installed Python |
| DSH runtime load | local `dsh` command / compatible runtime | BLOCKED — DSH is not installed; current upstream master requires a newer Node release than 22.19.0 |
| Cloud Drive/Gemini/Roboflow | test credentials and cloud project | NOT_RUN — no credentials/project IDs supplied |
| Tiny real YOLO training/evaluation | Python, fixture dataset, local weights | NOT_RUN — Python/GPU/dataset/weights unavailable |

The unit suite covers one-time approval binding/replay/expiry/denial, workspace traversal and junction escape, protected paths, invalid/unknown/unauthorized tools, strict JSONL subprocess output, subprocess failure, state transitions/recovery, watcher dedup/lifecycle, two-workspace isolation, missing config, and DSH `ctx.tools.register` adapter lifecycle. Simulated subprocess data is explicitly marked as a test fixture and is not reported as a real Python/tool result.
