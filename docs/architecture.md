# Kiến trúc MLOps Pipeline Plugin

Tài liệu này chỉ mô tả kiến trúc phần mềm của plugin: thành phần, trách nhiệm, quan hệ phụ thuộc, luồng dữ liệu, state machine và các bất biến thiết kế. Hướng dẫn cài đặt, câu lệnh vận hành và yêu cầu máy chủ được đặt trong các tài liệu liên quan bên dưới.

Tài liệu liên quan:

- [Hạ tầng và triển khai](infrastructure.md)
- [Hướng dẫn sử dụng và vận hành](documentation.md)

## 1. Phạm vi kiến trúc

Plugin điều phối một pipeline MLOps cho bài toán computer vision/YOLO, từ phát hiện dữ liệu mới đến tiền xử lý, triage, kiểm toán dataset, huấn luyện, đánh giá và tạo báo cáo.

Phạm vi hiện tại gồm:

- Plugin Core viết bằng TypeScript.
- Tool thực thi viết bằng Python.
- Registry trung tâm quản lý schema, quyền agent, guardrail và approval.
- Orchestrator dạng state machine có lưu trạng thái.
- Local/Drive watcher có chống xử lý trùng.
- SQLite event log và state store.
- Adapter hẹp để đăng ký tool với DSH.
- Agent contract và skill hướng dẫn nghiệp vụ.

Không thuộc phạm vi hiện tại:

- Frontend.
- Backend REST API.
- Tự động đưa model vào `models/production`.
- Tự giả định session, handoff hoặc multi-agent API chưa được xác minh của DSH.

## 2. Nguyên tắc kiến trúc

Các bất biến quan trọng của hệ thống:

1. **TypeScript là control plane**: chỉ Core được phép quyết định quyền, trạng thái run, approval và ghi SQLite.
2. **Python là execution plane**: tool nhận một request JSON qua `stdin`, phát JSONL qua `stdout` và không ghi trực tiếp vào state database.
3. **Mọi tool call đi qua Registry**: không gọi Python script trực tiếp từ agent hoặc adapter.
4. **Workspace là ranh giới bảo mật**: mọi path đầu vào đều được chuẩn hóa và kiểm tra trước khi chạy tool; Python kiểm tra lại theo nguyên tắc defense in depth.
5. **Approval gắn với đúng hành động**: approval bị ràng buộc với workspace, run, action và hash cấu hình; token chỉ dùng một lần.
6. **Golden set và production model chỉ đọc**: pipeline không được sửa, ghi đè hoặc xóa các đường dẫn được bảo vệ.
7. **Orchestration có tính quyết định**: chuyển stage chỉ được thực hiện theo transition map và bằng chứng đã lưu.
8. **Không tin role do model cung cấp**: quyền agent được truyền từ host/adapter đáng tin cậy, không lấy từ payload của tool call.
9. **Không log bí mật**: token, API key và Bearer credential được redaction trước khi lưu hoặc phát sự kiện.
10. **Recovery không tự retry training**: run bị gián đoạn ở stage training được đánh dấu cần phục hồi để con người quyết định.

## 3. Sơ đồ tổng thể

```mermaid
flowchart LR
    DSH[DeepSeek Harness] --> ADAPTER[DSH Adapter]
    CLI[Trusted CLI] --> ORCH[Orchestrator]
    WATCHERS[Local / Drive Watchers] --> ORCH
    ADAPTER --> ORCH

    ORCH --> REG[Tool Registry]
    REG --> WS[Workspace Registry]
    REG --> GUARD[Workspace & Protected Path Guardrails]
    REG --> APPROVAL[Approval Gate]
    REG --> RUNNER[Python Runner]

    RUNNER --> PY[Python Tools]
    PY --> LOCAL[(Workspace Files)]
    PY --> EXT[Optional Cloud / ML Services]

    ORCH <--> STATE[(SQLite State Store)]
    REG --> EVENTS[Event Bus]
    RUNNER --> EVENTS
    EVENTS --> STATE

    AGENTS[Agent Contracts & Skills] -. operating policy .-> DSH
```

Luồng đồng bộ chính là `host -> orchestrator -> registry -> PythonRunner -> Python tool`. Event tiến độ có thể được phát trong khi tool đang chạy; terminal result chỉ được chấp nhận khi đúng schema và đúng identity của request.

## 4. Bản đồ thành phần phần mềm

| Thành phần | File chính | Trách nhiệm |
| --- | --- | --- |
| Plugin entry | `src/index.ts` | Khai báo config, tạo Core và mount adapter DSH |
| DSH adapter | `src/adapters/dsh.ts` | Đăng ký/hủy đăng ký tool theo contract DSH đã xác minh |
| Contracts | `src/contracts.ts` | Schema version, event, run, tool và agent types |
| Tool catalog | `src/tool-catalog.ts` | Danh mục tool, JSON schema, role, timeout và approval policy |
| Tool registry | `src/registry.ts` | Boundary trung tâm cho validate, authorize, guard, approval và execute |
| Orchestrator | `src/orchestrator.ts` | State machine, retry policy, evidence gate và handoff event |
| Python runner | `src/python-runner.ts` | Spawn process an toàn, JSONL protocol, timeout và cancellation |
| Workspace registry | `src/workspace.ts` | Nạp/validate workspace config, cấu trúc thư mục và hàm `initWorkspace` scaffolding |
| State store | `src/state-store.ts` | SQLite single-writer cho runs, events, approvals và evaluations |
| Event bus | `src/events.ts` | Lưu sự kiện trước khi phát tới subscriber trong process |
| Schema validator | `src/schema-validator.ts` | Validate subset JSON Schema tại boundary |
| Redaction | `src/redaction.ts` | Che credential và dữ liệu nhạy cảm khỏi event/log |
| Guardrails | `guardrails/*.ts` | Chặn path escape, symlink/junction escape và protected-path mutation |
| Watchers | `watchers/*.ts` | Phát hiện input mới và chống xử lý lặp |
| Python tools | `tools/*.py` | Thực thi data, training và evaluation action |
| Agent policies | `agents/*/AGENT.md` | Giới hạn trách nhiệm và handoff của từng agent |
| Skills | `skills/*/SKILL.md` | Quy trình nghiệp vụ có thể tái sử dụng |

## 5. Khởi tạo lõi plugin

`createPluginCore()` trong `src/index.ts` lắp ghép các dependency theo thứ tự:

1. Core nhận `workspaceRoot` từ host, đọc `<workspaceRoot>/.env` (nếu có) mà không thay đổi `process.env`, rồi tạo `WorkspaceRegistry`.
2. Cấu hình Core hợp nhất theo thứ tự: config trực tiếp, environment tiến trình, `<workspaceRoot>/.env`, mặc định. `StateStore` mở SQLite tại `statePath`; mặc định là `.mlops/state.sqlite` bên trong workspace root.
3. Khi `ToolRegistry` thực thi Python tool cho một `workspaceId` cụ thể, nó kiểm tra path và nạp thêm `<workspaceRoot>/<workspaceId>/.env` (nếu có); các giá trị khác rỗng ở cấp workspace sẽ override biến từ root/process khi spawn subprocess cho đúng workspace đó (trừ `pythonExecutable` nếu đã cố định ở direct config).
3. `EventBus` dùng cùng StateStore để bảo đảm event được persist trước khi publish.
4. `ApprovalGate` quản lý lifecycle của approval.
5. `PythonRunner` xác định launcher từ cấu hình đã hợp nhất; trên Windows mặc định dùng `py`, đồng thời truyền environment workspace xuống subprocess.
6. `ToolRegistry` nhận catalog, runner, workspace registry, event bus và approval gate.
7. `Orchestrator` quản lý run lifecycle và gọi tool qua Registry.

Plugin không chứa API key, workspace path hoặc cloud credential mặc định. Tất cả phải đến từ config hoặc environment của deployment.

## 6. Kiến trúc adapter DeepSeek Harness

`src/adapters/dsh.ts` cố ý giữ contract nhỏ:

- `ctx.tools.register(...)` để đăng ký tool và cập nhật động khi đổi role.
- `ctx.inject(['commands'], ...)` để đăng ký slash command `/mlops-role`.
- `ctx.inject(['systemPrompt'], ...)` để nối `ContextManager` vào `systemPrompt.section(...)` của DSH và làm mới theo `workspaceId`/`role`/`stage`.
- `ctx.on('tools/pre-execute', ...)` để chặn các tool ngoài plugin (như file/shell tool mặc định của DSH) sửa trực tiếp `golden_test_set/`, `models/production/best.pt` hoặc `.mlops/state.sqlite`.
- `ctx.effect(...)` để dọn tài nguyên khi plugin bị unmount.
- `runtimeAgentRole` do host cấu hình (`data-agent`, `trainer-agent`, `evaluator-agent`, hoặc `all`) để lọc tool được phép đăng ký; khi không bật `lockAgentRole`, có thể chuyển role trực tiếp qua `switch_agent_role` hoặc `/mlops-role` mà không cần restart DSH.

Mỗi tool public nhận thêm `workspaceId`, `runId` và tùy chọn `approvalId`; input nghiệp vụ được validate theo schema trong catalog. Adapter không chấp nhận `agentId` từ model. Agent identity được lấy từ cấu hình runtime đáng tin cậy (ở chế độ `all`, adapter ánh xạ mỗi tool sang đúng `allowedAgents[0]` của tool đó trong catalog).

Khi unmount, adapter hủy toàn bộ đăng ký và đóng Core. Các API session, native handoff hoặc multi-agent scoping khác chưa được giả định. Vì DSH runtime thật chưa có trong môi trường kiểm thử, trạng thái tích hợp hiện tại là:

`CORE_READY_DSH_RUNTIME_UNVERIFIED`

Điều này có nghĩa Core và adapter contract đã được type-check/test độc lập, nhưng cần chạy integration test với đúng phiên bản DSH mục tiêu trước khi phát hành production.

## 7. Registry công cụ và phân quyền

Registry là điểm vào duy nhất cho mọi tool action. Một request được xử lý theo trình tự:

1. Tra cứu tool definition từ catalog.
2. Kiểm tra agent có nằm trong `allowedAgents`.
3. Validate input bằng JSON schema.
4. Resolve workspace và kiểm tra cấu hình workspace.
5. Canonicalize toàn bộ trường path được khai báo trong `pathFields`.
6. Áp dụng protected-path guard cho tool có mutation.
7. Kiểm tra precondition nghiệp vụ.
8. Xác định approval policy tĩnh hoặc động.
9. Consume approval một lần, nếu action yêu cầu approval.
10. Gọi hook `onAuthorized` để Orchestrator chuyển stage đúng thời điểm.
11. Spawn Python tool và ingest các event hợp lệ.
12. Persist terminal outcome, artifact, evaluation hoặc manifest liên quan.

Hash approval được tính từ input đã validate nhưng chưa biến đổi path. Vì vậy cấu hình được duyệt phải khớp chính xác với cấu hình mà caller gửi, không phụ thuộc cách hệ điều hành chuẩn hóa path khi thực thi.

### 7.1. Danh mục tool

Registry hiện quản lý 21 action:

- Chung: `hello_world`.
- Data: `scan_images`, `drive_list`, `drive_download`, `drive_upload`, `process_images`, `vision_triage`, `roboflow_upload`, `verify_batch`, `generate_version`, `export_yolo`, `audit_dataset`.
- Training: `probe_hardware`, `start_training`, `stop_training`, `read_stderr`, `propose_heal_config`.
- Evaluation: `eval_golden_set`, `compare_models`, `query_run_stats`, `generate_report`.

`query_run_stats` là thao tác đọc được thực hiện trong Core. Caller không được cung cấp SQL tùy ý.

### 7.2. Điều kiện tiên quyết quan trọng

- `start_training` không được dùng golden set làm training data.
- Training chỉ bắt đầu khi đã có kết quả audit pass cho đúng run và dataset.
- `compare_models` sử dụng evaluation đã persist; metric do caller tự gửi không được tin cậy.
- `generate_report` yêu cầu comparison và candidate evaluation đã được lưu.
- Lần training đầu dùng policy `start-training`; lần retry dùng `retry-training`.

## 8. Bộ điều phối và máy trạng thái run

Mỗi run có UUID, trace ID, stage, status, retry count và metadata. Transition không hợp lệ bị từ chối thay vì tự sửa trạng thái.

```mermaid
stateDiagram-v2
    [*] --> DISCOVERED
    DISCOVERED --> PREPROCESSING
    PREPROCESSING --> TRIAGING
    TRIAGING --> WAITING_ANNOTATION
    TRIAGING --> WAITING_DATASET_APPROVAL
    WAITING_ANNOTATION --> WAITING_DATASET_APPROVAL
    WAITING_DATASET_APPROVAL --> EXPORTING
    EXPORTING --> AUDITING
    AUDITING --> WAITING_TRAIN_APPROVAL: audit passed
    WAITING_TRAIN_APPROVAL --> TRAINING: approval consumed
    WAITING_RETRY_APPROVAL --> TRAINING: retry approval consumed
    TRAINING --> EVALUATING: training artifact exists
    EVALUATING --> COMPLETED: report exists

    TRAINING --> WAITING_RETRY_APPROVAL: CUDA OOM and retry available
    TRAINING --> FAILED: unrecoverable or retry exhausted

    DISCOVERED --> CANCELLED
    PREPROCESSING --> CANCELLED
    TRIAGING --> CANCELLED
    WAITING_ANNOTATION --> CANCELLED
    WAITING_DATASET_APPROVAL --> CANCELLED
    EXPORTING --> CANCELLED
    AUDITING --> CANCELLED
    WAITING_TRAIN_APPROVAL --> CANCELLED
    WAITING_RETRY_APPROVAL --> CANCELLED
    TRAINING --> CANCELLED
    EVALUATING --> CANCELLED
```

Các evidence gate được kiểm tra từ dữ liệu đã persist:

- `AUDITING -> WAITING_TRAIN_APPROVAL` cần `audit_dataset` thành công và kết quả audit pass.
- `TRAINING -> EVALUATING` cần `start_training` hoàn tất và có `candidatePath`.
- `EVALUATING -> COMPLETED` cần report có `jsonPath`.

Mỗi workspace chỉ có tối đa một training run active. CUDA out-of-memory có thể đi vào self-healing flow nhưng tối đa hai retry. Các lỗi khác chuyển run sang `FAILED`.

## 9. Mô hình phê duyệt

Approval record gồm:

- `workspaceId`.
- `runId`.
- `action`.
- `configHash` ổn định.
- người cấp quyền.
- thời hạn hết hiệu lực.
- trạng thái pending/granted/denied/consumed.

Approval chỉ có hiệu lực khi toàn bộ identity và config hash khớp. Approval đã consume không thể replay. Thao tác deny, token hết hạn hoặc token sai đều tạo lỗi có mã ổn định để host có thể xử lý.

Các approval policy hiện dùng:

| Policy | Điểm áp dụng |
| --- | --- |
| `dataset-version` | Tạo version/export dataset có tác động đáng kể |
| `start-training` | Bắt đầu training lần đầu |
| `retry-training` | Chạy lại training sau self-healing proposal |
| `never` | Tool đọc, phân tích hoặc thao tác không yêu cầu phê duyệt |

## 10. Ranh giới workspace và guardrail

Workspace được đăng ký từ một root bên ngoài source code. `WorkspaceRegistry` đọc `AGENTS.md` và `config.yaml`, sau đó validate:

- mode local/cloud và automation settings;
- danh sách class và threshold theo class;
- training/evaluation parameters;
- polling, negative sample và minimum sample policy;
- Drive/Roboflow identifiers khi chạy cloud mode;
- các thư mục ảnh, dataset, run, artifact, model và golden test set bắt buộc.

### 10.1. Path boundary

Guard canonicalize đường dẫn theo real path của workspace và ancestor tồn tại gần nhất. Cách này chặn cả:

- `..` traversal;
- absolute path nằm ngoài workspace;
- symlink hoặc junction trỏ ra ngoài workspace;
- target chưa tồn tại nhưng parent đã thoát khỏi workspace.

Việc so sánh path dùng semantics của Windows khi chạy trên Windows, không dựa vào prefix string đơn giản.

### 10.2. Protected paths

Các khu vực chỉ đọc gồm:

- `golden_test_set`.
- `models/production`.
- `models/production/best.pt`.

Guard không chỉ chặn ghi trực tiếp vào protected path mà còn chặn mutation trên thư mục cha có thể ảnh hưởng đến vùng được bảo vệ. Việc promote model production phải là một workflow độc lập có kiểm soát, không thuộc pipeline này.

## 11. Giao thức thực thi Python

`PythonRunner` spawn process với `shell: false` và argv tách biệt. Trên Windows, executable mặc định là `py`; có thể override bằng plugin config hoặc `PYTHON_EXECUTABLE`.

Request được gửi dưới dạng một JSON object qua `stdin`. Tool phát mỗi event trên một dòng JSON ở `stdout`. `stderr` dành cho diagnostics và được redaction trước khi ghi log.

Mọi event phải có:

- schema version phù hợp;
- event type hợp lệ;
- workspace/run/tool/trace identity khớp request;
- timestamp hợp lệ;
- payload đúng dạng object.

Runner yêu cầu đúng một terminal event `TOOL_RESULT` hoặc `TOOL_ERROR`. Thiếu terminal event, phát nhiều terminal event, output vượt giới hạn, JSON lỗi hoặc identity mismatch đều làm tool call thất bại.

Runner hỗ trợ:

- timeout riêng cho từng tool;
- `AbortSignal` để cancellation;
- dừng process tree trên Windows bằng `taskkill`;
- stream progress event trong khi process đang chạy;
- giới hạn kích thước stdout/stderr để tránh memory exhaustion.

`tools/common.py` triển khai protocol tương ứng ở phía Python, cô lập stdout, kiểm tra workspace boundary lần nữa và chuẩn hóa lỗi. Python tool không được truy cập SQLite state store.

## 12. Mô hình sự kiện và khả năng quan sát

Event là hợp đồng quan sát chung giữa Core, tools và host. Các loại sự kiện chính:

- `TRIAGE_RESULT`.
- `STAGE_PROGRESS`.
- `ERROR_DIAGNOSTIC`.
- `EVAL_SUMMARY`.
- `GUARDRAIL_BLOCKED`.
- `APPROVAL_REQUIRED`.
- `SESSION_LOG`.
- `TOOL_RESULT` / `TOOL_ERROR`.
- `RUN_STATUS`.
- `HANDOFF`.

`EventBus` persist event trước khi emit tới listener trong process. Sequence được SQLite cấp tăng dần, cho phép replay theo thứ tự. Nội dung nhạy cảm được redaction trước khi lưu.

Event log chỉ lưu kết quả, trạng thái và diagnostic cần thiết cho vận hành; không lưu chain-of-thought của agent.

## 13. Kho trạng thái

Core sử dụng `node:sqlite` ở chế độ WAL, bật foreign key và busy timeout. Đây là single-writer architecture: chỉ TypeScript Core ghi database.

| Bảng | Dữ liệu chính |
| --- | --- |
| `workspaces` | Workspace đã biết và metadata |
| `manifests` | Source identity, checksum và trạng thái dedup |
| `runs` | Stage, status, trace, retry và run metadata |
| `approvals` | Approval lifecycle và config binding |
| `events` | Append-only ordered event log |
| `evaluations` | Baseline/candidate evaluation theo run |

Unique constraint trên manifest ngăn một source/checksum được ingest lặp. Evaluation cũng được định danh theo workspace, run và role.

## 14. Watcher và luồng tiếp nhận dữ liệu

### 14.1. Local watcher

`LocalWatcher` polling thư mục input theo interval cấu hình. Nó:

- không chạy hai polling cycle đồng thời;
- đợi file ổn định về kích thước/thời gian trước khi ingest;
- chỉ nhận extension ảnh được cho phép;
- tính SHA-256;
- đối chiếu manifest để deduplicate;
- gọi callback thay vì tự ý chạy toàn pipeline.

### 14.2. Drive watcher

`DriveWatcher` chỉ hoạt động trong cloud mode khi automation được bật. Nó hỗ trợ pagination, dedup theo source ID/checksum và chuyển item mới cho callback của host.

Watchers là nguồn trigger, không phải authority. Việc tạo run, chuyển stage và gọi tool vẫn phải đi qua Orchestrator/Registry.

## 15. Agents, skills và handoff

Plugin phân vai thành ba runtime role:

| Agent | Trách nhiệm chính |
| --- | --- |
| `data-agent` | Khám phá, xử lý, triage, version và audit dataset |
| `trainer-agent` | Hardware probe, training, stderr diagnosis và self-healing proposal |
| `evaluator-agent` | Golden-set evaluation, model comparison và report |

Các `AGENT.md` mô tả giới hạn vận hành; các `SKILL.md` mô tả quy trình như dataset audit, vision triage, model diagnosis và YOLO self-healing.

Handoff được biểu diễn bằng event có cấu trúc, không phải bằng quyền gọi agent tùy ý. Orchestrator phát `HANDOFF` cùng run context để host DSH có thể điều phối theo API runtime thực tế. Cách triển khai này giữ Core độc lập với một SDK chưa được xác minh.

## 16. Kiến trúc xử lý lỗi, hủy và phục hồi

- Tool error được chuẩn hóa về mã lỗi ổn định và `TOOL_ERROR` event.
- Guardrail hoặc approval failure được phát thành event riêng để phân biệt với lỗi tool.
- `stop_training` chỉ chuyển run sang `CANCELLED` khi tool xác nhận đã dừng.
- Timeout/abort dừng cả process tree để tránh tiến trình training mồ côi.
- Khi Core khởi động lại và phát hiện run đang `TRAINING`, run được đánh dấu `RECOVERY_REQUIRED`; hệ thống không tự retry.
- CUDA OOM là trường hợp có thể self-heal: đọc stderr, đề xuất cấu hình mới, chờ retry approval và giới hạn số lần thử.

## 17. Ranh giới kiến trúc

Core sở hữu toàn bộ invariant về workspace, quyền agent, approval, state transition và event persistence. DSH chỉ là host adapter; Python chỉ là tầng thực thi. Cách phân tách này giúp CLI, watcher và DSH dùng chung một control plane mà không sao chép logic bảo mật.

Các thành phần không thuộc kiến trúc plugin hiện tại gồm frontend, REST/SSE server, message broker, hệ thống quan sát tập trung và workflow tự động promote production model. Việc bổ sung các thành phần đó phải đi qua adapter hoặc service boundary mới, không được làm suy yếu Registry và Orchestrator.
