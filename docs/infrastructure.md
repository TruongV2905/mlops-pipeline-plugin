# Hạ tầng và triển khai MLOps Pipeline Plugin

Tài liệu này chỉ mô tả cơ sở hạ tầng cần cho plugin: topology triển khai, runtime, dependency, lưu trữ, tài nguyên, kết nối ngoài, bảo mật và quan sát. Các câu lệnh cài đặt và quy trình sử dụng nằm trong `documentation.md`.

Tài liệu liên quan:

- [Kiến trúc hệ thống](architecture.md)
- [Hướng dẫn sử dụng và vận hành](documentation.md)

## 1. Mô hình triển khai

Plugin được thiết kế theo mô hình một tiến trình Node.js điều khiển nhiều tiến trình Python ngắn hạn hoặc dài hạn:

```mermaid
flowchart TB
    HOST[DSH Host hoặc Trusted CLI]
    CORE[TypeScript Plugin Core]
    DB[(SQLite WAL)]
    PY[Python Tool Processes]
    FS[(Workspace Storage)]
    CLOUD[Drive / Gemini / Roboflow]

    HOST --> CORE
    CORE <--> DB
    CORE -->|spawn, stdin JSON| PY
    PY -->|stdout JSONL, stderr diagnostics| CORE
    CORE <--> FS
    PY <--> FS
    PY -. khi cloud mode .-> CLOUD
```

Trong phase hiện tại, tất cả thành phần có thể chạy trên cùng một máy Windows. SQLite và workspace dùng filesystem local. Không có service HTTP độc lập, message broker hoặc container bắt buộc.

## 2. Thành phần hạ tầng

| Thành phần | Yêu cầu | Vai trò |
| --- | --- | --- |
| Windows | PowerShell và quyền chạy process con | Môi trường mục tiêu hiện tại |
| Node.js | `>=22.5` | Chạy Plugin Core, SQLite, test và CLI |
| npm | Đi kèm Node.js | Cài dependency và chạy script |
| Python | `>=3.11` | Chạy data, training và evaluation tools |
| Python launcher | Lệnh `py` trên Windows | Launcher mặc định khi chưa cấu hình executable khác |
| SQLite | `node:sqlite`, không cần server riêng | Lưu run, event, approval, manifest và evaluation |
| Workspace storage | NTFS hoặc filesystem có semantics tương đương | Lưu ảnh, dataset, model candidate, run và artifact |
| GPU/CUDA | Không bắt buộc cho Core; tùy policy training | Tăng tốc Ultralytics YOLO |

DSH runtime là host tùy chọn ở tầng tích hợp. Core, CLI và phần lớn unit test không phụ thuộc vào DSH được cài cục bộ.

## 3. Phụ thuộc phần mềm

### 3.1. Node.js

Dependency production được khai báo trong `package.json`:

- `@deepseek-ai/schemastery`: schema cấu hình Cordis/DSH.
- `yaml`: đọc `config.yaml` của workspace.

Dependency phát triển:

- `typescript`.
- `@types/node`.

`package-lock.json` phải được giữ cùng source để cài đặt có thể tái lập. Không sửa trực tiếp `node_modules` hoặc `dist`.

### 3.2. Python

`requirements.txt` chứa dependency cho:

- xử lý ảnh và HEIC;
- Google Gemini/Drive;
- Roboflow;
- Ultralytics YOLO;
- kiểm tra tài nguyên máy;
- đọc YAML.

Nên dùng virtual environment riêng tại `.venv`. Core không tự tìm package Python toàn hệ thống; executable được chọn qua plugin config hoặc `PYTHON_EXECUTABLE`.

### 3.3. Dịch vụ ngoài

| Dịch vụ | Khi nào cần | Cấu hình không bí mật | Bí mật |
| --- | --- | --- | --- |
| Google Drive | Workspace `cloud` và dùng Drive tools/watcher | `drive.folderId` | `GOOGLE_APPLICATION_CREDENTIALS` |
| Gemini | `vision_triage` với provider `gemini` | `GEMINI_MODEL` | `GEMINI_API_KEY` |
| Roboflow | Upload, verify, version hoặc export cloud dataset | `roboflow.workspaceId`, `roboflow.projectId` | `ROBOFLOW_API_KEY` |
| Ultralytics | Training/evaluation YOLO | model path và giới hạn trong workspace | Không yêu cầu API key cho local weights |

Thiếu credential phải làm action tương ứng thất bại rõ ràng hoặc được đánh dấu chưa chạy; không được thay bằng kết quả giả.

## 4. Cấu trúc lưu trữ

### 4.1. Plugin root

```text
mlops-pipeline Plugin/
├── src/                 # TypeScript Core
├── tools/               # Python tools
├── guardrails/          # Path và approval guards
├── watchers/            # Local/Drive polling
├── agents/              # Agent contracts
├── skills/              # Skill contracts
├── tests/               # Unit/integration tests
├── scripts/             # Setup, health check, test runner
├── examples/            # Workspace và DSH composition mẫu
├── docs/                # Tài liệu kỹ thuật
├── dist/                # Build output, sinh bởi TypeScript
└── .venv/               # Python virtual environment cục bộ
```

`dist/` và `.venv/` là artifact cục bộ, không phải source of truth.

### 4.2. Workspace root

Một workspace hợp lệ có dạng:

```text
<WORKSPACE_ROOT>/
├── .env                 # Biến môi trường dùng chung (tùy chọn)
└── <workspaceId>/
    ├── .env             # Biến môi trường override riêng cho workspace này (tùy chọn)
    ├── AGENTS.md
    ├── config.yaml
    ├── images/
    │   ├── incoming/
    │   ├── processed/
    │   ├── borderline/
    │   └── rejected/
    ├── datasets/
    ├── models/
    │   └── production/
    ├── golden_test_set/
    │   ├── images/
    │   └── labels/
    ├── runs/
    └── artifacts/
```

State database mặc định nằm tại `<WORKSPACE_ROOT>/.mlops/state.sqlite`, dùng chung cho các workspace con nhưng mọi record đều gắn `workspaceId`.

### 4.3. Quyền filesystem khuyến nghị

- Tài khoản chạy host chỉ có quyền cần thiết trên plugin root và workspace root.
- `golden_test_set` nên đặt ACL chỉ đọc đối với tài khoản chạy pipeline.
- `models/production` và đặc biệt `best.pt` nên đặt ACL chỉ đọc.
- `runs`, `artifacts`, `datasets` version mới và `images` cần quyền ghi.
- Credential file của Google chỉ cho tài khoản dịch vụ đọc.
- Không đặt workspace root ở thư mục dùng chung mà người không tin cậy có quyền tạo junction/symlink.

Guard trong code là lớp bảo vệ ứng dụng, không thay thế ACL hoặc sandbox của hệ điều hành.

## 5. Biến môi trường

File `.env.example` là danh sách tham khảo:

```dotenv
PYTHON_EXECUTABLE=py
MLOPS_STATE_PATH=.mlops/state.sqlite
MLOPS_RUNTIME_AGENT_ROLE=data-agent
GEMINI_API_KEY=
GEMINI_MODEL=
ROBOFLOW_API_KEY=
GOOGLE_APPLICATION_CREDENTIALS=
POLL_INTERVAL_SECONDS=30
```

Lưu ý:

- Core tự động đọc `<workspaceRoot>/.env` khi khởi động và `ToolRegistry` đọc thêm `<workspaceRoot>/<workspaceId>/.env` cho đúng workspace đang chạy tool mà không ghi vào `process.env`.
- `workspaceRoot` phải đến từ host/DSH UI vì plugin cần root trước khi có thể tìm `.env`.
- Ở cấp khởi động Core, cấu hình trực tiếp ưu tiên cao nhất, sau đó là environment tiến trình, `<workspaceRoot>/.env`, rồi mặc định. Ở cấp chạy tool của một workspace, các giá trị khác rỗng trong `<workspaceId>/.env` sẽ override biến root/process cho workspace đó.
- CLI nhận workspace root bằng `--workspace-root`; state path tùy chọn bằng `--state`.
- DSH composition chỉ bắt buộc truyền `workspaceRoot`; các giá trị còn lại có thể lấy từ `.env`.
- Không commit `.env`, credential JSON hoặc token.

## 6. SQLite và tính bền vững

StateStore mở SQLite ở chế độ WAL và bật foreign key. Các file có thể xuất hiện cạnh database:

- `state.sqlite`.
- `state.sqlite-wal`.
- `state.sqlite-shm`.

Không copy riêng file `.sqlite` trong khi process đang chạy. Để backup nhất quán:

1. Dừng host hoặc đưa plugin về trạng thái không có ghi mới.
2. Đảm bảo không còn Python training process liên quan.
3. Backup database cùng workspace artifact cần thiết.
4. Kiểm tra quyền đọc và checksum của bản backup.

Python không ghi database. Việc đặt thêm một Python writer hoặc nhiều Node Core cùng ghi một state path không thuộc topology đã kiểm thử.

## 7. Các mô hình triển khai

### 7.1. Core và CLI cục bộ

CLI tạo một Core cho mỗi lệnh, thực hiện thao tác rồi đóng database. Topology này phù hợp cho phát triển, kiểm thử state machine và quản trị approval trên một máy.

### 7.2. DSH host

DSH host nạp build output của plugin và cung cấp `workspaceRoot`. Core đọc cấu hình còn lại từ config trực tiếp, environment hoặc `<workspaceRoot>/.env`. Mỗi adapter mount cần một role đáng tin cậy. Cơ chế load và scope phải theo đúng release DSH thực tế.

### 7.3. Local mode

- Dữ liệu đến từ filesystem local.
- Triage có thể dùng `local_rule` hoặc `manual`.
- Dataset đã gán nhãn có thể audit và train mà không cần cloud service.
- Kết quả phải ghi đúng source, không gắn nhãn Gemini nếu không gọi Gemini.

### 7.4. Cloud mode

- Drive watcher/list/download nhận dữ liệu.
- Gemini có thể triage ảnh.
- Roboflow quản lý annotation/version/export.
- Mọi bước cần credential thật và project ID thật.
- Nếu API không cung cấp evidence annotation đủ mạnh, phải dùng evidence file được xác minh thay vì suy đoán.

## 8. Tài nguyên và năng lực

### 8.1. CPU/RAM

Core có footprint nhỏ so với training. Python image processing và YOLO là thành phần tiêu thụ chính. Nên giới hạn số tool chạy đồng thời ở host, đặc biệt với ảnh lớn.

### 8.2. GPU/VRAM

`probe_hardware` xác định CUDA và VRAM trước training. Cấu hình khởi điểm bị giới hạn bởi workspace policy:

- VRAM thấp dùng model/batch nhỏ hơn.
- Không có GPU chỉ dùng CPU khi `training.allowCpu=true` và cấu hình đã được duyệt.
- CUDA OOM không được retry vô hạn; proposal giảm batch, đặt workers phù hợp và cần approval mới.

### 8.3. Dung lượng đĩa

Cần dự trù cho:

- ảnh gốc và ảnh processed;
- nhiều dataset version bất biến;
- checkpoint theo từng run;
- golden set;
- report và event database.

Pipeline không tự xóa version cũ hoặc model candidate. Chính sách retention phải được vận hành bên ngoài, sau khi xác minh artifact không còn cần thiết và không chạm protected path.

## 9. Bảo mật hạ tầng

Checklist tối thiểu:

- Chạy bằng service account quyền tối thiểu.
- Không chạy host với quyền Administrator nếu không cần.
- Đặt ACL chỉ đọc cho golden set và production model.
- Lưu secret trong environment/secret store của hệ thống triển khai.
- Không truyền secret qua argv, prompt hoặc config YAML.
- Chặn outbound network nếu deployment chỉ chạy local.
- Chỉ mở outbound tới API cần thiết khi chạy cloud.
- Không expose trực tiếp SQLite hoặc workspace qua network share không kiểm soát.
- Giám sát dung lượng đĩa trước training.
- Xác minh checksum của model weights và dataset version.

Registry chặn path escape và tool ngoài allowlist, nhưng host vẫn phải bảo vệ tài khoản hệ điều hành và plugin config.

## 10. Quan sát và nhật ký

Plugin chưa gửi log tới Grafana/Loki hoặc hệ thống tập trung. Nguồn quan sát hiện tại gồm:

- bảng `events` trong SQLite;
- trạng thái `runs`;
- terminal output của CLI/host;
- report JSON/Markdown trong workspace artifacts;
- stderr đã redaction của Python tool.

Host tương lai có thể replay event theo sequence. Khi xây log exporter, không xuất raw ảnh, credential hoặc suy luận riêng tư của agent.

Các tín hiệu nên cảnh báo:

- run ở `RECOVERY_REQUIRED`;
- approval sắp hết hạn hoặc bị từ chối;
- disk gần đầy;
- nhiều `TOOL_ERROR` liên tiếp;
- watcher không poll trong thời gian dài;
- training process tồn tại nhưng run không còn `TRAINING`;
- checksum golden set thay đổi ngoài quy trình.

## 11. Giới hạn hạ tầng hiện tại

Hạ tầng hiện tại không bao gồm frontend, REST/SSE server, message broker, scheduler độc lập, object storage hoặc nền tảng log tập trung. Watcher chỉ hoạt động khi tiến trình host còn chạy.

Topology đã triển khai hướng tới một Node.js control plane và các Python subprocess trên cùng máy Windows. Việc chạy nhiều Core instance cùng ghi một state database, phân tán training qua nhiều máy hoặc chia sẻ workspace qua network filesystem chưa được kiểm chứng trong source hiện tại.

DSH runtime, GPU, cloud credential và project thật là dependency triển khai bên ngoài. Cho đến khi kiểm thử trên đúng môi trường đó hoàn tất, hạ tầng chỉ được xem là sẵn sàng cho Core, chưa được xem là tích hợp DSH production hoàn chỉnh.
