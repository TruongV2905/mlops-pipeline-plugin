# Tổng hợp lỗi & việc cần tối ưu để chạy E2E (mlops-pipeline-plugin)

> File này là **nguồn duy nhất** tổng hợp mọi phát hiện khi chạy E2E thật trên `ganoderma`.
> Mọi kết luận dưới đây đều kèm bằng chứng từ output thật (run id / file / exit code), không suy đoán.
> Ngày chốt: 2026-12-03. Môi trường: Windows 11, Python 3.12.9, torch 2.14.1+cu130, torchvision 0.29.1+cu130,
> ultralytics 8.4.224, RTX 4050 Laptop 6140 MiB, DSH sandbox = workspace-write.

---

## 0. Kết quả E2E đã đạt được (để biết đang ở đâu)

Chuỗi đầy đủ **DISCOVERED → … → COMPLETED** chạy thật, không mô phỏng:

| Bước | Bằng chứng |
|---|---|
| `audit_dataset("datasets/v4")` | `passed:true`, `CLASS_SUBSET` warning, artifact `art_1f5047d9-…` |
| `start_training` 5 epoch GPU | `COMPLETED`, `candidatePath=…\runs\e2e-04\attempt-0\weights\best.pt` (5,473,754 B), `mAP50=0.3333` |
| `eval_golden_set` baseline (`last.pt`) | `map50=0.56110`, 35 ảnh test thật, checksum `5818d62e…` |
| `eval_golden_set` candidate (`best.pt`) | `map50=0.66132`, Δ +0.1002 |
| `compare_models` | `PROMOTE_CANDIDATE`, `productionChanged:false` (không promote) |
| `generate_report` | `reports/e2e-04/e2e-04-evaluation.{json,md}`, sha256 `c4453153…` / `c3d31936…` |
| transition | `e2e-04 → COMPLETED` |
| `KEEP_BASELINE` | run `neg-02` (candidate `last.pt` yếu hơn) → `delta.map50=-0.1002`, `KEEP_BASELINE`, `productionChanged:false` |

Nhánh lỗi đã xác nhận đúng: `INVALID_GOLDEN_SET` (checksum sai), `MODEL_MISSING`, chặn path ngoài workspace,
`BASELINE_MISSING` (chưa có eval baseline đã lưu), state machine chặn nhảy stage
(`COMPLETED cannot transition to TRAINING`, `DISCOVERED cannot transition to AUDITING`),
`GOLDEN_SET_LEAKAGE` (2 ảnh, `passed:false`).

---

## 1. LỖI P0 — chặn hẳn việc chạy E2E

### 1.1 `evaluate_model.py` ghi `runs/` vào thư mục plugin → `WinError 5`

**Hiện tượng thật**

```json
{"type":"TOOL_ERROR","data":{"code":"EVALUATION_FAILED","message":"Ultralytics evaluation failed",
 "details":{"error":"[WinError 5] Access is denied:
 'C:\\Users\\truon\\.dsh\\profiles\\desktop\\node_modules\\mlops-pipeline-plugin\\runs'"}}}
```

**Nguyên nhân**: `tools/evaluate_model.py:28` gọi `YOLO(...).val(data=..., **allowed)` mà **không** truyền
`project`/`name`/`exist_ok`. Ultralytics lấy `project="runs/detect"` (tương đối theo **cwd**), mà
`python-runner.js` spawn Python với `cwd = thư mục plugin` → ghi file vào `node_modules/...` (ngoài workspace,
sandbox read-only) → `Access is denied`. Trước khi bị chặn thì nó cũng làm bẩn thư mục cài plugin.

**Đã vá tạm để chạy tiếp** (`tools/evaluate_model.py`, ngay trước `try`):

```python
output_root = Path(data["workspaceRoot"]) / "runs" / request["runId"] / "eval"
allowed.update({"project": str(output_root), "name": data["modelRole"], "exist_ok": True})
```

**Đề xuất sửa chính thức** (chọn 1):
- Trong `evaluate_model.py`: luôn set `project=<workspaceRoot>/runs/<runId>/eval`, `name=<modelRole>`, `exist_ok=True`;
- hoặc trong `python-runner.js`/`registry.js`: spawn với `cwd = workspaceRoot` (an toàn cho mọi tool Python).

Kèm test: gọi `eval_golden_set` khi thư mục plugin read-only phải vẫn PASS.

---

### 1.2 `stop_training` biến run đã COMPLETED thành CANCELLED

**Hiện tượng thật**
1. `start_training` → `COMPLETED`, có `candidatePath`, stage `TRAINING`.
2. Gọi `stop_training` (dù tiến trình đã xong) → trả `CANCELLED`, `confirmedStopped:true`, `pid:25924`,
   và **run `train-02` bị đẩy sang `CANCELLED`** → không thể `transition EVALUATING` nữa (terminal).

Bằng chứng DB: `('train-02','CANCELLED','CANCELLED',0)`; file `runs/train-02/training-process.json` (103 B) còn lại
sau khi train xong.

**Nguyên nhân**: `stop_training` chỉ đọc pid file, không kiểm tra trạng thái train đã kết thúc; sau đó luôn
transition run sang `CANCELLED`.

**Đề xuất sửa**
- Xoá `training-process.json` ngay khi `start_training` kết thúc (thành công hoặc thất bại);
- Nếu pid không còn sống **và** tool `start_training` cuối cùng là `COMPLETED` →
  trả `{"status":"NOOP","reason":"TRAINING_ALREADY_FINISHED"}`, **không** đổi stage;
- Chỉ transition `CANCELLED` khi thực sự kill được tiến trình đang chạy.

---

### 1.3 `bootstrap_python_env(profile="full")` không bao giờ cài CUDA torch

`dist/src/bootstrap.js`:

```js
const FULL_PYTHON_PACKAGES = [...CORE_PYTHON_PACKAGES, 'ultralytics==8.4.224'];
```

Không pin `torch`/`torchvision` → resolver lấy bản CPU từ PyPI. Hệ quả: `probe_hardware` trả `CUDA_GPU_PRESENT`
nhưng `torch.cuda.is_available()` = False, và mọi đường train GPU không thể chạy qua bootstrap chính thức.
Máy này chỉ train được sau khi tôi **cài tay** `torch 2.14.1+cu130` + `torchvision 0.29.1+cu130`.

**Lưu ý phiên bản (đã kiểm tra bằng cách đọc index thật)**: với cp312/Windows, index `cu130` có torch tối đa
**2.14.1**, torchvision tối đa **0.29.1**. Nếu cài `torchvision==0.29.2` sẽ ra
`No solution found when resolving dependencies`; nếu để torchvision CPU lệch bản sẽ ra
`NotImplementedError: Could not run 'torchvision::nms' with arguments from the 'CUDA' backend`.

**Đề xuất sửa**
- Thêm profile `full` **gpu-aware**: pin cặp `torch==2.14.1`, `torchvision==0.29.1` với
  `--index-url https://download.pytorch.org/whl/cu130` (không kèm `--no-deps` khi cài từ đầu);
- Hoặc thêm `profile: "gpu"` riêng, và trong `probe_hardware` báo rõ
  `TORCH_CPU_ONLY` khi `ultralytics` có mà `torch.version.cuda is None`;
- `bootstrap` nên trả `warnings: ["cpu_torch_detected"]` để agent không tưởng GPU đã sẵn sàng.

---

## 2. LỖI P1 — chạy được nhưng phải workaround thủ công

### 2.1 Ultralytics quét label lần đầu bị sandbox chặn (named pipe)

```
PermissionError: [WinError 5] Access is denied
  multiprocessing/connection.py:575 _winapi.CreateFile
  ultralytics/data/dataset.py:143 cache_labels → ThreadPool(NUM_THREADS)
```

DSH sandbox (Windows, workspace-write) chặn named pipe → mọi lần quét label đầu tiên (train **và** val) đều chết.
Workaround hiện tại: pre-generate `labels.cache` bằng script serial (`_build_golden*.py`) trước khi train/eval.

**Đề xuất**: plugin chủ động pre-warm cache trong `audit_dataset`/trước `start_training`
(monkeypatch `ultralytics.data.dataset.ThreadPool` bằng pool serial, hoặc chạy `cache_labels` trong process riêng),
và ghi rõ trong docs rằng Windows+sandbox cần bước này.

### 2.2 matplotlib cần `TMP/TEMP/TMPDIR/MPLCONFIGDIR` trỏ vào workspace

Khi thiếu, `start_training` chết:

```
UNEXPECTED_TOOL_ERROR: No usable temporary directory found in
['C:\\Users\\truon\\AppData\\Local\\Temp', …, <plugin dir>]
```

(vì `matplotlib/__init__.py:587` gọi `tempfile.mkdtemp` + `atexit.rmtree`).
Workaround hiện tại: `.env` của workspace khai báo `TMP/TEMP/TMPDIR/MPLCONFIGDIR/YOLO_CONFIG_DIR`.

**Đề xuất**: plugin tự inject các biến này cho mọi Python child (`<workspace>/.runtime/tmp`,
`<workspace>/.mplconfig`, `<workspace>/.ultralytics`), người dùng không phải cấu hình tay.

### 2.3 Một lỗi tạm thời của `start_training` làm run FAILED vĩnh viễn

Run `smoke-test-01`: `start_training` ném `UNEXPECTED_TOOL_ERROR` (do 2.2) → orchestrator đặt run **FAILED**
(terminal, không resume được) → phải tạo run mới. Một lỗi môi trường nhất thời đang bị coi là lỗi nghiệp vụ.

**Đề xuất**: phân loại lỗi — `ENV_*`/`UNEXPECTED_TOOL_ERROR` thì giữ run ở `WAITING_TRAIN_APPROVAL`
(hoặc stage lỗi có thể retry), chỉ `FAILED` với lỗi config/quyền/không thể phục hồi.

### 2.4 `switch_agent_role` live: tool mới đăng ký nhưng harness không route được hết

Sau `switch_agent_role("all")`, kết quả tự báo `registeredTools` gồm **29 tool**, nhưng gọi
`create_run` và `generate_report` trong cùng session lại nhận `unknown tool` (trong khi
`audit_dataset`, `eval_golden_set`, `compare_models`, `list_workspaces` chạy bình thường).
Sau khi restart DSH thì cả hai gọi được.

**Đề xuất**: sau khi re-register, đối chiếu với danh sách tool harness thực sự giữ
(`ctx.tools.list()` nếu API cho phép); nếu không re-announce đủ thì trả
`restartRequired: true` + danh sách tool thiếu, thay vì trả 29 tool "ảo".

### 2.5 `audit_dataset` chỉ kiểm golden leakage khi caller truyền `goldenPath`

`tools/audit_dataset.py:68` — `golden_raw = data.get("goldenPath")`, nếu không có thì `goldenLeakage = []`.
Nghĩa là leak golden set **âm thầm bỏ qua** (đúng ca của `datasets/v4` với `golden_test_set`).

Bằng chứng 2 nhánh: `e2e-04` (không truyền) `goldenLeakage:0, passed:true` vs
`leak-01` (truyền `golden_test_set`) `goldenLeakage:2, passed:false, GOLDEN_SET_LEAKAGE`.

**Đề xuất**: auto-detect `<workspace>/golden_test_set*` (hoặc path trong `config.yaml`) và luôn kiểm;
chỉ khi workspace **chưa** có golden set mới bỏ qua, kèm warning `GOLDEN_CHECK_SKIPPED`.

### 2.6 `checksum_tree` của golden set bao gồm cả `labels.cache`

`evaluate_model.checksum_tree(root)` hash **mọi** file dưới thư mục golden. Lần eval đầu tiên Ultralytics tạo
`golden_test_set/labels.cache` → checksum đổi → lần eval thứ hai (baseline/candidate) fail `INVALID_GOLDEN_SET`,
dù dữ liệu golden không đổi.

**Đề xuất**: loại `*.cache` khỏi checksum, hoặc để cache ra ngoài thư mục golden
(`YOLO_CONFIG_DIR`), hoặc plugin tự pre-warm cache **trước** khi tính checksum (như tôi đang làm).

### 2.7 `read_tool_artifact` trả payload khó dùng

Kết quả thật: `page` là **string JSON** (không parse), `totalItems: null`, `hasMore: true` luôn.
**Đề xuất**: parse JSON khi artifact là JSON, tính `totalItems` thật, `hasMore` theo offset+limit.

### 2.8 Onboarding liệt kê `runs/` là workspace invalid

`mlops_onboarding_status()` trả thêm
`{"workspaceId":"runs","valid":false,"error":"Workspace runs is missing a readable config.yaml or AGENTS.md"}`
— vì Ultralytics tạo `<workspaceRoot>/runs` khi tôi chạy eval trực tiếp ở workspace root.
**Đề xuất**: chỉ coi thư mục là workspace khi có `config.yaml` + `AGENTS.md`, hoặc bỏ qua tên mặc định
(`runs`, `datasets`, `models`, `.venv`, `reports`, `golden_test_set*`).

---

## 3. TỐI ƯU P2 — không chặn nhưng nên sửa

1. **`compare_models` không cảnh báo khi không có ngưỡng recall**: `evaluation.minRecallByClass: {}` trong
   `config.yaml` → `checkedClasses: []`, quyết định chỉ dựa mAP50. Nên trả thêm
   `warnings: ["NO_RECALL_THRESHOLDS_CONFIGURED"]` để người duyệt biết critical-class chưa được kiểm.
2. **`compare_models` chấp nhận `baseline`/`candidate` tuỳ ý từ caller**: thực tế `registry.js:213-222` đã
   ghi đè bằng evaluation đã lưu (tôi truyền `{}` vẫn ra kết quả đúng) — **giữ nguyên hành vi này**, nhưng nên
   ghi rõ trong description của tool rằng input `baseline`/`candidate` bị bỏ qua, tránh agent tưởng phải tự dựng số.
3. **`eval_golden_set` không kiểm `config` chứa key lạ**: `allowed` lọc im lặng (`imgsz,batch,device,workers,conf,iou,seed`),
   ví dụ truyền `workers` sai kiểu vẫn chạy. Nên trả `ignoredKeys` trong summary.
4. **`generate_report` không kiểm tra `comparison.goldenChecksum` khớp `evaluation.goldenChecksum`** —
   hiện registry lấy comparison từ event đã lưu nên an toàn, nhưng nên có assert tường minh.
5. **`propose_heal_config` chỉ hỗ trợ `CUDA_OOM`** (`train_yolo.py:114`). Các lỗi thật đã gặp
   (`TEMP_DIR_MISSING`, `NMS_CUDA_MISMATCH`, sandbox named-pipe) đều không có policy → không thể "heal" tự động.
   Nên thêm policy cho `TEMP_DIR_MISSING` (set TMP vào workspace) và `NMS_CUDA_MISMATCH` (cài lại torchvision khớp).
6. **`stop_training` không có trạng thái `NOOP`** trong enum kết quả → hiện chỉ có `CANCELLED` (xem 1.2).
7. **`versionId` của Roboflow export**: (đã ghi nhận ở lần chạy trước) truyền version chưa đúng định dạng
   `<project>/<version>` → lỗi 404; nên validate sớm và báo lỗi rõ.
8. **Docs**: `docs/harness-flow.md` nên thêm mục "Windows + DSH sandbox" gồm 3 điều kiện bắt buộc:
   `labels.cache` pre-warm, `TMP/MPLCONFIGDIR` trong workspace, torch CUDA pin.

---

## 4. Workaround đang bật trong workspace này (để bạn đối chiếu khi test lại)

`D:\test_harness\test_v1\ganoderma\.env` (chỉ liệt kê key, **không** in giá trị bí mật):

```
TMP / TEMP / TMPDIR   = <workspace>\ganoderma\.tmp-runtime
MPLCONFIGDIR          = <workspace>\ganoderma\.mplconfig
YOLO_CONFIG_DIR       = <workspace>\ganoderma\.ultralytics
PYTHON_EXECUTABLE     = D:\test_harness\test_v1\.venv\Scripts\python.exe
```

Ngoài ra:
- `labels.cache` đã pre-warm cho `datasets/v4`, `golden_test_set`, `golden_test_set_real`;
- `tools/evaluate_model.py` đã được vá tạm ở mục 1.1 (**sửa trong node_modules — sẽ mất khi cài lại plugin**);
- đã cài tay `torch 2.14.1+cu130` + `torchvision 0.29.1+cu130` vào `.venv` của workspace.

---

## 5. Thứ tự ưu tiên sửa đề xuất

| # | Việc | Lý do |
|---|---|---|
| 1 | 1.1 `evaluate_model.py` set `project/name` (hoặc cwd=workspaceRoot) | E2E T4 **không thể** pass nếu không sửa |
| 2 | 1.2 `stop_training` không đổi stage khi train đã xong | làm mất run đã pass, rất khó chịu khi test |
| 3 | 1.3 bootstrap pin torch CUDA (hoặc profile `gpu`) | đường GPU chính thức hiện không dùng được |
| 4 | 2.3 lỗi môi trường không làm run FAILED vĩnh viễn | tránh phải tạo run mới mỗi lần trục trặc |
| 5 | 2.1 / 2.2 tự động hoá cache + temp dir | bỏ được workaround thủ công |
| 6 | 2.4 re-register tool đầy đủ sau `switch_agent_role` | tránh `unknown tool` khó hiểu |
| 7 | 2.5 / 2.6 golden leakage + checksum cache | đúng tính chất "fixed golden set" |
| 8 | P2 còn lại | cải thiện chất lượng báo cáo |
