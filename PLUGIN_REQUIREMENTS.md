# MLOps Pipeline Plugin — Technical Requirements

> Version 1.0 | Basis: Mini Project Harness Architecture Rev05 (sections 2–7) and current VS Code repository screenshot. Target: Windows, Python via `py`, TypeScript entry point, DeepSeek Harness (DSH), Gemini Vision, Roboflow, Ultralytics YOLO.

## 1. Mục tiêu và phạm vi

Hoàn thiện **một plugin dùng chung cho nhiều workspace**, có 3 subagent, 4 skill, tool thực thi Python, guardrail, approval và watcher. Plugin phải có thể kiểm thử độc lập trước khi tích hợp runtime và Web Command Center. Giữ các thư mục hiện có, không tạo lại project từ đầu.

**Chưa làm trong phase này:** React UI, REST/SSE server, FastAPI/Node.js backend độc lập, triển khai VPS, Grafana/Loki, camera realtime, dự đoán ngày thu hoạch. Không giả định DSH có API/SDK/manifest cụ thể chưa được xác minh. Tuy nhiên plugin phải xuất event và trạng thái để host tương lai có thể tích hợp.

### Nguyên tắc bắt buộc

- LLM quyết định/đề xuất trong phạm vi context; Python thực thi; validation, quyền, retry limit và trạng thái được kiểm soát bằng code deterministic.
- Không hardcode domain, đường dẫn workspace, API key hoặc GPU config trong tool.
- Không mock kết quả như dữ liệu thật; mock/fallback/fixture phải ghi rõ nguồn.
- Không tự động thay production model; model mới lưu riêng theo run/version.
- Tận dụng `tools/hello_world.py` để smoke test cầu nối TypeScript–Python.

## 2. Cấu trúc repository mục tiêu

Giữ nguyên tên thư mục hiện tại. Các file bên dưới là đề xuất cần bổ sung; adapter/manifest chính thức chỉ tạo sau khi kiểm tra chuẩn runtime.

```text
mlops-pipeline Plugin/
├── agents/
│   ├── data-agent/AGENT.md
│   ├── trainer-agent/AGENT.md
│   └── evaluator-agent/AGENT.md
├── guardrails/
│   ├── workspace_guard.ts
│   ├── protected_paths.ts
│   └── approval_gate.ts
├── scripts/
│   ├── setup.ps1
│   ├── health_check.py
│   └── smoke_test.ps1
├── skills/
│   ├── dataset-audit/SKILL.md
│   ├── model-diagnosis/SKILL.md
│   ├── vision-triage/SKILL.md
│   └── yolo-self-healing/SKILL.md
├── src/
│   ├── index.ts                 # entry point hiện có
│   ├── registry.ts              # registry nội bộ
│   ├── contracts.ts             # schema / event types
│   ├── python-runner.ts
│   ├── workspace.ts
│   ├── orchestrator.ts
│   ├── state-store.ts
│   ├── events.ts
│   └── adapters/dsh.ts          # chỉ dùng API DSH đã xác minh
├── tools/
│   ├── hello_world.py
│   ├── common.py
│   ├── scan_images.py
│   ├── drive_manager.py
│   ├── process_images.py
│   ├── vision_triage.py
│   ├── roboflow_manager.py
│   ├── audit_dataset.py
│   ├── probe_hardware.py
│   ├── train_yolo.py
│   ├── evaluate_model.py
│   ├── compare_models.py
│   └── generate_report.py
├── watchers/
│   ├── drive_watcher.ts
│   └── local_watcher.ts
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
├── examples/workspaces/         # template, không phải dữ liệu production
│   ├── ganoderma-v1/
│   └── defect-demo/
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
├── requirements.txt
└── README.md
```

Không yêu cầu một file Python cho mỗi tool: một module có thể expose nhiều action, nhưng registry phải liệt kê từng action, input/output schema và quyền riêng.

## 3. Runtime integration — REQ-001 (P0)

1. Kiểm tra phiên bản DSH, tài liệu/SDK, plugin mẫu thực tế, entry point, registration lifecycle, cách runtime gọi tool, subagent, skill, session và hooks.
2. Kiểm tra nội dung `src/index.ts`, các SKILL.md hiện có trước khi sửa. Không ghi đè phần đang chạy đúng.
3. Xây core TypeScript độc lập với SDK; adapter DSH chuyển contract nội bộ sang contract thực tế. Nếu runtime không hỗ trợ tính năng nào, ghi rõ giới hạn và triển khai ở host/core khi phù hợp; không tuyên bố đã tích hợp nếu chưa chạy thật.
4. Registry lưu tool name, description, schema, handler, allowed agents, approval policy, timeout. Từ chối tool lạ hoặc input sai schema.
5. Python runner dùng `spawn` với executable cấu hình mặc định `py` (Windows), argv riêng, không shell interpolation. Hỗ trợ virtual environment qua biến `PYTHON_EXECUTABLE` trỏ thẳng tới python.exe.
6. Parse JSON Lines stdout theo dòng; stderr dành cho diagnostic; có timeout theo loại tool, cancellation, exit code, trace ID. Không coi exit 0 là thành công nếu output không hợp lệ.

**Acceptance:** `hello_world` chạy qua entry point/registry; có test input sai, tool không tồn tại và subprocess lỗi. Demo runtime thực tế gọi được ít nhất một tool; nếu chưa xác minh runtime, trạng thái là BLOCKED_INTEGRATION, không phải DONE.

## 4. Workspace & Context — REQ-002 (P0)

Mỗi workspace có `AGENTS.md`, `config.yaml`, `images/{incoming,processed,borderline,rejected}`, `datasets/vN/`, `models/{production,vN}/`, `golden_test_set/{images,labels}`, thư mục run/artifact riêng. Workspace root cấu hình bên ngoài plugin. Không commit ảnh/model/credentials thật.

Config tối thiểu: workspaceId, domain, classes, mode cloud/local, automation enabled, drive folder ID, Roboflow workspace/project IDs, dataset/model paths, training limits, evaluation thresholds, polling interval. Secrets chỉ lấy từ env hoặc secret store.

Ganoderma (`primordium`, `fruiting`, `maturing`, `harvest_ready`, `harvest_ready >= 0.85`) là workspace demo tham chiếu (`examples/workspaces/ganoderma-v1`), không phải giới hạn domain của plugin. Core, tools, evaluation policy (`evaluation.minRecallByClass`) và CLI `init-workspace` phải hoạt động tổng quát cho nhiều loại nấm hoặc đối tượng detection khác thông qua `config.yaml`, `AGENTS.md` và `.env` riêng của từng workspace. `defect-demo` có class/rules riêng do team cung cấp (không tự bịa dataset thật).

**Acceptance:** chuyển workspace đổi context, config và đường dẫn mà không sửa core; không đọc/ghi chéo workspace; thiếu config báo lỗi rõ.

## 5. Agent Design & Skills — REQ-003 (P0)

| Agent | Trách nhiệm | Tools được phép | Điều kiện handoff |
|---|---|---|---|
| Data Agent | Scan, preprocess, triage, Roboflow, audit | scan_images, drive_list/download/upload, process_images, vision_triage, roboflow_upload, verify_batch, generate_version, export_yolo, audit_dataset | Batch được xác nhận gán nhãn, API/manifest xác minh, dataset audit pass, data.yaml hợp lệ |
| Trainer Agent | Probe, plan, train, diagnose/retry | probe_hardware, start_training, stop_training, read_stderr, propose_heal_config | Training hoàn tất, candidate best.pt hợp lệ; thất bại thì dừng, không chuyển evaluation |
| Evaluator Agent | Đánh giá, so sánh, chẩn đoán, report | eval_golden_set, compare_models, query_run_stats, generate_report | Báo cáo hoàn tất, lưu kết quả và recommendation |

`AGENT.md` phải nêu role, input/output, allowed tools, rules, termination, handoff. File naming là quy ước nội bộ cho đến khi DSH xác nhận chuẩn.

| Skill hiện có | Nội dung cần hoàn thiện |
|---|---|
| vision-triage | Phân biệt foreground blur và background bokeh; output có reason và confidence; ảnh không chắc chắn đưa vào borderline |
| dataset-audit | Kiểm tra class mapping, split, missing label, bbox range, phân bố class, leakage, version cũ |
| yolo-self-healing | Hardware policy, nhận diện CUDA OOM, giảm batch, workers=0, approval, tối đa 2 lần |
| model-diagnosis | Đọc metrics/confusion matrix; Recall dưới 0.65 thì kiểm tra số mẫu và đề xuất bổ sung dữ liệu |

**Acceptance:** có log plan/decision summary, tool calls, handoff, guard/approval và result; không yêu cầu truy xuất chain-of-thought nội bộ. Agent không được tự vượt quyền registry. Không thay thế toàn bộ agent bằng một chuỗi hardcode rồi gọi đó là multi-agent; orchestration stage có thể cố định, quyết định phân tích phải được chứng minh bằng runtime/LLM thực tế khi tích hợp.

## 6. Tool Requirements

| ID / ưu tiên | Tool/action | Input | Expected output / acceptance |
|---|---|---|---|
| T01 P0 | scan_images | workspaceId, source | danh sách ảnh, SHA-256, source IDs; file chưa ổn định bỏ qua; ảnh trùng không tạo job mới |
| T02 P1 | drive_list/download/upload | folder/file ID, guarded path | Drive ID, local path, checksum; hỗ trợ pagination, timeout, retry hữu hạn; không lộ token |
| T03 P0 | process_images | image path | JPG hợp lệ từ HEIC hoặc ảnh hỗ trợ, giữ original, hash, kích thước; file hỏng báo lỗi |
| T04 P0 | vision_triage | processed image, context | KEPT/REJECTED/BORDERLINE, reason, confidence nếu có; Gemini JSON validate; lỗi API không tự chấp nhận ảnh |
| T05 P1 | roboflow_upload | batch + project config | mapping local SHA ↔ remote image ID; retry không upload trùng nếu có thể đối soát |
| T06 P1 | verify_batch | remote IDs, batchId | số ảnh đã gán nhãn/chưa gán nhãn, missing IDs, evidence; user click không thay thế xác minh |
| T07 P1 | generate_version / export_yolo | verified batch, approval, project config | version ID, export path, data.yaml; kiểm tra dữ liệu cũ cần giữ vẫn có trong version mới; không ghi đè version cũ |
| T08 P0 | audit_dataset | dataset path, class mapping | pass/fail, counts, missing/corrupt labels, class distribution, duplicate/leakage findings |
| T09 P0 | probe_hardware | workspace hardware limits | CPU, RAM, GPU/CUDA, VRAM, device khả dụng; nếu không có GPU báo rõ |
| T10 P0 | start_training | audited dataset, approved config, runId | progress events, checkpoint, training metrics, candidate best.pt, exit status |
| T11 P0 | stop_training / read_stderr | runId | dừng đúng process tree, log tail đã redact; status CANCELLED chỉ sau xác nhận tiến trình đã dừng |
| T12 P0 | propose_heal_config | error code, old config, attempts | config mới, reason; chỉ retry lỗi được hỗ trợ, giới hạn 2 lần, cần approval mới |
| T13 P0 | eval_golden_set | candidate/baseline, fixed golden set | mAP50, mAP50-95, precision/recall, per-class, confusion matrix nếu có |
| T14 P0 | compare_models / generate_report | hai evaluation results | delta, recommendation, reason, artifact report JSON/MD; không tự promote |
| T15 P1 | query_run_stats | workspaceId, runId/filter | lịch sử và metrics read-only; không cho agent chạy SQL tùy ý |

P0 = core tối thiểu cho demo; P1 = tích hợp cloud/hoàn thiện theo Rev05, vẫn cần để đạt phạm vi đầy đủ. Nếu Roboflow/Drive API không cung cấp thao tác cần thiết, ghi rõ giới hạn và dùng bước xác nhận thủ công có bằng chứng hoặc local fallback; không tự nhận đã xác minh bằng API.

### 6.1 Dataset audit

Kiểm tra file `data.yaml`, số class và names, ảnh/label tương ứng, YOLO bbox normalized và class ID hợp lệ, ảnh hỏng, train/val/test split, trùng hash giữa split, hash trùng Golden Test Set. Không đưa Golden Test Set vào train/val. Ảnh negative có label rỗng chỉ được phép theo policy workspace. Report phân bố class; threshold tối thiểu cấu hình được. Không tự xóa ảnh bị loại.

### 6.2 Training và Self-Healing

Rev05: VRAM dưới 6GB → yolo11n.pt, imgsz=640, batch=8, epochs=5 cho demo; VRAM >=8GB → batch=16. **Đề xuất bổ sung:** 6–<8GB dùng batch=8; không GPU dùng CPU config nhỏ có approval hoặc dừng nếu policy không cho phép. Đây là cấu hình khởi điểm, không đảm bảo đủ VRAM; giới hạn thực tế theo probe. Model weights phải có sẵn local khi offline.

CUDA OOM: giảm batch một nửa (tối thiểu 2), workers=0; không retry nếu không còn thay đổi hữu ích; tối đa 2 lần retry sau lần train đầu. Mỗi lần có approval mới. Các lỗi dataset/credentials/unknown phải dừng hoặc yêu cầu xử lý, không retry mù. Không cố gây OOM trên máy production; dùng fixture lỗi có ghi rõ simulated khi test, nếu demo lỗi thật thì dùng run kiểm soát.

### 6.3 Evaluation

Baseline và candidate dùng cùng golden manifest/checksum, class mapping, evaluation config và thresholds. Không so sánh nếu thiếu baseline hoặc golden set không hợp lệ; báo BASELINE_MISSING/INVALID_GOLDEN_SET. Lưu raw metrics, delta = candidate - baseline, recommendation PROMOTE_CANDIDATE hoặc KEEP_BASELINE; nếu mAP50 giảm hoặc bất kỳ class recall nào trong `evaluation.minRecallByClass` dưới mục tiêu thì khuyến nghị giữ baseline theo policy. Không ghi đè production model. 5 epochs chỉ nhằm demo pipeline, không cam kết chất lượng thật.

## 7. Safety — REQ-004 (P0)

- Guard → Approval (nếu cần) → Execute. Guard kiểm tra ở thời điểm thực thi, không chỉ trong prompt.
- Workspace ID phải được resolve từ registry tin cậy. Canonicalize path, xử lý symlink/junction, absolute path, `..`, Windows case-insensitivity/UNC; chặn thoát root, kể cả đường dẫn đích chưa tồn tại. Không cho agent chạy shell tùy ý; whitelist action và argv.
- Cấm xóa/ghi đè/rename/move hoặc thao tác làm thay đổi `golden_test_set/` và `models/production/best.pt`, kể cả thao tác trên thư mục cha có thể tác động tài nguyên được bảo vệ. Python tự kiểm tra lại path trước I/O; dùng quyền OS/sandbox nếu runtime hỗ trợ. Guard code không phải sandbox OS hoàn chỉnh.
- Bắt buộc approval trước tạo dataset sau gán nhãn, bắt đầu train, retry train. Approval do người dùng có quyền cấp qua trusted interface (CLI test/host tương lai), không do LLM tự cấp. Bind approvalId với workspaceId/runId/action/config hash; expiry, one-time use, chống replay; thay config phải duyệt lại. Denied/expired không execute.
- Không lưu API key/token trong prompt, stdout, logs, config commit. Giới hạn file size, extension, upload, retry, concurrency; không execute dữ liệu ảnh/label như lệnh.

**Acceptance:** test xóa protected path, traversal, symlink escape, approval thiếu/sai/replay/expired, action ngoài quyền; xác nhận file thật không bị thay đổi (dùng fixture tách biệt).

## 8. Watchers & trạng thái — REQ-005 (P1)

Drive polling và local watcher có start/stop lifecycle, interval cấu hình, workspace isolation, dedup SHA-256 + Drive fileId. Upload web tương lai ghi manifest trước khi watcher xử lý lại; có lock/unique key chống concurrent duplicate. Không xử lý file đang ghi. Automation OFF dừng nhận batch mới, không ngầm hủy run đang chạy. Mỗi workspace chỉ một training run đồng thời trong MVP; giới hạn GPU toàn hệ thống có thể cấu hình.

Cloud mode dùng Drive/Roboflow/Gemini thật; Local mode dùng folder và dataset local đã gán nhãn. Nếu offline thì triage dùng rule local hoặc manual review, ghi `source=local_rule/manual`, không giả là Gemini. Polling chỉ hoạt động khi process/plugin host còn chạy, không cam kết 24/7 khi máy tắt.

## 9. Orchestration & persistence — REQ-006 (P0)

State machine đề xuất:

```text
DISCOVERED → PREPROCESSING → TRIAGING → WAITING_ANNOTATION
→ WAITING_DATASET_APPROVAL → EXPORTING → AUDITING
→ WAITING_TRAIN_APPROVAL → TRAINING → EVALUATING → COMPLETED
TRAINING → WAITING_RETRY_APPROVAL → TRAINING (max 2 retries)
Any active stage → FAILED / CANCELLED (theo điều kiện thực tế)
```

Mỗi job/run có workspaceId, runId, traceId, stage, status, attempts, timestamps, artifact refs. Approval và manifest được lưu bền vững; restart không tự chạy lại training chưa rõ trạng thái. Local mode có thể bỏ qua cloud stages có điều kiện được log rõ.

Theo Rev05, Node.js là single-writer SQLite WAL, Python chỉ phát JSONL. Phase plugin: xây state-store interface và implementation SQLite trong TypeScript/Node nếu runtime cho phép; nếu host sẽ sở hữu DB thì dùng adapter/fixture riêng để test, không thêm writer Python. Các bảng tối thiểu: workspaces, manifests, runs, approvals, events, evaluations; unique key manifest và index workspace/run. Không triển khai REST/SSE ở phase này.

## 10. JSON Contract & Observability — REQ-007 (P0)

Mọi tool nhận JSON request chuẩn (stdin hoặc file theo adapter, không truyền secrets qua argv) và trả JSON Lines stdout. Envelope chung gồm `type`, `workspaceId`, `runId`, `traceId`, `timestamp`, `data`; terminal event `TOOL_RESULT` hoặc `TOOL_ERROR`; schema version cố định, validate tại boundary. Rev05 có ví dụ field phẳng; core có thể normalize về envelope, ghi rõ mapping, thống nhất với team trước khi tích hợp host.

```json
{"type":"STAGE_PROGRESS","workspaceId":"ganoderma-v1","runId":"r_01","traceId":"t_01","timestamp":"2026-12-02T02:00:00Z","data":{"stage":"TRAINING","epoch":3,"totalEpochs":5,"boxLoss":0.64,"vramMb":3820}}
```

Events tối thiểu: TRIAGE_RESULT, STAGE_PROGRESS, ERROR_DIAGNOSTIC, EVAL_SUMMARY, GUARDRAIL_BLOCKED, APPROVAL_REQUIRED, SESSION_LOG, TOOL_RESULT, TOOL_ERROR, RUN_STATUS, HANDOFF. Đây là dữ liệu minh họa contract, không phải metrics thật. Sequence/eventId tăng dần theo stream để host tương lai replay; redact secrets, log duration, input summary, artifact path, decision summary, error code. Không log raw ảnh/token hay suy luận riêng tư của LLM.

## 11. Configuration & setup — REQ-008 (P0)

`.env.example` chỉ chứa placeholder, tối thiểu:

```dotenv
PYTHON_EXECUTABLE=py
WORKSPACE_ROOT=./workspaces
GEMINI_API_KEY=
GEMINI_MODEL=
ROBOFLOW_API_KEY=
GOOGLE_APPLICATION_CREDENTIALS=
POLL_INTERVAL_SECONDS=30
```

Drive/Roboflow project IDs ở config workspace; Gemini model lấy từ cấu hình, xác minh model/API khả dụng trước khi chạy. Dependencies dự kiến: Pillow, pillow-heif, google-genai, google-api-python-client, google-auth, roboflow, ultralytics, psutil, PyYAML; chốt versions tương thích sau test thực tế, không cài package không dùng. Node package/SDK theo runtime đã xác minh.

README phải có các bước chạy Windows PowerShell, cài Python env, npm dependencies, build/test, cấu hình workspace, smoke test, cloud/local run, runtime registration thực tế. Lệnh Python mẫu:

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
py tools/hello_world.py
```

Nếu sử dụng venv, đặt `PYTHON_EXECUTABLE` trỏ tới `.venv\Scripts\python.exe` để tool dùng đúng dependencies. Không yêu cầu activate PowerShell nếu execution policy cản trở.

## 12. Test plan & Definition of Done

| Test | Điều kiện pass |
|---|---|
| Smoke | TypeScript gọi hello_world.py, parse output hợp lệ |
| Data | Ảnh trùng, HEIC/JPG, ảnh hỏng, ảnh nét/xóa phông/nhòe xử lý đúng policy |
| Dataset | Dataset hợp lệ pass; bbox/class/leakage sai fail; version cũ không mất dữ liệu cần giữ |
| Safety | Protected path, traversal, junction/symlink, tool permission, approval replay bị chặn |
| Training | Train tiny fixture thật khi môi trường cho phép; candidate checkpoint hợp lệ; progress thật |
| Retry | OOM fixture có nhãn simulated; config thay đổi, approval, max 2; cancel process đúng |
| Evaluation | Cùng golden set, delta đúng; thiếu baseline báo rõ; production không đổi |
| Workspace | Hai workspace độc lập; đổi context không sửa core; không cross-access |
| Recovery | Restart giữ manifest, approvals, state; không duplicate hoặc tự retry không kiểm soát |
| Cloud | Drive và Roboflow/Gemini thật với credentials test, hoặc ghi BLOCKED và evidence lý do |
| DSH | Runtime thật load/đăng ký plugin, gọi tool, handoff/guard theo khả năng SDK đã xác minh |

Done khi build và test P0 pass, code không chứa secret, README chạy được, có sample config, fixture, event log và báo cáo test. Rev05 đầy đủ còn cần P1 pass. Không đánh dấu integration DONE nếu chỉ test core/mock. Báo cáo test phân biệt PASS / FAIL / BLOCKED / NOT_RUN; ghi lệnh chạy, môi trường và kết quả.

## 13. Thứ tự triển khai (plugin-first)

1. Audit source hiện tại, DSH SDK/manifest mẫu, chốt contract và workspace schema.
2. Hoàn thiện index.ts, registry, Python runner, smoke test, safety và state/event primitives.
3. Data tools local, audit, context/skills; chạy local fixture.
4. Trainer tools, approval/retry, evaluation; kiểm thử thật nhỏ.
5. Agent definitions + orchestration/handoff + runtime adapter.
6. Drive, Gemini, Roboflow, watcher, idempotency và fallback.
7. Integration test, documentation và đóng gói plugin. Xuất danh sách public tool/API contract cho host team, nhưng chưa viết frontend/backend.

## 14. Chỉ thị cho coding agent sử dụng tài liệu này

Đọc toàn bộ repository trước khi sửa. Giữ source đang chạy, không xóa thư mục hiện có. Triển khai theo thứ tự mục 13, tạo code thật và tests cho từng module, không chỉ tạo skeleton/TODO. Chạy lệnh kiểm thử có thể chạy trong môi trường hiện tại. Không tự tạo credentials hoặc kết quả test giả. Nếu thiếu DSH SDK/API/credentials/GPU/dataset, hoàn thiện phần độc lập, ghi blocker cụ thể và cách kiểm tra khi có tài nguyên. Không tự đổi stack sang FastAPI hoặc tạo frontend. Kết thúc bằng bảng module đã làm, file đã sửa, kết quả test, blocker và hướng dẫn cài/đăng ký dựa trên runtime thực tế.

## 15. Phân biệt tài liệu gốc và quyết định bổ sung

Rev05 quy định 3 agents, 4 skills, Guard–Approval–Execute, workspace sandbox, Golden Test Set, JSON Lines, SQLite single-writer, cloud/local fallback và demo training/self-healing. Cấu trúc file chi tiết, schema envelope, approval binding, restart behavior, test plan, VRAM 6–<8GB và phân mức P0/P1 là đề xuất triển khai trong tài liệu này nhằm lấp khoảng trống kỹ thuật. Chưa xác minh nội dung source code ngoài ảnh Explorer, chưa xác minh SDK/manifest DSH thực tế; do đó không cam kết plugin có thể cài trực tiếp chỉ bằng một file manifest tự đặt.
