# Hướng dẫn sử dụng và vận hành MLOps Pipeline Plugin

Tài liệu này tập trung vào cách sử dụng plugin: cài đặt, cấu hình workspace, thao tác bằng CLI hoặc Core, chạy pipeline, tra cứu công cụ, kiểm thử và xử lý sự cố. Các quyết định thiết kế và yêu cầu máy chủ được tách sang hai tài liệu chuyên biệt.

Tài liệu liên quan:

- [Kiến trúc hệ thống](architecture.md)
- [Hạ tầng và triển khai](infrastructure.md)
- `README.md`: hướng dẫn nhanh tại repository root
- `TEST_REPORT.md`: kết quả kiểm thử gần nhất

## 1. Plugin làm gì

Plugin hỗ trợ pipeline computer vision/YOLO theo các giai đoạn:

1. Phát hiện ảnh mới từ local hoặc Google Drive.
2. Chuẩn hóa ảnh và tính checksum.
3. Triage chất lượng bằng Gemini, luật local hoặc review thủ công.
4. Xác minh annotation và tạo dataset version.
5. Audit dataset YOLO.
6. Probe phần cứng và huấn luyện model candidate.
7. Chẩn đoán CUDA OOM, đề xuất cấu hình retry có giới hạn.
8. Đánh giá baseline/candidate trên cùng golden set.
9. So sánh và tạo báo cáo khuyến nghị.

Plugin không tự thay `models/production/best.pt`. Kết quả cuối chỉ là candidate và recommendation để người có quyền quyết định bằng quy trình khác.

## 2. Bắt đầu nhanh

### 2.1. Cài đặt

Mở PowerShell tại plugin root:

```powershell
npm.cmd install
npm.cmd run build

py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
$env:PYTHON_EXECUTABLE = (Resolve-Path .\.venv\Scripts\python.exe).Path
```

Hoặc dùng script:

```powershell
.\scripts\setup.ps1
```

### 2.2. Chạy kiểm tra ban đầu

```powershell
npm.cmd run typecheck
npm.cmd run test:unit
npm.cmd run test:integration
.\scripts\smoke_test.ps1
& $env:PYTHON_EXECUTABLE scripts\health_check.py
```

Nếu máy chỉ có launcher `py` nhưng chưa cài interpreter, integration test Python sẽ báo `BLOCKED`/`SKIP`. Đây không phải kết quả pass.

### 2.3. Tạo workspace

Cách nhanh nhất cho bất kỳ domain hoặc loại đối tượng nào là dùng lệnh `init-workspace` để tạo đủ thư mục runtime, `config.yaml`, `AGENTS.md` và `.env` mẫu cho đúng workspace đó:

```powershell
npm.cmd run cli -- init-workspace `
  --workspace-root C:\mlops-workspaces `
  --workspace oyster-v1 `
  --domain oyster-mushroom `
  --classes pinhead,young,mature `
  --min-recall mature:0.85
```

Hoặc sao chép workspace demo `ganoderma-v1` (nấm linh chi) / `defect-demo` từ `examples/workspaces/` rồi tạo các thư mục runtime còn thiếu:

```powershell
Copy-Item -Recurse .\examples\workspaces\ganoderma-v1 C:\mlops-workspaces\ganoderma-v1
$workspace = 'C:\mlops-workspaces\ganoderma-v1'
$directories = @(
  'images\incoming',
  'images\processed',
  'images\borderline',
  'images\rejected',
  'datasets',
  'models\production',
  'golden_test_set\images',
  'golden_test_set\labels',
  'runs',
  'artifacts'
)
foreach ($directory in $directories) {
  New-Item -ItemType Directory -Force -Path (Join-Path $workspace $directory) | Out-Null
}
```

Sau đó kiểm tra lại `config.yaml`, `AGENTS.md` và `.env` của workspace theo domain thật.

## 3. Cấu hình workspace

Ví dụ tối thiểu:

```yaml
workspaceId: ganoderma-v1
domain: ganoderma-growth-stage
classes:
  - primordium
  - fruiting
  - maturing
  - harvest_ready
mode: local
automation:
  enabled: false
paths:
  images: images
  datasets: datasets
  models: models
  goldenTestSet: golden_test_set
  runs: runs
  artifacts: artifacts
training:
  allowCpu: false
  maxEpochs: 5
  maxBatch: 16
  maxImageSize: 640
  maxRetries: 2
evaluation:
  minMap50: 0.50
  minRecallByClass:
    harvest_ready: 0.85
pollingIntervalSeconds: 30
negativeImagesAllowed: false
minSamplesPerClass: 10
```

Quy tắc cấu hình:

- `workspaceId` không được chứa path separator và phải khớp ID host sử dụng.
- `classes` không được rỗng.
- Mọi class trong `minRecallByClass` phải có trong `classes`.
- Path là path tương đối bên trong workspace.
- `maxRetries` giới hạn self-healing retry; Orchestrator hiện chặn quá hai lần.
- Cloud mode cần thêm `drive.folderId`, `roboflow.workspaceId` và `roboflow.projectId`.
- Không đặt API key trong YAML.

`AGENTS.md` chứa context nghiệp vụ mà agent cần tuân thủ. Đây không phải nơi lưu credential hoặc dữ liệu ảnh.

## 4. Biến môi trường

Có thể đặt `.env` dùng chung tại root (`C:\mlops-workspaces\.env`) và/hoặc `.env` riêng ngay trong thư mục của từng workspace (`C:\mlops-workspaces\<workspaceId>\.env`):

```dotenv
# Để trống để tự dò <workspaceRoot>/.venv hoặc <pluginRoot>/.venv trước khi fallback sang py/python
# PYTHON_EXECUTABLE=
MLOPS_STATE_PATH=.mlops/state.sqlite
MLOPS_RUNTIME_AGENT_ROLE=data-agent
GEMINI_API_KEY=
GEMINI_MODEL=
ROBOFLOW_API_KEY=
GOOGLE_APPLICATION_CREDENTIALS=C:/secure/service-account.json
```

Chỉ thiết lập biến cloud thực sự cần dùng. Không lưu giá trị thật vào `.env.example`, source, tài liệu hoặc command history dùng chung.

Core tự đọc `<workspaceRoot>/.env` khi khởi tạo, và mỗi lần chạy tool cho một `workspaceId`, Registry tự đọc thêm `<workspaceRoot>/<workspaceId>/.env` (được bảo vệ chống symlink escape) mà không ghi vào `process.env`. Giá trị khác rỗng trong `<workspaceId>/.env` sẽ ghi đè biến ở `<workspaceRoot>/.env` và `process.env` cho đúng workspace đó (các dòng để trống như `GEMINI_API_KEY=` bị bỏ qua để không xóa cấu hình chung). Đường dẫn tương đối của `GOOGLE_APPLICATION_CREDENTIALS` hoặc `PYTHON_EXECUTABLE` trong `<workspaceId>/.env` được resolve theo thư mục workspace đó. Riêng `config` truyền trực tiếp vào plugin (`workspaceRoot`, `statePath`, `pythonExecutable`, `runtimeAgentRole`) vẫn có độ ưu tiên cao nhất. Không đặt `WORKSPACE_ROOT` trong file `.env`: truyền đường dẫn root bằng `--workspace-root`, TypeScript config hoặc trường `workspaceRoot` trong DSH UI.

## 5. Sử dụng Trusted CLI

CLI hỗ trợ sáu lệnh: `init-workspace`, `create-run`, `transition`, `approve`, `deny`, `status`.

### 5.0. Khởi tạo workspace

```powershell
npm.cmd run cli -- init-workspace `
  --workspace-root C:\mlops-workspaces `
  --workspace oyster-v1 `
  --domain oyster-mushroom `
  --classes pinhead,young,mature `
  --min-recall mature:0.85
```

Các tùy chọn hỗ trợ: `--domain`, `--classes` (phân cách dấu phẩy), `--mode` (`local` hoặc `cloud`), `--automation`, `--drive-folder-id`, `--roboflow-workspace`, `--roboflow-project`, `--allow-cpu`, `--max-epochs`, `--max-batch`, `--max-image-size`, `--max-retries`, `--min-map50`, `--min-recall` (dạng `class:score,...`), `--polling-interval`, `--negative-images`, `--min-samples`. Lệnh chỉ tạo thư mục/file còn thiếu và không ghi đè `config.yaml`, `AGENTS.md` hoặc `.env` đã tồn tại.

### 5.1. Tạo run

```powershell
npm.cmd run cli -- create-run `
  --workspace-root C:\mlops-workspaces `
  --workspace ganoderma-v1 `
  --run r_01
```

`--run` là tùy chọn. Nếu bỏ qua, Orchestrator tạo UUID.

### 5.2. Xem trạng thái

```powershell
npm.cmd run cli -- status `
  --workspace-root C:\mlops-workspaces `
  --workspace ganoderma-v1
```

Thêm `--state <path>` vào lệnh CLI nếu không dùng state path mặc định.

### 5.3. Chuyển stage

```powershell
npm.cmd run cli -- transition `
  --workspace-root C:\mlops-workspaces `
  --workspace ganoderma-v1 `
  --run r_01 `
  --stage PREPROCESSING `
  --summary 'Bắt đầu tiền xử lý batch mới'
```

CLI không bỏ qua transition map. Một số transition còn yêu cầu evidence đã persist, ví dụ audit pass trước khi chờ training approval.

### 5.4. Cấp approval

Tạo file JSON chứa chính xác object `input` sẽ gửi cho tool. Ví dụ `approved-training-input.json`:

```json
{
  "datasetPath": "datasets/v3",
  "config": {
    "modelPath": "models/weights/yolo11n.pt",
    "epochs": 5,
    "batch": 8,
    "imgsz": 640,
    "workers": 0
  },
  "attempt": 0
}
```

Cấp approval:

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

Các action hợp lệ trong approval flow:

- `dataset-version`.
- `start-training`.
- `retry-training`.

Nếu thay bất kỳ field nào trong input, hash thay đổi và approval cũ không còn khớp. Approval chỉ dùng một lần.

### 5.5. Từ chối approval

```powershell
npm.cmd run cli -- deny `
  --workspace-root C:\mlops-workspaces `
  --workspace ganoderma-v1 `
  --approval <approval-id>
```

## 6. Sử dụng Core bằng TypeScript

Ví dụ tạo Core và gọi một tool:

```ts
import { createPluginCore } from './dist/src/index.js'

const core = await createPluginCore({
  workspaceRoot: 'C:\\mlops-workspaces',
  pythonExecutable: 'C:\\project\\.venv\\Scripts\\python.exe',
  runtimeAgentRole: 'data-agent',
})

try {
  const run = core.orchestrator.createRun('ganoderma-v1')
  const result = await core.orchestrator.callTool(
    'ganoderma-v1',
    run.runId,
    'data-agent',
    'scan_images',
    {
      source: 'images/incoming',
      stableSeconds: 2,
    },
  )
  console.log(result.terminal)
} finally {
  core.close()
}
```

Host phải giữ `agent` là identity đáng tin cậy. Không copy giá trị role từ arguments do model tự gửi.

## 7. Quy trình local hoàn chỉnh

### Giai đoạn dữ liệu

1. Tạo run ở `DISCOVERED`.
2. Chuyển sang `PREPROCESSING`.
3. Gọi `scan_images` cho `images/incoming`.
4. Gọi `process_images` (dùng `imagePaths[]` hoặc `sourceDir` nếu nhiều ảnh) để tạo JPG hợp lệ trong `images/processed` (tự bỏ qua/tái sử dụng bản trùng SHA-256).
5. Chuyển sang `TRIAGING`.
6. Gọi `vision_triage` (`imagePath` hoặc batch `sourceDir`/`imagePaths[]`) với provider `auto`, `local_rule`, `manual` hoặc `gemini`.
7. Ảnh `REJECTED` từ `images/processed` tự động chuyển sang `images/rejected`, ảnh `BORDERLINE` tự chuyển sang `images/borderline`.
8. Khi annotation đã có evidence, chuyển tới dataset approval/export/audit tương ứng.
9. Gọi `audit_dataset`.
10. Chỉ chuyển đến `WAITING_TRAIN_APPROVAL` khi audit pass đã được lưu.

### Giai đoạn training

1. Gọi `probe_hardware` bằng `trainer-agent`.
2. Chuẩn bị input training không vượt giới hạn workspace.
3. Cấp approval `start-training` cho đúng input.
4. Gọi `start_training` với approval ID.
5. Theo dõi `STAGE_PROGRESS` và terminal event.
6. Nếu CUDA OOM, đọc diagnostic và gọi `propose_heal_config`.
7. Cấp approval mới `retry-training` cho input đã thay đổi.
8. Không retry lỗi dataset, credential hoặc lỗi chưa nhận diện.

### Giai đoạn evaluation

1. Chuyển sang `EVALUATING` sau khi candidate checkpoint đã được persist.
2. Gọi `eval_golden_set` cho baseline.
3. Gọi lại cho candidate với cùng golden checksum/config.
4. Gọi `compare_models`; Core dùng evaluation đã persist.
5. Gọi `generate_report` vào artifact directory.
6. Chuyển `COMPLETED` khi report evidence tồn tại.
7. Đọc recommendation; không tự copy candidate vào production.

## 8. Quy trình cloud

Cloud mode bổ sung:

1. `drive_list` hoặc `DriveWatcher` phát hiện file mới.
2. `drive_download` tải vào path đã guard; dùng `fileIds[]` + `destinations[]` để tải song song thay vì gọi từng ảnh.
3. `vision_triage` hỗ trợ batch song song qua `sourceDir`/`imagePaths[]` (`auto` dùng `local_quality_gate` + Gemini + `vision_cache`).
4. `roboflow_upload` hỗ trợ `sourceDir: "images/processed"` hoặc `imagePaths[]` upload song song (mặc định 8 luồng) và lưu mapping SHA/remote ID.
5. Người dùng tự gán nhãn và tạo dataset version mới trực tiếp trên Roboflow UI.
6. Chuyển sang giai đoạn Training: `probe_hardware` kiểm tra phần cứng → `export_yolo` (mặc định `versionId: "latest"`, tự lấy version mới nhất về `datasets/v<N>`) → `audit_dataset` → duyệt `start-training` → `start_training`.
7. Pipeline tiếp tục evaluation như local mode.

User click hoặc thông báo ngoài hệ thống không thay thế evidence. Nếu Roboflow SDK không chứng minh đủ annotation state, cung cấp evidence JSON có checksum theo contract tool.

## 9. Tra cứu tool

### 9.1. Tool chung

| Tool | Agent | Approval | Mục đích |
| --- | --- | --- | --- |
| `hello_world` | Cả ba | Không | Smoke test TypeScript-to-Python |
| `switch_agent_role` | Cả ba | Không | Chuyển role (`data-agent`, `trainer-agent`, `evaluator-agent`, `all`) trực tiếp trong DSH không cần restart (trừ khi bật `lockAgentRole`) |
| `transition_run_stage` | Cả ba | Không | Chuyển stage run qua `Orchestrator` (kiểm tra evidence gate) và tùy chọn phát `HANDOFF` + cập nhật prompt theo stage |

### 9.2. Data tools

| Tool | Input chính | Approval | Ghi chú |
| --- | --- | --- | --- |
| `scan_images` | `source`, `stableSeconds?` | Không | Tính SHA-256, bỏ file chưa ổn định |
| `drive_list` | `folderId`, `pageToken?` | Không | Có pagination |
| `drive_download` | Một file: `fileId`, `destination`; batch: `fileIds[]`, `destinations[]`, `concurrency?` | Không | Mọi destination phải trong workspace; batch tối đa 256 file, concurrency mặc định 8, tối đa 16 |
| `process_images` | Một ảnh: `imagePath`, `destinationDir`; batch: `imagePaths[]` hoặc `sourceDir`, `destinationDir`, `maxPixels?`, `concurrency?` | Không | Giữ original, tạo JPG; dedup SHA-256; batch tối đa 512 ảnh, concurrency mặc định 4 |
| `vision_triage` | Một ảnh: `imagePath`; batch: `imagePaths[]` hoặc `sourceDir`, `provider`, `context`, `concurrency?` | Không | Provider `auto`/`gemini`/`local_rule`/`manual`; tự move `REJECTED`/`BORDERLINE` |
| `roboflow_upload` | `batchId` + (`imagePaths[]` hoặc `sourceDir`), `concurrency?` | Không | Dedup SHA-256, upload song song mặc định 8 luồng (tối đa 16) |
| `export_yolo` | `versionId?` (`latest` mặc định), `destination?` | Không | Tải version mới nhất (hoặc chỉ định) từ Roboflow về `datasets/v<N>`, validate `data.yaml`, không overwrite (dùng được bởi `data-agent` và `trainer-agent`) |
| `audit_dataset` | `datasetPath`, `goldenPath?` | Không | Kiểm tra label, bbox, split, leakage (dùng được bởi `data-agent` và `trainer-agent`) |

### 9.3. Trainer tools

| Tool | Input chính | Approval | Ghi chú |
| --- | --- | --- | --- |
| `probe_hardware` | Không | Không | CPU, RAM, CUDA, VRAM |
| `start_training` | `datasetPath`, `config`, `attempt` | Có | Lần đầu/start, retry dùng policy động |
| `stop_training` | Không | Không | Dừng process tree và xác nhận |
| `read_stderr` | `maxLines?` | Không | Tail có giới hạn và redaction |
| `propose_heal_config` | `errorCode`, `oldConfig`, `attempts` | Không | Chỉ proposal cho lỗi hỗ trợ |

### 9.4. Evaluator tools

| Tool | Input chính | Approval | Ghi chú |
| --- | --- | --- | --- |
| `eval_golden_set` | `modelPath` (hoặc `baselineModelPath` + `candidateModelPath`), golden YAML/checksum, config, `modelRole` (`baseline` \| `candidate` \| `both`) | Không | Hỗ trợ đánh giá từng role hoặc gộp cả `baseline` + `candidate` trong 1 lần gọi |
| `compare_models` | baseline, candidate, className? | Không | Core thay metric caller bằng dữ liệu persist; kiểm tra toàn bộ `minRecallByClass` nếu bỏ qua `className` |
| `query_run_stats` | `limit?`, `includeEvents?` | Không | Không chấp nhận SQL tùy ý |
| `generate_report` | comparison, evaluation, destination | Không | Tạo JSON/Markdown, không promote |

Schema chính xác và timeout nằm trong `src/tool-catalog.ts`. Host có thể dùng `core.registry.list()` để lấy catalog runtime.

## 10. Sự kiện và kết quả

Ví dụ progress event:

```json
{
  "schemaVersion": "1.0",
  "type": "STAGE_PROGRESS",
  "workspaceId": "ganoderma-v1",
  "runId": "r_01",
  "traceId": "t_01",
  "timestamp": "2026-12-02T02:00:00.000Z",
  "data": {
    "stage": "TRAINING",
    "epoch": 3,
    "totalEpochs": 5
  }
}
```

Mỗi Python invocation phải kết thúc bằng đúng một `TOOL_RESULT` hoặc `TOOL_ERROR`. Exit code 0 nhưng không có terminal event hợp lệ vẫn bị xem là lỗi protocol.

Các event cần quan tâm khi vận hành:

- `RUN_STATUS`: stage/status mới.
- `APPROVAL_REQUIRED`: action đang chờ phê duyệt.
- `GUARDRAIL_BLOCKED`: request bị chặn trước execute.
- `ERROR_DIAGNOSTIC`: thông tin lỗi đã redaction.
- `HANDOFF`: chuyển trách nhiệm logic giữa agent role.
- `EVAL_SUMMARY`: kết quả evaluation.

## 11. Watchers

### LocalWatcher

- Poll theo `pollingIntervalSeconds`.
- Không chạy hai cycle đồng thời.
- Chờ file ổn định.
- Chỉ nhận extension ảnh hỗ trợ.
- Tính SHA-256 và dedup bằng manifest.

### DriveWatcher

- Chỉ chạy trong cloud mode.
- Tôn trọng `automation.enabled`.
- Duyệt pagination.
- Dedup theo Drive file ID/checksum.

Tắt automation chỉ ngăn nhận batch mới. Nó không tự hủy run hiện tại. Watcher chỉ sống khi host/plugin process đang chạy.

## 12. Agents và skills

| Agent | File contract | Skill liên quan |
| --- | --- | --- |
| Data Agent | `agents/data-agent/AGENT.md` | `vision-triage`, `dataset-audit` |
| Trainer Agent | `agents/trainer-agent/AGENT.md` | `yolo-self-healing` |
| Evaluator Agent | `agents/evaluator-agent/AGENT.md` | `model-diagnosis` |

Agent contract mô tả role, input/output, tool được phép, điều kiện dừng và handoff. Skill mô tả quy trình nghiệp vụ. Registry vẫn là authority cuối cùng; prompt/skill không thể cấp thêm quyền.

## 13. Tích hợp DeepSeek Harness

Plugin export Cordis module từ `dist/src/index.js`. Repository đồng thời khai báo DSH Bundle trong `package.json`; `cordis.patch.yml` cài component ở trạng thái tắt để người dùng chọn workspace trước khi khởi động.

Cài trực tiếp từ GitHub bằng commit đã pin:

```powershell
dsh plugin --profile web add github:TruongV2905/mlops-pipeline-plugin#<commit-sha>
dsh --profile web --dump-config
dsh --profile web
```

Nếu pnpm chặn script `prepare` của Git dependency, đọc package key mà DSH/pnpm in ra, chỉ thêm package đó vào `allowBuilds` sau khi kiểm tra source, rồi chạy lại lệnh cài. Restart profile sau khi thay đổi bundle.

Trong DSH (mô hình Install → Configure → Enable → Use):

1. Cài `mlops-pipeline-plugin` từ DSH UI hoặc `dsh plugin --profile web add ...`.
2. Bật component (không còn bị chặn bởi `workspaceRoot` bắt buộc lúc mới cài).
3. Nếu chưa cấu hình `workspaceRoot` trong `cordis.yml` / `MLOPS_WORKSPACE_ROOT`, người dùng gọi lần lượt các tool onboarding ngay trong DSH chat mà không cần CLI: `mlops_onboarding_status` → `configure_workspace_root` → `init_workspace` (có thể truyền `confirmPythonBootstrap: true` để kiểm tra/tạo `.venv`, kiểm tra dependencies từng nghiệp vụ, probe CPU/GPU/RAM và trả trạng thái sẵn sàng cho UI trong một bước) → `create_run`.
4. Nếu admin đã khóa `workspaceRoot` qua DSH `cordis.yml` hoặc `MLOPS_WORKSPACE_ROOT`, `configure_workspace_root` sẽ bị từ chối (`WORKSPACE_ROOT_LOCKED`).
5. Có thể để trống `statePath`, `pythonExecutable` và `runtimeAgentRole`: Python tự động dò `<workspaceRoot>/.venv` hoặc `<pluginRoot>/.venv` trước khi fallback sang `py`/`python`. Nếu `uv` đã cài sẵn, `bootstrap_python_env` có thể tạo `.venv` ngay cả khi `py` launcher chưa đăng ký interpreter.

Để nạp build local bằng patch thay vì cài bundle, dùng cấu hình:

```yaml
- name: 'C:/absolute/path/to/plugin/dist/src/index.js'
  config:
    workspaceRoot: 'C:/mlops-workspaces'
    statePath: 'C:/mlops-workspaces/.mlops/state.sqlite'
    pythonExecutable: 'C:/absolute/path/to/plugin/.venv/Scripts/python.exe'
    runtimeAgentRole: 'data-agent'
```

`runtimeAgentRole` nhận một trong:

- `data-agent`.
- `trainer-agent`.
- `evaluator-agent`.
- `all` (mount toàn bộ tool của cả 3 role cùng lúc, mỗi tool tự thực thi theo role hợp lệ trong catalog để không cần chuyển role thủ công).

Khi chạy với một role riêng lẻ (mặc định `data-agent`), bạn có thể chuyển role trực tiếp **không cần restart DSH** bằng tool `switch_agent_role` hoặc lệnh `/mlops-role <data-agent|trainer-agent|evaluator-agent|all>` trong DSH UI (trừ khi bật `lockAgentRole: true` / `MLOPS_LOCK_AGENT_ROLE=true` để khóa cứng role cho từng subagent riêng). Không dùng payload của model để tự giả role.

Checklist integration test bắt buộc:

1. DSH load plugin thành công.
2. Catalog chỉ có tool đúng role.
3. `hello_world` chạy qua runtime.
4. Input sai bị từ chối.
5. Guard/approval hoạt động.
6. Cancellation tới được Core/Python.
7. Handoff event có thể được host xử lý.
8. Unload gọi disposer và đóng database.

Cho đến khi checklist chạy trên runtime thật, trạng thái là `CORE_READY_DSH_RUNTIME_UNVERIFIED`.

## 14. Kiểm thử

### Toàn bộ test

```powershell
npm.cmd test
```

### Chỉ unit test

```powershell
npm.cmd run test:unit
```

### Chỉ integration test

```powershell
npm.cmd run test:integration
```

### Smoke test

```powershell
npm.cmd run smoke
py tools\hello_world.py
```

Python script khi được gọi trực tiếp có thể dùng smoke behavior riêng; khi được gọi qua Core, request luôn truyền bằng JSON qua `stdin` và result đọc bằng JSONL từ `stdout`.

Không tuyên bố cloud/training/DSH pass nếu chưa có credential, dataset, weights, GPU hoặc runtime thật. Cập nhật `TEST_REPORT.md` với `PASS`, `FAIL`, `BLOCKED` hoặc `NOT_RUN` và evidence tương ứng.

## 15. Xử lý sự cố

### `py` tồn tại nhưng không có Python

Triệu chứng: launcher báo không tìm thấy installed Python.

Khắc phục:

1. Cài Python 3.11 trở lên.
2. Tạo `.venv`.
3. Đặt `PYTHON_EXECUTABLE` tới `.venv\Scripts\python.exe`.
4. Chạy lại health check.

### Workspace không hợp lệ

Kiểm tra:

- `config.yaml` và `AGENTS.md` tồn tại;
- đủ thư mục bắt buộc;
- `workspaceId` khớp;
- class threshold chỉ tham chiếu class đã khai báo;
- cloud ID có mặt khi `mode: cloud`.

### `GUARDRAIL_BLOCKED`

Không cố bypass guard. Kiểm tra path có:

- ra ngoài workspace;
- chứa junction/symlink ra ngoài;
- trỏ vào golden set hoặc production model với mutation;
- dùng absolute path không thuộc root.

### Approval không hợp lệ

Các nguyên nhân thường gặp:

- approval đã hết hạn;
- approval đã consume;
- workspace/run/action không khớp;
- input khác file JSON đã duyệt;
- retry dùng nhầm action `start-training` thay vì `retry-training`;
- approval đã bị deny.

Tạo approval mới với đúng input; không sửa database thủ công.

### Run ở `RECOVERY_REQUIRED`

1. Kiểm tra training process còn chạy hay không.
2. Kiểm tra checkpoint và stderr trong run directory.
3. Không reuse approval cũ.
4. Operator quyết định hủy, tạo run mới hoặc thực hiện recovery đã được xác minh.

### CUDA out of memory

1. Gọi `read_stderr`.
2. Xác nhận error code được hỗ trợ.
3. Gọi `propose_heal_config`.
4. Kiểm tra proposal giảm batch/cấu hình hợp lý.
5. Cấp approval `retry-training` mới.
6. Dừng sau khi đạt giới hạn retry.

### DSH không load plugin

Kiểm tra:

- đã chạy `npm.cmd run build`;
- path tới `dist/src/index.js` là absolute path hợp lệ;
- DSH release tương thích Node.js hiện tại;
- config có `workspaceRoot`; role hợp lệ được lấy từ config, environment hoặc `.env`;
- không dùng manifest hoặc API tự suy đoán từ release khác.

## 16. Quy tắc an toàn cho operator

- Không sửa hoặc xóa golden set trong lúc pipeline chạy.
- Không ghi đè production model bằng candidate.
- Không cấp approval trước khi đọc config chính xác.
- Không reuse approval ID.
- Không đưa API key vào prompt hoặc tool input.
- Không chạy SQL tùy ý trên state database từ agent.
- Không tự chuyển stage để bỏ qua audit/evaluation evidence.
- Không coi fixture/simulated error là bằng chứng chạy production.
- Không xóa run/artifact khi chưa có retention policy và backup.

## 17. Quy trình thêm tính năng

Khi thêm tool hoặc stage:

1. Cập nhật contract/type trước.
2. Thêm tool definition và schema vào catalog.
3. Khai báo đúng agent, path fields, mutation, timeout và approval policy.
4. Viết Python implementation dùng `tools/common.py`.
5. Thêm precondition/evidence persistence nếu cần.
6. Viết unit test cho success và failure path.
7. Viết integration test Core-to-Python.
8. Cập nhật ba tài liệu trong `docs/` và README nếu public behavior thay đổi.
9. Chạy typecheck/test trước khi tích hợp DSH.

Không gọi Python trực tiếp từ adapter hoặc agent để bỏ qua Registry.

## 18. Trạng thái hiện tại

Source hiện tại đã có Core TypeScript, Python tools, registry, guardrails, approval, SQLite state, watchers, agent/skill contracts và DSH adapter. Test Core đã được triển khai. Các phần sau vẫn cần môi trường ngoài để xác minh đầy đủ:

- Python tool integration trên máy có interpreter/dependency.
- Tiny YOLO training/evaluation với dataset và weights thật.
- Drive/Gemini/Roboflow bằng credential/project test.
- DSH runtime load, tool call, cancellation và handoff trên đúng release.

Đọc `TEST_REPORT.md` trước khi đánh giá mức độ sẵn sàng của một deployment cụ thể.
