# MLOps Pipeline Plugin

Plugin MLOps dùng chung cho nhiều workspace, gồm core TypeScript, tool thực thi Python, 3 agent contract, 4 skill, guard/approval, SQLite state store, watcher và state-machine orchestrator. Phase này không có frontend, REST/SSE server hoặc logic tự thay production model.

## Trạng thái triển khai

- Core độc lập: hoàn chỉnh và đã kiểm thử trên Windows/Node.js 22.19.0.
- Python tools: đã triển khai logic thật; smoke Core-to-Python đã pass với Python 3.12.9. `PLUGIN-E2E-FIXES.md` ghi nhận một run YOLO thật đã đi tới `COMPLETED`; mỗi checkout/môi trường vẫn phải chạy lại E2E trước khi phát hành vì GPU, dataset và credentials không nằm trong repo.
- DeepSeek Harness: adapter dùng contract chính thức `apply(ctx)`, `inject = ['tools']`, `ctx.tools.register()` và Cordis Config schema. Bundle mới vẫn cần được cài lại và kiểm tra trên DSH Desktop thực tế, vì vậy trạng thái là `CORE_READY_DSH_RUNTIME_UNVERIFIED`, không phải integration done.
- Drive/Gemini/Roboflow: gọi SDK thật và chỉ chạy khi có credentials/config. Annotation completeness của Roboflow cần evidence JSON có checksum nếu SDK không cung cấp bằng chứng đủ mạnh.

Không có API key, workspace tuyệt đối, GPU hay project ID nào được hardcode.

## Kiến trúc

Luồng bắt buộc là `Guard -> Approval (nếu cần) -> Execute`. `src/registry.ts` validate schema và quyền agent, workspace guard canonicalize đường dẫn/junction, approval bind với workspace/run/action/config hash và chỉ dùng một lần, sau đó `src/python-runner.ts` mới spawn process bằng argv riêng, `shell: false`, request qua stdin và JSON Lines qua stdout. Python kiểm tra lại path trước I/O.

SQLite ở `src/state-store.ts` là single writer phía Node, bật WAL và chứa `workspaces`, `manifests`, `runs`, `approvals`, `events`, `evaluations`. Python không ghi DB. Event có schema version `1.0`, identity, timestamp và terminal `TOOL_RESULT`/`TOOL_ERROR`; secrets được redact.

Các agent contract nằm trong `agents/*/AGENT.md`; skill contract nằm trong `skills/*/SKILL.md`. State machine/handoff là deterministic control plane, không giả một chuỗi hardcode là multi-agent LLM. Việc chứng minh subagent LLM thật phải thực hiện trên DSH runtime tương thích.

## Yêu cầu môi trường

- Windows PowerShell.
- Node.js `>=22.5` cho core. DSH upstream có thể yêu cầu Node mới hơn; kiểm tra release đang dùng.
- Python `>=3.11`, gọi bằng `py` hoặc `.venv\Scripts\python.exe`.
- Model weights local, dataset/golden set thật cho training/evaluation.
- Credentials chỉ qua environment/credential store.

## Cài đặt

```powershell
npm.cmd install
npm.cmd run build

py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
$env:PYTHON_EXECUTABLE = (Resolve-Path .\.venv\Scripts\python.exe).Path
```

Không cần activate virtualenv. Có thể chạy toàn bộ bằng:

```powershell
.\scripts\setup.ps1
```

`requirements.txt` chốt các bản phát hành PyPI ngày 2026-12-02; cần chạy test tương thích trên máy đích trước khi cập nhật lock. Ultralytics có điều khoản AGPL; kiểm tra license cho deployment của bạn.

## Cấu hình

Đặt `.env` dùng chung trong `workspaceRoot` hoặc đặt `.env` riêng ngay trong thư mục của từng workspace (`<workspaceRoot>/<workspaceId>/.env`) để cấu hình/override biến cho đúng workspace đó. Core tự đọc file `.env` mà không thay đổi `process.env`. Với mỗi workspace, giá trị khác rỗng trong `<workspaceRoot>/<workspaceId>/.env` sẽ ghi đè biến ở `<workspaceRoot>/.env` và `process.env` khi chạy tool của workspace đó (riêng `PYTHON_EXECUTABLE` truyền trực tiếp qua plugin config vẫn có độ ưu tiên cao nhất). Tối thiểu:

```dotenv
PYTHON_EXECUTABLE=py
MLOPS_STATE_PATH=.mlops/state.sqlite
GEMINI_API_KEY=
GEMINI_MODEL=
ROBOFLOW_API_KEY=
GOOGLE_APPLICATION_CREDENTIALS=
POLL_INTERVAL_SECONDS=30
MLOPS_RUNTIME_AGENT_ROLE=data-agent
```

`workspaceRoot` không lấy từ chính file `.env`; giá trị này phải được host/DSH UI truyền vào để plugin biết file cần đọc ở đâu. Mỗi thư mục con của `workspaceRoot` phải có `AGENTS.md`, `config.yaml` (và tùy chọn `.env` riêng) cùng cấu trúc:

```text
images/{incoming,processed,borderline,rejected}
datasets/vN/
models/{production,vN}/
golden_test_set/{images,labels}
runs/
artifacts/
```

Có thể khởi tạo nhanh một workspace mới cho bất kỳ domain/loại đối tượng nào bằng lệnh CLI `init-workspace`:

```powershell
npm.cmd run cli -- init-workspace `
  --workspace-root C:\mlops-workspaces `
  --workspace oyster-v1 `
  --domain oyster-mushroom `
  --classes pinhead,young,mature `
  --min-recall mature:0.85
```

Hai template mẫu không chứa dữ liệu thật nằm ở `examples/workspaces/` (`ganoderma-v1` là workspace demo nấm linh chi; `defect-demo` là template placeholder). Khi dùng template thủ công, copy cả thư mục vào root đã chọn, tạo các thư mục runtime ở trên và sửa config.

Cloud config đặt Drive folder ID và Roboflow workspace/project ID trong `config.yaml`; secret không được đặt tại đó. Local mode dùng folder/dataset đã gán nhãn. Offline triage chỉ được ghi `source=local_rule` hoặc `manual`, không giả là Gemini.

Mỗi Python tool tự nhận `TEMP`/`TMP`/`TMPDIR`, `MPLCONFIGDIR` và `YOLO_CONFIG_DIR` trỏ vào `<workspace>/.runtime/`; không cần thêm các biến này vào `.env`. Label scan của Ultralytics chạy serial trong host sandbox để tránh lỗi Windows named-pipe. Evaluation không ghi `*.cache` vào Golden Test Set và checksum Golden bỏ qua cache sinh bởi SDK cũ.

## Build và kiểm thử

```powershell
npm.cmd run typecheck
npm.cmd run test:unit
npm.cmd run test:integration
.\scripts\smoke_test.ps1
& $env:PYTHON_EXECUTABLE scripts\health_check.py
```

Smoke trực tiếp được hỗ trợ:

```powershell
py tools\hello_world.py
```

Khi chạy qua plugin, tool luôn nhận request JSON qua stdin. Báo cáo môi trường hiện tại ở `TEST_REPORT.md`. Integration test tự `SKIP` với nhãn `BLOCKED` nếu không tìm thấy Python; nó không dùng fixture để tuyên bố Python pass.

## Trusted CLI và approval

Khởi tạo workspace (tùy chọn) và tạo run trước khi gọi tool:

```powershell
npm.cmd run cli -- init-workspace --workspace-root C:\mlops-workspaces --workspace ganoderma-v1 --domain ganoderma-growth-stage --classes primordium,fruiting,maturing,harvest_ready --min-recall harvest_ready:0.85
npm.cmd run cli -- create-run --workspace-root C:\mlops-workspaces --workspace ganoderma-v1 --run r_01
```

Trusted host/CLI chuyển state với transition hợp lệ; ví dụ sau preprocess: `npm.cmd run cli -- transition --workspace-root C:\mlops-workspaces --workspace ganoderma-v1 --run r_01 --stage TRIAGING --summary "Preprocess completed"`. Các handoff quan trọng còn kiểm tra evidence đã persist: audit pass trước training approval, checkpoint hoàn tất trước evaluation, report trước `COMPLETED`.

Approval phải được người có quyền tạo từ trusted CLI. File JSON phải đúng bằng object `input` sẽ gửi vào tool; thay một field sẽ đổi hash và approval bị từ chối.

```powershell
npm.cmd run cli -- approve `
  --workspace-root C:\mlops-workspaces `
  --workspace ganoderma-v1 `
  --run r_01 `
  --action start-training `
  --config-file .\approved-training-input.json `
  --approver operator@example.com `
  --ttl-seconds 900
```

Action approval là `dataset-version`, `start-training`, `retry-training`, hoặc `budget-increase`. Approval hết hạn, sai binding, denied hoặc replay đều bị chặn trước subprocess. LLM không có API tự cấp approval.

Để xem token usage và áp dụng tăng budget (sau khi đã `approve --action budget-increase`):

```powershell
npm.cmd run cli -- usage --workspace-root C:\mlops-workspaces --workspace ganoderma-v1 --run r_01
npm.cmd run cli -- grant-budget --workspace-root C:\mlops-workspaces --workspace ganoderma-v1 --run r_01 --approval <approval-id> --extra-tokens 10000
```

## Tool contract public

Host gọi registry bằng:

```ts
await core.registry.execute({
  tool: 'audit_dataset',
  agent: 'data-agent',
  workspaceId: 'ganoderma-v1',
  runId: 'r_01',
  traceId: 't_01',
  input: { datasetPath: 'datasets/v3', goldenPath: 'golden_test_set' },
})
```

Catalog/schema runtime xuất bởi `core.registry.list()` và định nghĩa ở `src/tool-catalog.ts`. Tool public:

- Data: `scan_images`, `drive_list`, `drive_download`, `drive_upload`, `process_images`, `vision_triage`, `roboflow_upload`, `verify_batch`, `generate_version`, `export_yolo`, `audit_dataset`.
- Trainer: `probe_hardware`, `start_training`, `stop_training`, `read_stderr`, `propose_heal_config`.
- Evaluator: `eval_golden_set`, `compare_models`, `query_run_stats`, `generate_report`.
- Onboarding & Quản lý workspace (zero-CLI): `mlops_onboarding_status`, `configure_workspace_root`, `list_workspaces`, `init_workspace`, `create_run`, `bootstrap_python_env`.
- Chung / Smoke / Artifact: `hello_world`, `read_tool_artifact`.

`query_run_stats` chỉ nhận filter/limit, không nhận SQL. Training ghi candidate vào run directory. Evaluation chỉ trả recommendation; không code path nào promote hoặc overwrite production.

## Local pipeline

1. Tạo run và chuyển state bằng `Orchestrator`.
2. Data Agent scan/process/triage, nhận annotation evidence, audit local dataset.
3. Cấp approval `start-training` cho exact input gồm `datasetPath`, config và `attempt: 0`. `config.modelPath` phải là weights local trong workspace.
4. Trainer chạy; CUDA OOM có thể gọi `propose_heal_config`, sau đó cấp approval `retry-training` mới cho input đã đổi. Tối đa hai retry.
5. Evaluator chạy baseline và candidate trên cùng golden checksum, compare và generate report. Production không đổi.

`stop_training` chỉ chuyển run sang `CANCELLED` khi xác nhận đã dừng một process đang chạy. Nếu training đã kết thúc, tool trả `NOOP` và giữ nguyên stage. Lỗi môi trường có thể phục hồi (`TEMP_DIR_MISSING`, dependency/CUDA-NMS mismatch, sandbox label scan, spawn/timeout) đưa run về `WAITING_TRAIN_APPROVAL` và yêu cầu approval mới thay vì biến run thành terminal `FAILED`.

Nếu host restart trong lúc state là `TRAINING/ACTIVE`, `recoverWorkspace()` đổi status thành `RECOVERY_REQUIRED`; không tự chạy lại.

## Cloud pipeline

Cloud mode cần credentials test và project ID thật. Drive có pagination, retry hữu hạn, checksum và download/upload batch song song (mặc định 8, tối đa 16 worker; tối đa 256 file mỗi call). Gemini dùng structured JSON; lỗi API trả error, không auto-keep. Roboflow upload dùng SHA làm `image_id` để hỗ trợ đối soát. Nếu annotation status không thể xác minh qua API đã kiểm chứng, `verify_batch` yêu cầu evidence JSON local thay vì suy đoán. Dataset version cần approval và evidence; export không overwrite thư mục version cũ.

## Watchers

`LocalWatcher` và `DriveWatcher` có `start/stop`, chống re-entry, workspace isolation và manifest unique key. Local watcher đợi file ổn định rồi dedup SHA-256; Drive dedup `fileId + checksum`. Khi `automation.enabled=false`, watcher không nhận batch mới và không hủy run đang chạy. Watcher chỉ sống khi plugin host còn chạy.

## Tối ưu Token & Ngân sách (Token Management)

Core tích hợp sẵn `tokenManagement` (`src/token-management/`) theo kiến trúc hiện có: định tuyến deterministic (`TO-01`), nạp context/skill có chọn lọc (`TO-02`), lọc tool theo stage (`TO-03`), nén output cho LLM kèm `read_tool_artifact` phân trang (`TO-04`), handoff có cấu trúc (`TO-05`), local quality gate + resize ảnh inference cho Gemini (`TO-06`), nén session (`TO-07`), ghi nhận usage & dự trữ budget nguyên tử trên SQLite (`TO-08`/`TO-09`), cache Vision theo version (`TO-10`) và model routing kiểm tra capability (`TO-11`).

Cấu hình tùy chọn qua block `token_management` trong `config.yaml` của từng workspace (mặc định `mode: observe`, `vision.local_quality_gate: shadow`). Chạy benchmark mô phỏng tái lập:

```powershell
npm.cmd run build
node scripts/benchmark-tokens.mjs
```

Xem chi tiết tại `docs/token-optimization/audit.md`, `implementation.md`, `benchmark.md` và `checklist.md`.

## Tích hợp DeepSeek Harness (Install → Configure → Enable → Use)

Repository là một DSH Bundle: `package.json` khai báo `dsh.bundle` và `cordis.patch.yml` mount plugin bằng package name. Plugin hỗ trợ bật ngay cả khi chưa cấu hình `workspaceRoot` (không còn lỗi `$.workspaceRoot missing required value` khi bấm Enable trên DSH UI):

1. **Install & Enable:** Cài qua DSH Plugins UI hoặc CLI `dsh plugin --profile web add github:TruongV2905/mlops-pipeline-plugin#<commit-sha>`, sau đó bật component trên DSH UI.
2. **Configure (không cần Developer CLI):**
   - Cách A (UI/Chat): gọi `mlops_onboarding_status` → `configure_workspace_root` (ví dụ `D:\AI_Thuc_Chien`) → `init_workspace` (tạo khung dự án, `config.yaml`, `AGENTS.md`, `.env`) → tùy chọn `bootstrap_python_env({ confirm: true })` nếu chưa có `.venv` Python.
   - Cách B (Admin lock): đặt sẵn `workspaceRoot` trong DSH `cordis.yml` hoặc biến môi trường `MLOPS_WORKSPACE_ROOT` (khi đã lock, `configure_workspace_root` không thể ghi đè).
3. **Use:** Gọi `create_run` để tạo run rồi chạy các tool theo role (`hello_world`, `scan_images`, `vision_triage`, v.v.). Python executable tự động dò theo thứ tự: direct config → `process.env.PYTHON_EXECUTABLE` → `<workspaceRoot>/.env` → `<workspaceRoot>/.venv` → `<pluginRoot>/.venv` → `py`/`python`.

Trên máy đã cài DSH, nên pin đúng commit thay vì cài trực tiếp nhánh đang thay đổi:

```powershell
dsh plugin --profile web add github:TruongV2905/mlops-pipeline-plugin#<commit-sha>
dsh --profile web --dump-config
dsh --profile web
```

Git install nhận source nên chạy script `prepare` để build TypeScript. Với pnpm 10 trở lên, lần cài đầu có thể bị chặn và in hướng dẫn `allowBuilds`; chỉ cho phép build sau khi đã kiểm tra source, rồi chạy lại lệnh add. Sau khi add/update/remove bundle, restart profile.

Nếu cấu hình bằng `cordis.yml` / `.env`, đặt `workspaceRoot` và optional `.env` tại `<workspaceRoot>/.env` (không cần đặt `WORKSPACE_ROOT` trong file `.env`):

```dotenv
MLOPS_STATE_PATH=.mlops/state.sqlite
PYTHON_EXECUTABLE=D:/path/to/mlops-pipeline-plugin/.venv/Scripts/python.exe
MLOPS_RUNTIME_AGENT_ROLE=data-agent
```

Thứ tự ưu tiên khi khởi động Core là cấu hình nhập trực tiếp trong UI/config, environment của tiến trình DSH, `<workspaceRoot>/.env`, rồi giá trị mặc định. Khi chạy tool cho một workspace cụ thể, các giá trị khác rỗng trong `<workspaceRoot>/<workspaceId>/.env` sẽ override biến từ root/process cho đúng workspace đó. Path tương đối trong `.env` được resolve từ thư mục chứa file `.env` tương ứng. Mỗi bundle instance hiện mount một trusted runtime role; mặc định là `data-agent`, các giá trị hợp lệ khác là `trainer-agent` và `evaluator-agent`. Model không thể tự chọn role qua tool arguments.

### Nạp source cục bộ bằng patch

Đã đối chiếu tài liệu chính thức: plugin là Cordis module export `apply`, dependency service khai báo qua `inject`, tool đăng ký bằng `ctx.tools.register`, config validate bằng Schemastery. Build rồi sửa placeholder trong `examples/dsh/cordis.yml.example`:

```powershell
npm.cmd run build
# Trong checkout DSH tương thích:
pnpm dsh web --patch C:\path\to\cordis.yml
```

Với package đã publish/cài vào profile, dùng lifecycle `dsh plugin --profile web add <package>` của đúng release. Không tự tạo manifest khác vì API/profile thay đổi nhanh. Trước khi tuyên bố DONE phải chạy runtime thật: load plugin, thấy catalog, tạo run qua trusted host/CLI, gọi `hello_world`, kiểm tra guard/approval/handoff và unload disposer. Mỗi adapter mount bắt buộc khai báo `runtimeAgentRole` từ trusted deployment config và chỉ đăng ký tool của role đó; model không thể tự chọn/giả role qua arguments. Muốn mount đồng thời ba role cần DSH agent-scoped context/preset thật. DSH-native subagent session/preset/handoff chưa được chứng minh trên runtime cục bộ, nên vẫn là blocker tích hợp chứ không phải tính năng đã pass.

Tài liệu upstream: [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [first plugin](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/), [tool authoring](https://deepseek-harness.github.io/deepseek-harness/en/reference/cookbook/adding-a-tool).

## Giới hạn an toàn

Code guard là lớp kiểm soát ứng dụng, không thay thế OS sandbox/ACL. Chạy host bằng tài khoản quyền tối thiểu và đặt ACL read-only cho `golden_test_set` cùng `models/production/best.pt`. Không đưa ảnh, label hay token vào command; không log raw image/token; giới hạn kích thước, timeout và retry đã được áp dụng tại boundary.
