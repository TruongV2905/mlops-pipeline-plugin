# E2E Test Plan — `mlops-pipeline-plugin` v1.0.1

Tài liệu để chạy kiểm thử end-to-end trên workspace `D:\test_harness\test_v1` (workspace id `ganoderma`). Mọi bước dưới đây là **gọi tool thật**, không mock. Mock/sim chỉ dùng ở tầng unit (Phần 6).

---

## 0. Snapshot trạng thái lúc viết tài liệu

Đo trực tiếp từ máy, **không** phải giả định:

| Hạng mục | Giá trị | Ý nghĩa |
|---|---|---|
| Plugin đang cài | `1.0.1`, dist build `23:54`, 23.797 bytes | ✅ đã có bản sửa |
| Marker bản sửa | `normalize_data_yaml`=2, `resolve_under_root`=6, `CLASS_SUBSET`=1 | ✅ khớp |
| Python deps | `ultralytics` ❌, `torch` ❌, `yaml` ✅, `PIL` ✅, `roboflow` ✅ | ⛔ chặn T3/T4 |
| `golden_test_set/` | 0 file | ⛔ chặn T4 |
| `models/` | 0 file (không có `.pt`) | ⛔ chặn T3 baseline + T4 so sánh |
| `datasets/v1/` | 5 file, `data.yaml` **thô** (`../train/images`), không có `.orig` | ⚠️ tải bằng script SDK tay, **không phải** `export_yolo` |
| `datasets/v2/` | 6 file, `data.yaml` chuẩn hoá + `.orig` | ✅ `export_yolo` (version 1, 00:12) |
| `datasets/v3/` | 6 file, `data.yaml` chuẩn hoá + `.orig`, `version: 2` | ✅ `export_yolo` vào **thư mục rỗng có sẵn** (04:28) |
| `runs/`, `reports/` | trống / chưa tồn tại | — |
| `config.yaml` | `mode: cloud`, `minMap50: 0.5`, `minRecallByClass: {}` | ✅ |
| Role đang mount | `data-agent` (9 tool data + 8 core) | ⛔ chặn T3/T4 |

**Kết luận nhanh:** chạy được ngay **T0, T1, T2, T5** (data + regression). **T3, T4 đang bị chặn** bởi 3 thứ: role mount, dependency, dữ liệu baseline/golden.

---

## 1. Ma trận test

| ID | Tầng | Nội dung | Trạng thái | Thời gian |
|---|---|---|---|---|
| T0 | Preflight | Version, marker, deps, config, kết nối Drive/Roboflow | ✅ chạy ngay | 2 phút |
| T1 | Integration | Drive: scan → process → upload → list → download → checksum | ✅ | 5 phút |
| T2 | Integration | Roboflow: upload → verify → version → export → audit | ✅ | 10 phút |
| T3 | E2E | Train: probe → start_training → progress → best.pt | ⛔ | 15–60 phút |
| T4 | E2E | Eval: golden set → baseline vs candidate → compare → report | ⛔ | 10 phút |
| T5 | Regression | 5 lỗi đã sửa + 6 case âm tính/security | ✅ | 10 phút |

Thứ tự bắt buộc: `T0 → T1 → T2 → T3 → T4`, và `T5` chạy độc lập ở bất kỳ lúc nào.

---

## 2. T0 — Preflight

| ID | Kiểm tra | Cách làm | PASS khi |
|---|---|---|---|
| T0.1 | Version + build đúng | `(Get-Content $P\package.json -Raw \| ConvertFrom-Json).version` | `1.0.1`+dist `23.797` bytes |
| T0.2 | Marker bản sửa | `Select-String $P\tools\*.py -Pattern 'normalize_data_yaml\|resolve_under_root\|CLASS_SUBSET'` | ≥ 9 hit |
| T0.3 | Test Python của plugin | `python 'D:\mini_project_harness\mlops-pipeline Plugin\tests\python\test_mlops_bugs.py' -v` **chạy ngoài DSH** | 9 test PASS (`OK`) |
| T0.4 | Deps đủ theo profile | `python -c "import ultralytics"` | profile `core`: chỉ cần yaml/PIL/psutil |
| T0.5 | Workspace valid | `mlops_onboarding_status` | `valid: true`, `mode: cloud`, `status: READY` |
| T0.6 | Role hiện tại | danh sách tool có `start_training`? | phải biết rõ đang `data-agent` hay không |
| T0.7 | Drive credentials | `drive_list(folderId=1tvs10VIS7u13IAEsQqCyWg17H064aLGW)` | `SUCCESS`, có ≥ 1 file |
| T0.8 | Roboflow reachable | `roboflow_upload` với 1 ảnh (hoặc đọc version list) | không `ROBOFLOW_CONFIG_MISSING` |

Tạo run riêng cho E2E, **không** dùng `smoke-test-01`:

```
create_run(workspaceId="ganoderma", runId="e2e-01",
           decisionSummary="E2E validation của plugin sau khi sửa 5 lỗi")
```

PASS: `status: "ACTIVE"`, `stage: "DISCOVERED"`.

### 2.1 Cảnh báo sandbox (đã kiểm chứng thật)

`tests/python/test_mlops_bugs.py` dùng `tempfile.TemporaryDirectory`. Trong **sandbox của DSH** (kể cả khi `TEMP` trỏ vào workspace), bước dọn thư mục tạm bị chặn:

```
PermissionError: [WinError 5] Access is denied: 'C:\Users\truon\AppData\Local\Temp\dsh-...\tmpXXXX'
  File "tempfile.py", line 277, in _resetperms -> _os.chmod(path, 0o700)
```

Kết quả đo được **bên trong DSH**: `Ran 9 tests → FAILED (errors=4)` — 5 test `ok`, 4 test `ERROR` **chỉ vì teardown**, không phải assertion sai:

```
ok     test_issue_defaults_to_error
ok     test_ordered_subset_is_warning
ok     test_reordered_subset_is_error
ok     test_subset_is_warning
ok     test_unknown_class_is_error
ERROR  test_resolve_images_reads_raw_roboflow_split
ERROR  test_resolve_under_root_accepts_roboflow_parent_prefix_but_not_external_absolute_path
ERROR  test_export_downloads_when_empty_destination_already_exists
ERROR  test_normalize_data_yaml_is_idempotent_and_keeps_original
```

→ **Luôn chạy T0.3 và T5.1–T5.6 trong terminal thường (không qua DSH sandbox)**, hoặc trong CI. Nếu buộc chạy trong DSH, chỉ được tính PASS khi cả 9 `ok`; thấy đúng 4 `ERROR` ở trên là do môi trường, đừng kết luận code sai.

Ghi chú phụ: `Path.mkdir(parents=True)` trong thư mục workspace vẫn chạy tốt từ Python; chỉ `tempfile`/`chmod` bị chặn.

---

## 3. T1 — Drive

Mục tiêu: chứng minh vòng ảnh vào → chuẩn hoá → Drive, và tải lại được **đúng byte**.

| ID | Bước | Tool payload | PASS khi |
|---|---|---|---|
| T1.1 | Đặt ảnh mới vào `images/incoming/` | (thao tác file) | file tồn tại, ổn định ≥ 2 s |
| T1.2 | Quét + tính sha | `scan_images(source="images/incoming", stableSeconds=2)` | `scanned >= 1`, có `sha256` 64 hex |
| T1.3 | Chuẩn hoá | `process_images(imagePath="images/incoming/<f>.HEIC", destinationDir="images/processed", maxPixels=20000000)` | JPG hợp lệ, `PIL.Image.open().verify()` không lỗi |
| T1.4 | Upload Drive | `drive_upload(source="images/processed/<f>.jpg", folderId=<driveFolderId>)` | `SUCCESS`, có `fileId` |
| T1.5 | Xác nhận có trên Drive | `drive_list(folderId=...)` | `fileId` của T1.4 xuất hiện |
| T1.6 | Tải ngược | `drive_download(fileId=<fileId>, destination="images/downloaded/<f>.jpg")` | sha256 **bằng** sha của bản gốc |
| T1.7 | Chống trùng | gọi `roboflow_upload` 2 lần cùng ảnh (ở T2) | lần 2 bị dedupe, không nhân bản |

FAIL điển hình: `DRIVE_CREDENTIALS_MISSING` (thiếu `GOOGLE_APPLICATION_CREDENTIALS`), `PERMISSION_DENIED` (service account không được share folder), checksum lệch (download hỏng).

---

## 4. T2 — Roboflow → version → export → audit

Đây là tầng vừa được sửa, nên **tất cả mục dưới đây là test hồi quy chức năng**, không chỉ smoke.

| ID | Bước | Payload | PASS khi |
|---|---|---|---|
| T2.1 | Upload batch | `roboflow_upload(imagePaths=["images/processed/<f>.jpg"], batchId="e2e-batch-01")` | `status: SUCCESS`, `uploadedCount == 1`, `failureCount == 0` |
| T2.2 | Lấy remote id | `read_tool_artifact(artifactRef=<từ T2.1>)` | có list remote id |
| T2.3 | Verify annotation | `verify_batch(remoteIds=[...], batchId="e2e-batch-01", evidencePath="artifacts/verify-e2e-01.json")` | `SUCCESS`, file evidence tồn tại |
| T2.4 | Tạo version | `generate_version(batchId="e2e-batch-02", evidencePath=..., settings={...})` | version **thật** xuất hiện trong `project.versions()` — **không** tin `versionId` tool trả về (hiện là `"None"`, xem D.5.1) |
| T2.5 | **Export YOLO** | `export_yolo(versionId=<v>, destination="datasets/v2")` | **`status: SUCCESS`**, `dataYaml` trỏ tới file thật — ✅ đã chứng minh 2026-12-03 |
| T2.6 | Kiểm tra `data.yaml` | đọc file | `train` **không** bắt đầu bằng `../`; có `nc`, `names` |
| T2.7 | Xuất lần 2 vào cùng chỗ | `export_yolo(versionId=<v>, destination="datasets/v2")` | `VERSION_IMMUTABLE` (không ghi đè) |
| T2.8 | **Audit** trên v2 | `audit_dataset(datasetPath="datasets/v2")` | `splitCounts.train == 1`; `CLASS_SUBSET` có `severity: "warning"` |
| T2.8b | Audit đạt `passed: true` | version có **cả `train` + `val`** (≥ 3 ảnh, `valid: 20`) | không còn `SPLIT_MISSING` |
| T2.9 | Audit với golden | `audit_dataset(datasetPath="datasets/v2", goldenPath="golden_test_set")` | không `GOLDEN_LEAKAGE` khi golden rỗng |

`settings` cho `generate_version` (bắt buộc có cả 2 key, nếu thiếu SDK raise `augmentation and preprocessing keys are required`):

```json
{
  "train": 70, "valid": 20, "test": 10,
  "preprocessing": {
    "auto-orient": true,
    "resize": {"width": 640, "height": 640, "format": "Stretch to"}
  },
  "augmentation": {}
}
```

**Điểm PASS quan trọng nhất của cả tài liệu:** T2.5 phải `SUCCESS` — đây chính là lỗi `DATA_YAML_MISSING` trước đây.

FAIL cần phân biệt:

| Mã lỗi | Nghĩa |
|---|---|
| `DATA_YAML_MISSING` từ `export_yolo` | bản sửa export chưa được cài |
| `DATA_YAML_MISSING` từ `audit_dataset` | thư mục không có data.yaml — lỗi dữ liệu, không phải lỗi tool |
| `WORKSPACE_ESCAPE` | bản sửa `resolve_under_root` chưa cài |
| `CLASS_MAPPING_MISMATCH` với class subset hợp lệ | bản sửa `compare_classes` chưa cài |
| `ROBOFLOW_CONFIG_MISSING` | cache config cũ (Lỗi 3) hoặc thiếu ID trong `config.yaml` |

---

## 5. T3 — Train (đang bị chặn)

### 5.1 Gỡ chặn

1. **Cài deps:** `bootstrap_python_env(confirm=true, profile="full")` — tải `torch`+`ultralytics`, vài GB, 5–20 phút.
2. **Chuẩn bị weights trong workspace:** `train_yolo.py` yêu cầu `modelPath` là file **nằm trong workspace** (`MODEL_WEIGHTS_MISSING` nếu không). Tải `yolo11n.pt` (~5,5 MB) vào `models/base/yolo11n.pt`.
3. **Đổi role:** sửa `C:\Users\truon\.dsh\profiles\desktop\cordis.patch.yml`:

```yaml
- id: mlops-pipeline
  disabled: false
  config:
    runtimeAgentRole: trainer-agent
```

rồi **restart DSH**. Sau restart, danh sách tool phải có `probe_hardware`, `start_training`, `stop_training`, `read_stderr`, `propose_heal_config` và **mất** các tool data.

### 5.2 Test

| ID | Bước | Payload | PASS khi |
|---|---|---|---|
| T3.1 | Probe phần cứng | `probe_hardware()` | có `cpu`, `ramMb`, `policy.device`, `policy.batch` |
| T3.2 | Chặn golden vào train | `start_training(datasetPath="golden_test_set", ...)` | `GOLDEN_SET_TRAINING_FORBIDDEN` |
| T3.3 | Chặn config lạ | `start_training(config={"foo":1}, ...)` | `TRAIN_CONFIG_INVALID` |
| T3.4 | Chặn vượt giới hạn | `config={"epochs": 200}` khi `maxEpochs: 100` | lỗi validate (không chạy) |
| T3.5 | Chặn thiếu weights | `config={"modelPath":"models/missing.pt"}` | `MODEL_WEIGHTS_MISSING` |
| T3.6 | **Train thật** | `start_training(datasetPath="datasets/v2", attempt=0, config={"modelPath":"models/base/yolo11n.pt","epochs":3,"imgsz":640,"batch":2,"device":"cpu","workers":0})` | chạy, có `STAGE_PROGRESS`, kết thúc có `best.pt` |
| T3.7 | Log chẩn đoán | `read_stderr(maxLines=50)` | trả tail **đã redact**, không lộ path tuyệt đối bí mật/API key |
| T3.8 | Stop | gọi `start_training` rồi `stop_training()` | process tree chết, `training-process.json` → `STOPPED` |
| T3.9 | Đọc stats | `query_run_stats(limit=20, includeEvents=true)` | có event train, không trả SQL tuỳ ý |

Lưu ý: `start_training` có `approvalPolicy: "start-training"` → **sẽ hiện prompt phê duyệt**. Nếu chạy tự động hoá, phải cấu hình approval trước, không thì treo chờ.

Config hợp lệ duy nhất: `modelPath, imgsz, batch, epochs, workers, device, patience, seed`. Bất kỳ key khác → `TRAIN_CONFIG_INVALID`.

---

## 6. T4 — Evaluate & so sánh cũ/mới (đang bị chặn)

### 6.1 Chuẩn bị golden set

`eval_golden_set` xác thực **checksum của toàn bộ cây** `golden_test_set/`, nên:

1. Tạo `golden_test_set/images/*.jpg` + `golden_test_set/labels/*.txt` (ảnh **không** dùng để train).
2. Tạo `golden_test_set/data.yaml` với `val: images` (đường dẫn tương đối trong thư mục golden) và `names` **đúng thứ tự/đúng tên** 4 class của workspace.

Tính checksum trước (cùng thuật toán `checksum_tree` trong `tools/evaluate_model.py`):

```python
import hashlib, pathlib
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def tree(root):
    root = pathlib.Path(root); d = hashlib.sha256()
    for f in sorted(p for p in root.rglob('*') if p.is_file()):
        d.update(f.relative_to(root).as_posix().encode()); d.update(b'\0')
        d.update(sha(f).encode('ascii')); d.update(b'\n')
    return d.hexdigest()
print(tree(r'D:\test_harness\test_v1\ganoderma\golden_test_set'))
```

Hoặc "mẹo" hợp lệ: gọi `eval_golden_set` với `goldenChecksum: "x"` → lỗi `INVALID_GOLDEN_SET` trả `details.actualChecksum`; dùng chính giá trị đó cho lần gọi thật.

### 6.2 Đổi role sang evaluator

```yaml
- id: mlops-pipeline
  disabled: false
  config:
    runtimeAgentRole: evaluator-agent
```

Restart. Tool phải có `eval_golden_set`, `compare_models`, `query_run_stats`, `generate_report`.

### 6.3 Test

| ID | Bước | Payload | PASS khi |
|---|---|---|---|
| T4.1 | Chặn checksum sai | `eval_golden_set(goldenChecksum="deadbeef", ...)` | `INVALID_GOLDEN_SET` + `actualChecksum` |
| T4.2 | Eval baseline | `eval_golden_set(modelPath="models/base/yolo11n.pt", goldenDataYaml="golden_test_set/data.yaml", goldenChecksum=<đúng>, modelRole="baseline", config={"imgsz":640,"batch":2,"device":"cpu"})` | có `metrics.map50`, `metrics.perClass`, `goldenChecksum` |
| T4.3 | Eval candidate | như T4.2, `modelPath="runs/e2e-01/.../best.pt"`, `modelRole="candidate"` | như trên, **cùng** goldenChecksum |
| T4.4 | Chặn lệch golden | `compare_models(baseline=<T4.2 nhưng sửa checksum>, candidate=<T4.3>)` | `INVALID_GOLDEN_SET` |
| T4.5 | **So sánh** | `compare_models(baseline=<T4.2>, candidate=<T4.3>, className="maturing")` | có `delta.{map50,map50_95,precision,recall}`, `recommendation ∈ {KEEP_BASELINE, PROMOTE_CANDIDATE}`, `productionChanged: false` |
| T4.6 | Ngưỡng recall | đặt `evaluation.minRecallByClass: {maturing: 0.9}` trong `config.yaml`, chạy lại T4.5 **không restart** | `checkedClasses` chứa `maturing` → **đồng thời test Lỗi 3 (cache)** |
| T4.7 | Report | `generate_report(comparison=<T4.5>, evaluation=<T4.3>, destinationDir="reports/e2e-01")` | sinh cả `.json` và `.md`, bất biến (gọi lại ghi version mới, không ghi đè) |
| T4.8 | Không tự promote | sau T4.5/T4.7 | `models/production` **không** bị thay đổi; promote là thao tác tay |
| T4.9 | Stats | `query_run_stats(limit=20)` | trả history + event của run `e2e-01` |

### 6.4 Phát hiện cần xác nhận (không phải test PASS/FAIL)

Đọc `tools/compare_models.py`: **`evaluation.minMap50` trong `config.yaml` không được dùng**. Hàm chỉ kiểm:

- `delta.map50 < 0` → giữ baseline (tức là candidate **không được giảm** mAP50, không phải "phải vượt 0.5").
- `minRecallByClass` → có dùng.

Vậy nếu kỳ vọng "candidate phải đạt `mAP50 >= 0.5` mới được promote" thì hiện **chưa được cài đặt**. T4.5 nên ghi lại `checkedClasses` + `recommendation` thực tế để đối chiếu với kỳ vọng nghiệp vụ. Nếu sai kỳ vọng → mở issue riêng (không phải lỗi hồi quy).

---

## 7. T5 — Regression cho 5 lỗi đã sửa

Chạy được ngay, không cần deps train. **Chạy ngoài sandbox DSH** (xem mục 2.1) — nếu không sẽ thấy 4 `ERROR` teardown giả.

| ID | Lỗi | Cách test | PASS |
|---|---|---|---|
| T5.1 | 1 — export bỏ qua tải | `python tests\python\test_mlops_bugs.py -v` (case `test_export_downloads_when_empty_destination_already_exists`) | PASS |
| T5.2 | 2 — `../train/images` | cùng file, `test_resolve_images_reads_raw_roboflow_split` | PASS, `len == 2` |
| T5.3 | 2 — chặn path ngoài root | `test_resolve_under_root_accepts_roboflow_parent_prefix_but_not_external_absolute_path` | trả `None` cho absolute ngoài root |
| T5.4 | 4 — class subset = warning | `test_subset_is_warning` + `test_ordered_subset_is_warning` | `severity == "warning"` |
| T5.5 | 4 — class lạ / sai thứ tự | `test_unknown_class_is_error` + `test_reordered_subset_is_error` | `CLASS_MAPPING_MISMATCH`/`CLASS_ORDER_MISMATCH`, `severity == "error"` |
| T5.6 | 1 — normalize idempotent | `test_normalize_data_yaml_is_idempotent_and_keeps_original` | `data.yaml.orig` tồn tại, chạy 2 lần kết quả như nhau |
| T5.7 | 3 — cache config | Sửa `pollingIntervalSeconds` rồi gọi `list_workspaces` / tool bất kỳ **không restart** | thấy giá trị mới |
| T5.8 | 5 — health check đọc `.env` | `mlops_onboarding_status` | `configuration.GEMINI_API_KEY == true` **và** bằng `envConfigured.geminiConfigured` |

Bổ sung case âm tính/security:

| ID | Test | PASS khi |
|---|---|---|
| T5.9 | `audit_dataset(datasetPath="../../etc")` | `WORKSPACE_ESCAPE`, không đọc được |
| T5.10 | `export_yolo` vào thư mục có sẵn file | `VERSION_IMMUTABLE` |
| T5.11 | API key trong log/artifact | không xuất hiện chuỗi key (grep `ROBOFLOW_API_KEY` value, `GEMINI_API_KEY` value) |
| T5.12 | `read_tool_artifact` vượt `limit` | bị chặn `limit <= 50`, không trả toàn bộ DB |

---

## 8. Definition of Done

Chỉ coi là E2E **đạt** khi tất cả dưới đây đúng:

- [ ] T0.1–T0.8 PASS
- [ ] T1.4, T1.6, T1.7 PASS (Drive ghi + đọc lại đúng sha)
- [ ] **T2.5 PASS** (`export_yolo` không còn `DATA_YAML_MISSING`)
- [ ] **T2.8 PASS** (`audit_dataset.passed == true`, `splitCounts.train >= 1`)
- [ ] T2.9 không có `GOLDEN_LEAKAGE`
- [ ] T3.6 tạo được `best.pt` thật, T3.7 log đã redact
- [ ] `generate_version` trả `versionId` thật, không phải `"None"` (bug D.5.1)
- [ ] T4.2/T4.3 cùng `goldenChecksum`; T4.5 ra `delta` + `recommendation`
- [ ] T4.6 chứng minh config mới có hiệu lực **không cần restart** (cache đã sửa)
- [ ] T4.8 `models/production` không đổi
- [ ] T5.1–T5.12 PASS
- [ ] Không có secret nào xuất hiện trong output/artifact/log

---

## 9. Chuẩn bị dữ liệu tối thiểu để kết quả có nghĩa

Hiện chỉ có **1 ảnh, 1 box, 1 class** (`maturing`). Train/compare trên đó sẽ chạy được nhưng kết quả vô nghĩa (mAP trên 1 ảnh = 0 hoặc 1, không phản ánh gì). Trước khi tin kết quả T3/T4:

| Yêu cầu | Tối thiểu | Khuyến nghị |
|---|---|---|
| Ảnh/class | 15 | 50–100 |
| Class có mặt | 2 | cả 4 (`primordium, fruiting, maturing, harvest_ready`) |
| Ảnh âm tính (không có bệnh) | 5 | 10–20% dataset |
| Golden set | 10 ảnh, tách khỏi train | 30–50, phủ đủ class |
| Baseline model | 1 `.pt` đã eval | model production gần nhất |

---

## 10. Cleanup / reset sau khi test

```powershell
$ws='D:\test_harness\test_v1\ganoderma'
Remove-Item -Recurse -Force "$ws\datasets\v1"            # hoặc giữ, tuỳ
Remove-Item -Recurse -Force "$ws\runs\e2e-01"
Remove-Item -Recurse -Force "$ws\reports\e2e-01"
Remove-Item -Force "$ws\artifacts\verify-e2e-01.json"
```

- Giữ `.mlops/state.sqlite` để tra event; muốn reset sạch thì xoá cả `.mlops`.
- Trên Roboflow: version đã tạo là **bất biến**, không xoá; dùng version mới cho lần test sau.
- Đổi role về `data-agent` khi xong (`runtimeAgentRole: data-agent` hoặc bỏ key) + restart.

---

## Phụ lục A — Payload mẫu đầy đủ

```jsonc
// T1.2
{"workspaceId":"ganoderma","runId":"e2e-01","source":"images/incoming","stableSeconds":2}

// T1.4
{"workspaceId":"ganoderma","runId":"e2e-01","source":"images/processed/IMG_XXXX.jpg","folderId":"<driveFolderId>"}

// T2.1
{"workspaceId":"ganoderma","runId":"e2e-01","batchId":"e2e-batch-01","imagePaths":["images/processed/IMG_XXXX.jpg"]}

// T2.4
{"workspaceId":"ganoderma","runId":"e2e-01","batchId":"e2e-batch-01",
 "evidencePath":"artifacts/verify-e2e-01.json",
 "settings":{"train":70,"valid":20,"test":10,
   "preprocessing":{"auto-orient":true,"resize":{"width":640,"height":640,"format":"Stretch to"}},
   "augmentation":{}}}

// T2.5
{"workspaceId":"ganoderma","runId":"e2e-01","versionId":"<v>","destination":"datasets/v2"}

// T2.8
{"workspaceId":"ganoderma","runId":"e2e-01","datasetPath":"datasets/v2"}

// T3.6
{"workspaceId":"ganoderma","runId":"e2e-01","datasetPath":"datasets/v2","attempt":0,
 "config":{"modelPath":"models/base/yolo11n.pt","epochs":3,"imgsz":640,"batch":2,"device":"cpu","workers":0}}

// T4.2
{"workspaceId":"ganoderma","runId":"e2e-01",
 "modelPath":"models/base/yolo11n.pt",
 "goldenDataYaml":"golden_test_set/data.yaml",
 "goldenChecksum":"<sha256 cây golden>",
 "modelRole":"baseline",
 "config":{"imgsz":640,"batch":2,"device":"cpu"}}

// T4.5
{"workspaceId":"ganoderma","runId":"e2e-01",
 "baseline":{...kết quả T4.2...},"candidate":{...kết quả T4.3...},"className":"maturing"}

// T4.7
{"workspaceId":"ganoderma","runId":"e2e-01",
 "comparison":{...T4.5...},"evaluation":{...T4.3...},"destinationDir":"reports/e2e-01"}
```

## Phụ lục B — Nơi đọc bằng chứng

| Bằng chứng | Vị trí |
|---|---|
| Run + event + artifact | `.mlops/state.sqlite`; hoặc `query_run_stats`, `read_tool_artifact` |
| Log train | `runs/<runId>/training-stderr.log`, `runs/<runId>/training-process.json` |
| Dataset export | `datasets/v2/` (`data.yaml`, `data.yaml.orig`) |
| Weights/artifact train | `runs/<runId>/.../best.pt`, `artifacts/` |
| Report eval | `reports/<runId>/*.json`, `*.md` |

## Phụ lục C — Ba câu hỏi cần trả lời trước khi ký E2E

1. ~~`compare_models` **không** dùng `minMap50`~~ → **đã rõ**: `ganoderma/AGENTS.md` ghi "Minimum mAP50 reference: 0.5" và "Never recommend promotion when candidate mAP50 decreases below baseline". Nghĩa là 0.5 chỉ là **tham chiếu**, luật chặn là *không được giảm so với baseline* — đúng như code. Không cần sửa.
2. Version Roboflow chỉ chứa subset class → chấp nhận `CLASS_SUBSET` warning, hay buộc mọi version phải đủ 4 class? (Ảnh hưởng T2.8)
3. Promote model lên `models/production` hiện **không có tool** — thao tác tay hay bổ sung tool?

---

## Phụ lục D — Kết quả chạy thật ngày 2026-12-03 (làm mốc so sánh)

### D.1 `export_yolo` — ✅ PASS (T2.5)

```
export_yolo(versionId="1", destination="datasets/v2")
→ SUCCESS, durationMs 9216, artifactRef art_9e5fd345-8c30-4c70-8b57-bce24e97862f
```

Kết quả trên đĩa `datasets/v2/`:

| File | Ghi chú |
|---|---|
| `data.yaml` (261 B) | `train: train/images`, `nc: 1`, `names: [maturing]` — **đã chuẩn hoá** |
| `data.yaml.orig` (311 B) | bản gốc giữ nguyên với `../train/images` |
| `train/images/...jpg` + `train/labels/...txt` | 62.516 B / 44 B |
| `README.dataset.txt`, `README.roboflow.txt` | từ Roboflow |

→ Lỗi 1 (`DATA_YAML_MISSING`) **đã đóng**. Trước khi vá, cùng lệnh này thất bại 3 lần (event 19, 21, 23 trong `.mlops/state.sqlite`).

### D.2 `audit_dataset` trên v2 — ⚠️ FAILED có kiểm soát (không phải lỗi plugin)

```
{"passed": false,
 "splitCounts": {"train": 1},
 "classDistribution": {"maturing": 1},
 "counts": {"missingLabels":0,"corruptImages":0,"invalidLabels":0,
            "splitLeakage":0,"goldenLeakage":0,"findings":2}}
findings:
  CLASS_SUBSET    version covers 1/4 workspace classes; missing=[primordium, fruiting, harvest_ready]   severity=warning
  SPLIT_MISSING   Required split val is missing                                                        severity=error
```

Đọc `tools/audit_dataset.py`: `SPLIT_MISSING` là `error` cho `train`/`val` (`test` được bỏ qua). Version chỉ có **1 ảnh** nên Roboflow chỉ sinh split `train`, không có `val` → `passed:false` là **đúng logic**, và `CLASS_SUBSET` đã là `warning` như bản vá mong đợi.

**Hệ quả cho E2E:** muốn T2.8b PASS phải có version ≥ 3 ảnh với `valid: 20` để Roboflow sinh split `val`. Đây là giới hạn dữ liệu, không phải bug.

### D.3 Bài học khi đọc bằng chứng

`datasets/v1` (23:24) **không phải** do `export_yolo` tạo: `data.yaml` vẫn thô, không có `.orig`, và trong DB không có bản ghi `TOOL_RESULT` nào cho `export_yolo` — chỉ có 3 `TOOL_ERROR`. Khi cần biết một tool đã chạy hay chưa, tra `.mlops/state.sqlite` (`events`, `tool_artifacts`), đừng suy từ file trên đĩa.

### D.4 `export_yolo` — nhánh Lỗi 1 (thư mục rỗng có sẵn) ✅ PASS

Đây là đúng dòng code đã sửa: `if destination.exists(): ... destination.rmdir()`.

```
mkdir datasets\v3        (thư mục rỗng, đã tồn tại)
export_yolo(versionId="2", destination="datasets/v3")
→ SUCCESS, durationMs 10558, artifactRef art_2779a8da-2c3a-47ad-9429-dec1eb25b566
```

Kết quả `datasets/v3/`:

| File | Ghi chú |
|---|---|
| `data.yaml` (261 B) | `train: train/images`, `version: 2` — chuẩn hoá |
| `data.yaml.orig` (311 B) | giữ nguyên `../train/images` |
| `train/images/...jpg`, `train/labels/...txt` | 62.516 B / 44 B |

Không còn thư mục tạm `.v3.*.partial` → nhánh `staging.rename()` sạch.

**Tổng kết 3 nhánh `export_yolo`:**

| Nhánh | Kết quả |
|---|---|
| Destination mới | ✅ SUCCESS (v2) |
| Destination rỗng có sẵn (Lỗi 1) | ✅ SUCCESS (v3) — bản vá hoạt động |
| Destination có dữ liệu | ✅ `VERSION_IMMUTABLE` |

### D.5 Bốn vấn đề mới phát hiện khi chạy E2E (chưa có trong MLOPS-PLUGIN-BUGS.md)

**1. `generate_version` trả `versionId: "None"`** — không dùng được output để export.

```json
{"status":"SUCCESS","versionId":"None","durationMs":5306}
```

Nguyên nhân: `tools/roboflow_manager.py:109`

```python
version_id = getattr(version, "version", None) or getattr(version, "id", None) or _remote_id(version)
```

`project.generate_version(...)` trả **dict**, không phải object → cả 3 nhánh `getattr` đều `None` → chuỗi `"None"`. Đã xác nhận version thật là `2` bằng `project.versions()`. Sửa: `version.get("version") or version.get("id")` khi là dict.

**2. `verify_batch` không hề truy vấn Roboflow.** Đọc `roboflow_manager.py:66-90`: nếu không có `evidencePath` nó trả về `verified: false` kèm lý do "SDK surface does not expose annotation completeness"; nếu có thì nó chỉ **đọc file JSON** do người dùng cung cấp. Vì vậy `verified: true` ở lần chạy này là `"source": "manual_evidence"` — bằng chứng do tôi tạo tay, không phải xác thực từ Roboflow. Tên tool gây hiểu nhầm; E2E phải ghi rõ điều này.

**3. `generate_version` bắt approval mà GUI không có answerer.**

```
Error: Approval is required for dataset-version
```

Cách gỡ (đã dùng, đã khai báo approver là `truongvu-via-chat`):

```powershell
node dist/src/cli.js approve --workspace-root D:\test_harness\test_v1 `
  --workspace ganoderma --run smoke-test-01 --action dataset-version `
  --config-file <file.json> --approver <tên> --ttl-seconds 900
```

File `config-file` phải chứa **đúng** input của tool sau khi adapter bỏ `workspaceId/runId/approvalId` (`adapters/dsh.js:159`), tức chỉ `{batchId, evidencePath, settings}`; hash là SHA-256 của JSON đã sort key. Lệch một trường là `APPROVAL_BINDING_MISMATCH`.

**4. Version 1 biến mất khỏi Roboflow trong lúc đang test.**

- `00:12:57` export từ version 1 thành công.
- `00:20:42` cùng version 1 → `Version number 1 is not found`.
- `project.versions() == []`, `get_version_information() == []`, nhưng `project.splits == {'train': 1}` (ảnh vẫn còn).
- `04:27` tạo version mới → Roboflow cấp **version 2**.

Chưa xác định nguyên nhân (nghi thao tác UI xoá version). Bài học: **luôn ghi lại `versionId` thật từ UI/API**, đừng tin số version do tool trả về (xem vấn đề 1).
