# MLOps Pipeline Plugin — Harness Instructions

Repository này là **MLOps Pipeline Plugin** (TypeScript Core + Python Tools + DeepSeek Harness adapter) cho bài toán computer vision / YOLO cô lập theo từng workspace.

## Đọc nhanh theo ngữ cảnh (tránh quên luồng)

- **Luồng tổng thể & bản đồ docs:** đọc [docs/harness-flow.md](docs/harness-flow.md) trước tiên.
- **Chi tiết vận hành, CLI, `.env`, DSH:** đọc [docs/documentation.md](docs/documentation.md).
- **Kiến trúc, state machine, guardrails:** đọc [docs/architecture.md](docs/architecture.md).
- **Tối ưu token (`TO-01`..`TO-11`):** đọc [docs/token-optimization/implementation.md](docs/token-optimization/implementation.md) và [docs/token-optimization/checklist.md](docs/token-optimization/checklist.md).
- **Hợp đồng theo từng role:** [agents/data-agent/AGENT.md](agents/data-agent/AGENT.md), [agents/trainer-agent/AGENT.md](agents/trainer-agent/AGENT.md), [agents/evaluator-agent/AGENT.md](agents/evaluator-agent/AGENT.md).

## Quy tắc bắt buộc khi làm việc trên repo này

1. **Build & Python:**
   - Sửa `src/*.ts` hoặc `guardrails/*.ts` → bắt buộc chạy `npm.cmd run typecheck` và `npm.cmd run build` (không sửa tay `dist/`).
   - Sửa `tools/*.py` hoặc `scripts/health_check.py` → có hiệu lực trực tiếp ở lần gọi Python tool kế tiếp.
2. **An toàn đường dẫn & dữ liệu:**
   - Không nới lỏng `guardWorkspacePath()` (`guardrails/workspace_guard.ts`) hoặc `guard_path()` (`tools/common.py`).
   - Không bao giờ mutate `golden_test_set/` hoặc `models/production/best.pt`.
   - Không lưu secrets/API keys trong source, `config.yaml`, hoặc `AGENTS.md`; chỉ dùng `.env` hoặc biến môi trường host.
3. **Chuyển role trong DSH:**
   - Hỗ trợ `runtimeAgentRole: "all"` hoặc chuyển live bằng `switch_agent_role` / `/mlops-role` mà không cần restart DSH (trừ khi bật `lockAgentRole: true`).
4. **Kiểm thử sau khi sửa:**
   - Chạy `npm.cmd run typecheck`, `npm.cmd run test:unit` (và `npm.cmd run test:integration` khi có Python môi trường thật). Không báo pass nếu có test bị fail hoặc skipped do thiếu dependency.
