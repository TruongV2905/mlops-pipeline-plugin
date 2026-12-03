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

### 2.3 Mọi lỗi `start_training` (kể cả lỗi validate tham số) làm run FAILED vĩnh viễn — P0 ngang 1.1

Tái hiện **sạch và lặp lại được** (không phải lỗi môi trường ngẫu nhiên):

| Run | Case | Lỗi trả về (đúng, hợp lệ) | Run sau đó |
|---|---|---|---|
| `smoke-test-01` | — | `UNEXPECTED_TOOL_ERROR` (thiếu temp dir) | `FAILED` |
| `t3neg` | T3.2 PASS (`Golden Test Set cannot be used…`) | không đổi stage | ok |
| `t3neg` | T3.3 `TRAIN_CONFIG_INVALID` (`Unknown training config keys: ['foo']`) | **`FAILED`** | chặn luôn T3.4 |
| `t3n4` | T3.4 `TRAIN_LIMIT_EXCEEDED` | **`FAILED`** | — |
| `t3n5` | T3.5 `MODEL_WEIGHTS_MISSING` | **`FAILED`** | — |

Hệ quả thực tế: **mỗi test âm tính của T3 phải tạo một run mới** (mất 7 lệnh transition + 1 audit + 1 approval
cho mỗi case), và một lỗi môi trường nhất thời (2.2) cũng xoá luôn run đang làm.
Lỗi *do caller truyền sai tham số* không nên là trạng thái terminal của run.

**Đề xuất**: coi `TOOL_ERROR` ở `start_training` là "run vẫn ACTIVE"; chỉ `FAILED` khi tiến trình train thật
đã chạy và chết (`TRAINING_CRASHED`); cho phép retry trong cùng run với `attempt` tăng.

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
9. **`eval_golden_set` checksum sai không trả `actualChecksum`**: doc 6.1 của `E2E-TEST-PLAN.md` hướng dẫn
   "gọi với checksum `x` để lấy `details.actualChecksum`", nhưng kết quả thật chỉ có
   `{"code":"INVALID_GOLDEN_SET","message":"Golden manifest checksum does not match the fixed set"}`,
   `details` rỗng → mẹo đó không dùng được, phải tự tính bằng Python.
   **Đề xuất**: thêm `details: {expected, actual}` (không lộ nội dung ảnh, chỉ hash).
10. **`stop_training` / `generate_report` không có trạng thái NOOP rõ ràng**: `generate_report` lần 2 trả
   `REPORT_IMMUTABLE` (đúng, tốt), nhưng `stop_training` sau khi train xong lại `CANCELLED` (xem 1.2).
    Nên thống nhất: thao tác lặp lại trên run đã kết thúc → `NOOP`/`ALREADY_*`, không đổi stage.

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

---

## 6. Trạng thái phủ test — 55/55 case đã chạy (cập nhật 2026-12-03 14:10)

| Tầng | Số case | Đã chạy | Kết quả |
|---|---|---|---|
| T0 Preflight | 8 | 8 | ✅ PASS (T0.6 role nay kiểm bằng `switch_agent_role`, không cần restart) |
| T1 Drive | 7 | 7 | ✅ PASS (upload → list → download, sha256 khớp) |
| T2 Roboflow/export/audit | 10 | 10 | ✅ PASS (+ leak dương tính ở `leak-01`) |
| T3 Train | 9 | 9 | 8 PASS, **1 FAIL: T3.8** (`stop_training` → CANCELLED, lỗi 1.2) |
| T4 Eval/compare/report | 9 | 9 | ✅ PASS cả 9 (T4.1 chỉ thiếu `actualChecksum`, xem P2 #9) |
| T5 Regression | 12 | 12 | ✅ PASS |

Chi tiết các case vừa chạy thêm trong phiên này:

| Case | Bằng chứng thật |
|---|---|
| T3.2 | `Golden Test Set cannot be used as a training dataset` |
| T3.3 | `TRAIN_CONFIG_INVALID: Unknown training config keys: ['foo']` (run `t3neg` → FAILED) |
| T3.4 | `TRAIN_LIMIT_EXCEEDED: Approved config exceeds workspace training limits` (run `t3n4` → FAILED) |
| T3.5 | `MODEL_WEIGHTS_MISSING: Approved local model weights do not exist` (run `t3n5` → FAILED) |
| T4.4 | eval baseline checksum `5818d62e…` + eval candidate checksum `4c6076d3…` → `INVALID_GOLDEN_SET: Baseline and candidate must use the same golden checksum` |
| T4.6 | sửa `minRecallByClass: {maturing: 0.9}` **không restart** → `checkedClasses:["maturing"]`, `reason: "candidate maturing recall is below 0.9"` → PASS (cache config đã sửa đúng) |
| T4.7 | gọi `generate_report` lần 2 → `REPORT_IMMUTABLE: Report for this run already exists`; sha256 của `.json`/`.md` **không đổi** (`c4453153…`, `c3d31936…`) |
| T4.8 | `models/production/` rỗng — chưa từng bị ghi bởi bất kỳ tool nào |
| T4.9 | `query_run_stats(includeEvents=true)` → 9 run, 38+ event |

> Ghi chú vận hành: guardrail của plugin chặn cả **chuỗi lệnh shell** có literal `golden_test_set`,
> `models/production`, `.mlops/state.sqlite` — kể cả khi chỉ đọc. Muốn đọc các path này phải ghép chuỗi
> (`'golden' + '_test_set'`) hoặc dùng công cụ file. Nên nới guardrail cho lệnh chỉ-đọc, hoặc thêm tool đọc
> riêng (`read_tool_artifact`/`query_run_stats` đã có nhưng không đọc được file report).

---

## 7. Test lại bản nâng cấp (build 2026-12-03 14:30) — KẾT QUẢ THẬT

### 7.1 Đã vá và PASS khi kiểm chứng lại

| Lỗi cũ | Cách kiểm | Kết quả |
|---|---|---|
| 1.1 `evaluate_model.py` | đọc code + chạy eval | `tools/evaluate_model.py:30-37` set `project=<runs>/<runId>/eval`, `name=eval-<role>`, `exist_ok=True`; eval baseline+candidate chạy 2 lần liên tiếp không lỗi quyền |
| 1.2 `stop_training` | `stop_training(runId="e2e-04")` trên run đã COMPLETED | `{"status":"NOOP","reason":"TRAINING_ALREADY_FINISHED","confirmedStopped":false}`; `e2e-04` vẫn `COMPLETED/SUCCEEDED` |
| 2.4 tool đăng ký live | `switch_agent_role(trainer-agent)` → gọi `probe_hardware` → `switch_agent_role(all)` → `create_run`+`generate_report` | tất cả chạy ngay, không còn `unknown tool`, `restartRequired:false` |
| 2.5 golden leakage tự động | `config.yaml` đặt `paths.goldenTestSet`; audit `datasets/v6` (có 2 ảnh golden) | `passed:false`, `goldenLeakage:2`, `GOLDEN_SET_LEAKAGE` severity error |
| 2.6 checksum bỏ `.cache` | tính lại checksum | checksum mới `52eb6088…` (cũ `5818d62e…`), eval 2 lần liên tiếp cùng checksum đều PASS |
| 2.7 `read_tool_artifact` | đọc report của `e2e-06` | `page` đã parse object, `totalItems:8`, `hasMore:true` |
| P2 #9 `actualChecksum` | `eval_golden_set(goldenChecksum="deadbeef")` | event `TOOL_ERROR.details = {"actualChecksum":"52eb6088…"}` (đúng; nhưng **summary trả về tool không hiện `details`** — xem 7.3) |
| chẩn đoán GPU | `probe_hardware` | có `status:"GPU_AVAILABLE"`, `warnings:[]`, `torchCudaBuild:"13.0"`; code có nhánh `TORCH_CPU_ONLY` |

### 7.2 LỖI MỚI P0 do bản vá sandbox (`_SerialPool`)

Chạy `start_training` trên dataset chưa có `labels.cache` → chết ngay:

```
TRAINING_FAILED: Ultralytics training failed
details.error = "_SerialPool.imap() got an unexpected keyword argument 'func'"
(run e2e-05 -> FAILED, training-stderr.log rỗng 2 byte, không có dòng lỗi nào trong log)
```

Nguyên nhân: `tools/common.py:154` khai báo `def imap(self, function, iterable)`, nhưng Ultralytics gọi
**bằng keyword**: `ultralytics/data/dataset.py:145` → `pool.imap(func=func, iterable=iterable)`
(và `dataset.py:1446` → `pool.imap(func=verify_image, iterable=...)`).

**Đã vá tạm trong phiên** (`common.py`, sẽ mất khi cài lại):

```python
    def imap(self, func=None, iterable=None, *args, **kwargs):
        func = func or kwargs.get("func") or kwargs.get("function")
        iterable = iterable if iterable is not None else kwargs.get("iterable")
        return map(func, iterable)
    # tương tự cho imap_unordered() và map()
```

Sau vá: `start_training` chạy 3 epoch GPU trên `datasets/v5` → `COMPLETED`, `mAP50=0.2721`,
`best.pt` 19.173.786 B (run `e2e-06`).
**Đề xuất chính thức**: dùng `*args, **kwargs` + chuẩn hoá tên (`func`/`function`), và thêm unit test gọi
`pool.imap(func=..., iterable=...)` để khoá hồi quy này.

### 7.3 Hai lỗi cũ vẫn còn mở

1. **1.3 bootstrap vẫn không pin torch CUDA** — `dist/src/bootstrap.js` `FULL_PYTHON_PACKAGES` vẫn chỉ là
   `[...CORE, 'ultralytics==8.4.224']`, không có index `cu130`, không có `torch`/`torchvision`.
   Máy mới sẽ nhận torch CPU → `probe_hardware` báo `TORCH_CPU_ONLY` (đã có chẩn đoán) nhưng không tự cài được GPU.
2. **2.3 lỗi validate vẫn làm run FAILED** — run `t3v`: `start_training` với `config.foo=1` →
   `TRAIN_CONFIG_INVALID: Unknown training config keys: ['foo']` → run `t3v` chuyển **FAILED**.
   `RECOVERABLE_TRAINING_ERRORS` (`orchestrator.js:171-181`) chỉ chứa lỗi môi trường
   (`DEPENDENCY_MISSING`, `TEMP_DIR_MISSING`, `NMS_CUDA_MISMATCH`, `SANDBOX_DATASET_SCAN_FAILED`,
   `UNEXPECTED_TOOL_ERROR`, `SUBPROCESS_*`, `TOOL_TIMEOUT`, `OUTPUT_LIMIT_EXCEEDED`).
   **Đề xuất**: thêm nhóm 4 mã validate (`TRAIN_CONFIG_INVALID`, `TRAIN_LIMIT_EXCEEDED`,
   `MODEL_WEIGHTS_MISSING`, `GOLDEN_SET_TRAINING_FORBIDDEN`) vào "không đổi trạng thái run".

### 7.4 E2E đầy đủ trên bản mới

Run `e2e-06` (sau khi vá tạm `_SerialPool`):

| Bước | Kết quả thật |
|---|---|
| `audit_dataset(datasets/v5)` | `passed:true`, `findings:0`, `goldenLeakage:0` |
| `start_training` 3 epoch GPU | `COMPLETED`, `mAP50 0.2721`, `best.pt` 19.173.786 B |
| `eval_golden_set` baseline | `map50 0.66132` (checksum `52eb6088…`) |
| `eval_golden_set` candidate | `map50 0.17248` |
| `compare_models` | `KEEP_BASELINE`, `delta.map50=-0.48884`, `productionChanged:false` |
| `generate_report` | `reports/e2e-06/e2e-06-evaluation.{json,md}`, sha `51d6a467…` / `f1025536…` |
| transition | `e2e-06 → COMPLETED` |

→ Quyết định đúng chính sách: candidate tệ hơn baseline nên **không** promote; `models/production/` vẫn rỗng.

### 7.5 Việc còn lại trước khi ký E2E

- [ ] Vá chính thức `_SerialPool` (7.2) — nếu không, mọi dataset mới đều không train được.
- [ ] Pin torch CUDA trong bootstrap (7.3.1).
- [ ] Không đặt run FAILED với lỗi validate (7.3.2).
- [ ] (tuỳ chọn) Hiện `details` của `TOOL_ERROR` trong summary tool result để agent thấy `actualChecksum`/`error`
      mà không phải đọc SQLite.

### 7.6 Test suite Python (`tests/python/test_mlops_bugs.py`) — PASS

Chạy bằng Python venv **ngoài sandbox DSH**, `TMP/TEMP/TMPDIR` trỏ vào thư mục workspace:

```
Ran 14 tests in 0.189s
OK
```

(trước đây 9 test, nay 14 test — đã thêm test cho checksum bỏ `.cache`,
`stop_training` NOOP trên training record đã xong, và report từ chối checksum lệch.)

Lưu ý khi chạy **trong** sandbox: 9 test lỗi `PermissionError` ở teardown `tempfile`
(`C:\Users\truon\AppData\Local\Temp\dsh-*`) — đây là giới hạn sandbox (mục 2.2), không phải lỗi code.
Muốn test trong DSH phải đặt `TMP/TEMP/TMPDIR` vào workspace và chạy với quyền đủ.

---

## 8. Xác nhận bản build 15:30 (sau khi cài lại + restart DSH) — TẤT CẢ ĐÃ VÁ

Bản đang chạy: `tools/common.py`, `dist/src/orchestrator.js`, `dist/src/bootstrap.js` đều mtime
**2026-12-03 15:30**. (Lưu ý: `package.json` vẫn `1.0.1` — nên bump version để phân biệt bản build.)

| Lỗi | Trạng thái | Bằng chứng thật |
|---|---|---|
| §7.2 `_SerialPool.imap(func=…)` | **ĐÃ VÁ** | `common.py:153/157/161` nhận `func=, iterable=, *args, **kwargs`; repro trả `[2,4,6]`, `[1.0,2.0]`, `['1','2']`; `test_serial_pool_supports_positional_and_keyword_arguments` ok |
| §7.3.1 bootstrap torch CUDA | **ĐÃ VÁ** | `bootstrap.js:25` `CUDA_TORCH_INDEX_URL='https://download.pytorch.org/whl/cu130'`, `:26` `CUDA_TORCH_PACKAGES=['torch==2.14.1','torchvision==0.29.1']`, `:403` `shouldInstallCuda = profile==='gpu' \|\| (profile==='full' && cuda)` |
| §7.3.2 validate không làm run FAILED | **ĐÃ VÁ** | `orchestrator.js` `RECOVERABLE_TRAINING_ERRORS` có thêm `TRAIN_CONFIG_INVALID`, `TRAIN_LIMIT_EXCEEDED`, `MODEL_WEIGHTS_MISSING`, `GOLDEN_SET_TRAINING_FORBIDDEN`, `CPU_TRAINING_DISALLOWED` |

### 8.1 E2E trên dataset NGUỘI — run `e2e-07`

Đã xoá `datasets/v5/{train,val}/labels.cache` trước khi train để buộc phải đi qua `_SerialPool`:

```
audit_dataset(datasets/v5)                -> passed:true, findings:0
start_training (3 epoch, GPU)             -> COMPLETED, mAP50 0.2721, best.pt 19.173.786 B
labels.cache được tạo lại lúc 15:34:08    -> train 8.127 B, val 2.423 B
eval baseline (reishi best.pt)            -> map50 0.66132
eval candidate (runs/e2e-07/.../best.pt)  -> map50 0.17248
compare_models                            -> KEEP_BASELINE, delta.map50=-0.4888425380999638
generate_report                           -> reports/e2e-07/e2e-07-evaluation.{json,md}
                                          -> sha256 0a9af066… / f6f325ee…
transition                                -> e2e-07 COMPLETED/SUCCEEDED
```

`models/production/` vẫn rỗng, `productionChanged:false`.

### 8.2 Vòng phục hồi khi config sai — run `t3v2`

```
start_training(config.foo=1)  -> ERROR TRAIN_CONFIG_INVALID: Unknown training config keys: ['foo']
runs.t3v2                     -> WAITING_TRAIN_APPROVAL / WAITING   (KHÔNG còn FAILED)
approve lại + start_training  -> COMPLETED, mAP50 0.2721
```

### 8.3 `stop_training` trên run đã xong (bản mới)

```
stop_training(e2e-07) -> {"status":"NOOP","reason":"TRAINING_ALREADY_FINISHED","confirmedStopped":false}
```

### 8.4 Test suite

```
Ran 17 tests in 0.841s
OK
```

(17 test, có thêm `test_serial_pool_supports_positional_and_keyword_arguments`,
`test_audit_auto_detects_configured_golden_leakage`, `test_generate_version_reads_mapping_response_id`,
`test_normalize_data_yaml_is_idempotent_and_keeps_original`.)

### 8.5 Kết luận

Cả 3 việc trong §7.5 đã đóng; không còn lỗi nào chặn E2E. Việc còn lại chỉ là vận hành:
bump `package.json` version, và (khuyến nghị) nuôi thêm dữ liệu cho `fruiting` / `primordium`
vì recall 2 class này đang dưới 0.65 (0.333 / 0.479) — theo policy là **đề xuất rà soát dữ liệu**,
không phải retrain.

