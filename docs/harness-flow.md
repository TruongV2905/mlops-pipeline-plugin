# MLOps Pipeline Plugin — Harness Flow & Docs Map

Tài liệu tóm tắt ngắn gọn để bất kỳ harness / AI agent nào đọc nhanh là hiểu ngay **luồng chạy chuẩn**, **cách đổi role không cần restart DSH**, **các cổng kiểm tra (gates/approvals)**, và **nơi đọc sâu trong `docs/`** nếu quên chi tiết.

---

## 1. Bản đồ tài liệu (`If you forget, read...`)

| Cần nhớ / kiểm tra gì? | Đọc file nào |
|---|---|
| Kiến trúc tổng thể, state machine, approval policy, guardrails | [docs/architecture.md](architecture.md) |
| Cài đặt, `.env` precedence, CLI (`init-workspace`, `create-run`, `approve`, `transition`), tra cứu 22 tools, tích hợp DSH | [docs/documentation.md](documentation.md) |
| Yêu cầu Node/Python, cấu trúc thư mục workspace, quyền ACL | [docs/infrastructure.md](infrastructure.md) |
| Thiết kế tối ưu token (`TO-01`..`TO-11`), `token_management` trong `config.yaml`, `usage`/`grant-budget` | [docs/token-optimization/implementation.md](token-optimization/implementation.md) |
| Trạng thái nghiệm thu & giới hạn đã biết của từng hạng mục token optimization | [docs/token-optimization/checklist.md](token-optimization/checklist.md) |
| Quyền & luật riêng của từng agent | [agents/data-agent/AGENT.md](../agents/data-agent/AGENT.md), [agents/trainer-agent/AGENT.md](../agents/trainer-agent/AGENT.md), [agents/evaluator-agent/AGENT.md](../agents/evaluator-agent/AGENT.md) |
| Skill chuyên môn theo bước | `skills/mlops-pipeline-flow/SKILL.md`, `skills/vision-triage/SKILL.md`, `skills/dataset-audit/SKILL.md`, `skills/yolo-self-healing/SKILL.md`, `skills/model-diagnosis/SKILL.md` |

---

## 2. Luồng chạy chuẩn từ đầu đến cuối

```mermaid
flowchart LR
    A["1. Onboarding<br/>mlops_onboarding_status → configure_workspace_root → init_workspace → bootstrap_python_env → create_run"] --> B["2. Data Agent<br/>scan_images → process_images → vision_triage → roboflow_upload (user tạo version trên Roboflow)"]
    B --> C["3. Trainer Agent<br/>switch_agent_role(trainer-agent/all) → probe_hardware → export_yolo(latest) → audit_dataset → approve(start-training) → start_training"]
    C -->|"CUDA_OOM & attempts < 2"| C2["Self-Heal<br/>read_stderr → propose_heal_config → approve(retry-training) → start_training"]
    C2 --> C
    C -->|"best.pt valid"| D["4. Evaluator Agent<br/>switch_agent_role(evaluator-agent/all) → eval_golden_set(baseline + candidate) → compare_models → generate_report"]
```

### Bước 1 — Onboarding (Bootstrap tools, chạy được ở mọi role)
1. `mlops_onboarding_status()` — kiểm tra `workspaceRoot`, Python readiness, workspaces đã có, và `activeRole`.
2. Nếu `status === "NEEDS_WORKSPACE_ROOT"`: gọi `configure_workspace_root({ workspaceRoot })`.
3. Nếu chưa có workspace: gọi `init_workspace({ workspaceId, domain, classes, mode, confirmPythonBootstrap: true, pythonProfile: "core" | "full" | "gpu" })`. Tool thực hiện đủ 7 bước: kiểm tra `workspaceRoot`, khởi tạo cấu trúc thư mục/`config.yaml`/`AGENTS.md`/`.env`, kiểm tra `.venv`, tự động gọi `bootstrap_python_env` nếu môi trường chưa đủ và `confirmPythonBootstrap: true`, kiểm tra dependencies theo từng nghiệp vụ (local, Google Drive, Gemini, Roboflow, audit, training), probe CPU/GPU/RAM trước khi training, và trả trạng thái sẵn sàng (`ready`, `status`, `rootCheck`, `pythonEnv`, `dependencies`, `hardware`, `nextSteps`) cho giao diện.
4. Nếu chưa truyền `confirmPythonBootstrap: true` hoặc cần nâng cấp sang GPU/full sau: gọi `bootstrap_python_env({ confirm: true, profile: "core" | "full" | "gpu" })`.
   - Mặc định `reuseExisting: true`: tự tái sử dụng `<workspaceRoot>/.venv`, `PYTHON_EXECUTABLE`, `<pluginRoot>/.venv`, hoặc `py` nếu đã đủ gói cho `profile` (tránh tải lại PyTorch/Ultralytics).
   - `full` tự phát hiện NVIDIA GPU: nếu có, bootstrap cài cặp CUDA `torch`/`torchvision` đã pin trước Ultralytics; `gpu` bắt buộc môi trường sau cài phải có CUDA khả dụng.
5. `create_run({ workspaceId, runId? })` — khởi tạo run ở stage `DISCOVERED`.

### Bước 2 — Data (`data-agent`, hoặc `all`)
- Local mode: `scan_images` → `process_images` (dùng batch `imagePaths[]` hoặc `sourceDir` khi nhiều ảnh) → `vision_triage` (`provider: "auto" | "local_rule" | "manual" | "gemini"`, hỗ trợ batch `sourceDir: "images/processed"`/`imagePaths[]`; ảnh `REJECTED` tự chuyển sang `images/rejected/`, `BORDERLINE` sang `images/borderline/`) → chuẩn bị YOLO dataset → `audit_dataset`.
- Cloud mode bổ sung: `drive_list` / `drive_download` (`fileIds[]` + `destinations[]` chạy song song) → `roboflow_upload` (`sourceDir: "images/processed"` hoặc `imagePaths[]`, chạy song song). Người dùng tự gán nhãn và tự tạo dataset version trên giao diện Roboflow; bước tiếp theo chuyển thẳng sang Training (`probe_hardware` → `export_yolo` tự lấy version mới nhất về `datasets/v<N>` → `audit_dataset`). Khi có nhiều ảnh, luôn gọi một lần dạng batch thay vì lặp từng ảnh mỗi lượt chat.
- **Gate bắt buộc:** `audit_dataset` phải trả `passed: true` và được lưu vào SQLite trước khi chuyển sang `WAITING_TRAIN_APPROVAL` và trước khi `start_training` được phép chạy.

### Bước 3 — Training (`trainer-agent`, hoặc `all`)
- Nếu đang ở `data-agent` và `lockAgentRole` không bật: gọi `switch_agent_role({ role: "trainer-agent" })` (hoặc `/mlops-role trainer-agent` trong DSH UI, hoặc dùng `runtimeAgentRole: "all"` ngay từ đầu) để không phải restart DSH.
- `probe_hardware()` → kiểm tra GPU/VRAM/CPU.
- Trong cloud mode: gọi `export_yolo({})` (mặc định `versionId: "latest"`, tự lưu vào `datasets/v<N>`) để tải dataset version mới nhất người dùng vừa tạo trên Roboflow → gọi `audit_dataset({ datasetPath })`.
- Người có quyền cấp approval một lần từ trusted CLI: `approve --action start-training --config-file ...` (hash khớp tuyệt đối với `input` gửi vào `start_training`).
- `start_training({ workspaceId, runId, approvalId, datasetPath, config, attempt })`.
- Nếu `CUDA_OOM` và `attempts < 2`: `read_stderr` → `propose_heal_config` → xin approval mới `--action retry-training` → gọi lại `start_training`.
- **Gate bắt buộc:** `start_training` phải hoàn tất với `candidatePath` (`best.pt`) hợp lệ trước khi chuyển sang `EVALUATING`.

### Bước 4 — Evaluation & So sánh model (`evaluator-agent`, hoặc `all`)
- Nếu đang ở role khác: gọi `switch_agent_role({ role: "evaluator-agent" })` (hoặc `/mlops-role evaluator-agent`).
- Chạy `eval_golden_set` **1 lần** với `modelRole: "both"` (`baselineModelPath` + `candidateModelPath`), hoặc tách 2 lần (`baseline` và `candidate`) trên cùng `goldenDataYaml` & `goldenChecksum`.
- Chạy `compare_models`: Core tự đọc bản `baseline` & `candidate` đã persist trong SQLite, tính `delta = candidate - baseline`, trả `KEEP_BASELINE` nếu `delta.map50 < 0` hoặc recall dưới ngưỡng `evaluation.minRecallByClass`, ngược lại `PROMOTE_CANDIDATE` (`productionChanged` luôn là `false`).
- Chạy `generate_report` để ghi `<runId>-evaluation.json` và `.md` vào `artifacts/`.

---

## 3. Các lệnh & cơ chế không bao giờ được bỏ qua

- **Không tự thay `models/production/best.pt`** và **không ghi vào `golden_test_set/`**.
- **Không giả approval trong code/prompt:** các action `dataset-version`, `start-training`, `retry-training`, `budget-increase` chỉ chấp nhận `approvalId` từ trusted CLI (`src/cli.ts` → `ApprovalGate`).
- **Đổi code TypeScript (`src/*.ts`):** luôn chạy `npm.cmd run build` (tạo `dist/src/*.js`) rồi cập nhật/reload bản cài trong DSH; **đổi Python (`tools/*.py`, `scripts/health_check.py`)** có hiệu lực ngay ở lần gọi kế tiếp.
- **Đọc payload lớn bị nén:** dùng `read_tool_artifact({ workspaceId, runId, artifactRef, offset, limit })` thay vì đòi in toàn bộ danh sách ảnh/kết quả.

## 4. Windows + DSH sandbox

- Core tự tạo `<workspace>/.runtime/{tmp,matplotlib,ultralytics}` và inject các biến temp/config cho mọi Python child; không cấu hình tay các path này trong `.env`.
- Ultralytics label scan dùng pool serial trong sandbox để tránh lỗi named-pipe. Dataset cache train vẫn có thể nằm trong dataset; evaluation tắt cache writer để không mutate Golden Test Set.
- `probe_hardware` phân biệt GPU vật lý với CUDA khả dụng trong PyTorch. `TORCH_CPU_ONLY` nghĩa là cần gọi `bootstrap_python_env(profile="gpu", force=true)` để cài lại cặp `torch`/`torchvision` CUDA tương thích trước khi train GPU. Profile `full` tự chọn CUDA khi phát hiện NVIDIA GPU, còn `gpu` kiểm tra bắt buộc CUDA thực sự khả dụng.
- Luôn chạy `probe_hardware` trước approval training và chỉ dùng GPU khi `cudaAvailable: true`.
- Lỗi validate/config trước khi train hoặc lỗi môi trường có thể phục hồi sẽ đưa run về `WAITING_TRAIN_APPROVAL`, không làm run `FAILED`; mọi lần thử lại vẫn cần approval mới.
