# Báo cáo lỗi — `mlops-pipeline-plugin` v1.0.1

Tài liệu bàn giao để agent khác sửa. Mọi kết luận dưới đây đều từ **thực thi thật** trong workspace `D:\test_harness\test_v1` (workspace `ganoderma`), không phải suy đoán.

| Thông tin | Giá trị |
|---|---|
| Plugin | `mlops-pipeline-plugin` **1.0.1** (`private: true`) |
| Bản đang chạy | `C:\Users\truon\.dsh\profiles\desktop\node_modules\mlops-pipeline-plugin` |
| Node | `v22.19.0` (engines yêu cầu `>=22.5`) |
| Python | `3.12.9`, venv `D:\test_harness\test_v1\.venv` |
| Workspace | `D:\test_harness\test_v1\ganoderma`, mode `cloud`, 4 class: `primordium, fruiting, maturing, harvest_ready` |
| Roboflow | `nguyns-workspace-n5pva` / `my-first-project-gikia` |
| Build | `tsc -p tsconfig.json` → `dist/src/*.js`; test: `scripts/run-tests.mjs` |

**Quy tắc sửa (quan trọng):**

- `tools/*.py` và `scripts/health_check.py` là Python thuần → sửa trực tiếp, có hiệu lực ở lần gọi tool kế tiếp, **không cần build**.
- `dist/src/*.js` là **output biên dịch**. Không sửa `dist`. Sửa `src/*.ts` (repo source) → `pnpm build`/`npm run build` → **restart DSH** (module và cache nằm trong RAM).
- Không nới lỏng guard `relative_to(root)`/`guard_path` khi sửa các lỗi dưới đây — đó là biện pháp chống path traversal, không phải bug.

---

## Bảng tổng hợp

| # | Mức độ | Vị trí | Triệu chứng |
|---|---|---|---|
| 1 | **Cao** | `tools/roboflow_manager.py:115-128` (`export_yolo`) | Luôn `DATA_YAML_MISSING`, thư mục export rỗng |
| 2 | **Cao** | `tools/audit_dataset.py:109-124` (`resolve_images`) | `WORKSPACE_ESCAPE` ×3 và `splitCounts` = 0 với export Roboflow |
| 3 | **Cao** | `src/workspace.ts` (`WorkspaceRegistry.resolve`, `dist/src/workspace.js:67-117`) | Sửa `config.yaml` không có hiệu lực tới khi restart DSH |
| 4 | Trung bình | `tools/audit_dataset.py:30-31` | `CLASS_MAPPING_MISMATCH` fail oan khi version thiếu class |
| 5 | Thấp | `scripts/health_check.py:17-25` + `src/bootstrap.ts` | `configuration: false` dù `.env` đã có key; `localReady` đòi `ultralytics` cho mọi profile |

---

## Lỗi 1 — `export_yolo` luôn thiếu `data.yaml`

### Triệu chứng (thực tế)

```json
{"status":"ERROR","tool":"export_yolo",
 "summary":{"code":"DATA_YAML_MISSING","message":"Roboflow export completed without data.yaml",
            "durationMs":7925}}
```

Xảy ra 3 lần liên tiếp, kể cả khi version Roboflow đã `generating: false, progress: 1, exports: ["yolov11"]`. Thư mục `ganoderma/datasets/v1` tồn tại nhưng **rỗng**.

### Mã hiện tại

```python
def export_yolo(project, data):
    destination = guard_path(data["workspaceRoot"], data["destination"], mutation=True)
    if destination.exists() and any(destination.iterdir()):
        raise ToolError("VERSION_IMMUTABLE", "Export destination already exists and is not empty")
    destination.mkdir(parents=True, exist_ok=True)          # (A)
    version_value = int(data["versionId"]) if str(data["versionId"]).isdigit() else data["versionId"]
    dataset = project.version(version_value).download(
        "yolov11", location=str(destination), overwrite=False)   # (B)
    yaml_path = next(destination.rglob("data.yaml"), None)
```

### Nguyên nhân

SDK Roboflow coi **"thư mục `location` đã tồn tại"** là dấu hiệu dataset đã tải xong và bỏ qua download. Vì `(A)` tạo thư mục trước `(B)`, mọi lần gọi đều short-circuit → không file nào được ghi.

### Cách sửa

```python
def export_yolo(project, data):
    destination = guard_path(data["workspaceRoot"], data["destination"], mutation=True)
    if destination.exists() and any(destination.iterdir()):
        raise ToolError("VERSION_IMMUTABLE", "Export destination already exists and is not empty")
    if destination.exists():
        destination.rmdir()                     # bỏ dir rỗng, để SDK thật sự tải
    destination.parent.mkdir(parents=True, exist_ok=True)
    version_value = int(data["versionId"]) if str(data["versionId"]).isdigit() else data["versionId"]
    try:
        dataset = project.version(version_value).download(
            "yolov11", location=str(destination), overwrite=True)
    except Exception as exc:
        raise ToolError("ROBOFLOW_EXPORT_FAILED", "Roboflow YOLO export failed", {"error": str(exc)}) from exc
    yaml_path = normalize_data_yaml(destination)      # xem Lỗi 2
    return {
        "source": "roboflow-python-sdk",
        "versionId": str(data["versionId"]),
        "exportPath": str(destination),
        "dataYaml": str(yaml_path),
        "datasetLocation": str(getattr(dataset, "location", destination)),
    }
```

**Tuỳ chọn khuyến nghị (vẫn nên làm):** tải vào thư mục staging `destination.with_name(destination.name + ".partial")` rồi `rename` khi thành công, để một lần tải hỏng không để lại đích "đã tồn tại nhưng dở" — `VERSION_IMMUTABLE` chỉ chặn lúc bắt đầu chứ không phát hiện tải hỏng giữa chừng.

### Kiểm chứng

```powershell
Remove-Item -Recurse -Force D:\test_harness\test_v1\ganoderma\datasets\v1
# gọi tool export_yolo(workspaceId="ganoderma", runId="smoke-test-01",
#                     versionId="1", destination="datasets/v1")
# Kỳ vọng: SUCCESS, có data.yaml, không còn DATA_YAML_MISSING
```

---

## Lỗi 2 — `WORKSPACE_ESCAPE` với `data.yaml` do Roboflow sinh

### Triệu chứng (thực tế)

```json
{"status":"FAILED","tool":"audit_dataset",
 "summary":{"passed":false,
   "splitCounts":{"train":0,"val":0,"test":0},
   "classDistribution":{"maturing":0},
   "counts":{"missingLabels":0,"corruptImages":0,"invalidLabels":0,
             "splitLeakage":0,"goldenLeakage":0,"findings":4},
   "sampleFindings":[
     {"code":"CLASS_MAPPING_MISMATCH","message":"data.yaml classes ['maturing'] do not match workspace classes [...]"},
     {"code":"WORKSPACE_ESCAPE","message":"Dataset split escapes the dataset root","split":"train"},
     {"code":"WORKSPACE_ESCAPE","message":"Dataset split escapes the dataset root","split":"val"},
     {"code":"WORKSPACE_ESCAPE","message":"Dataset split escapes the dataset root","split":"test"}]}}
```

Trong khi đó file thật **có tồn tại**:

```
datasets/v1/data.yaml
datasets/v1/train/images/IMG_6010-d19d0582b3b5_jpg.rf.06eab481ebff3506854391ba1a8cc16d.jpg
datasets/v1/train/labels/IMG_6010-d19d0582b3b5_jpg.rf.06eab481ebff3506854391ba1a8cc16d.txt
```

### Nguyên nhân

`data.yaml` do Roboflow sinh dùng đường dẫn tương đối kiểu "song song":

```yaml
train: ../train/images
val: ../valid/images
test: ../test/images
nc: 1
names: ['maturing']
```

`resolve_images` resolve `root / "../train/images"` → ra ngoài `root` → `WORKSPACE_ESCAPE`, và `splitCounts` về 0. Đây là định dạng chuẩn của Roboflow (yaml đặt trong thư mục con của cấu trúc `train/valid/test`), nên plugin phải chấp nhận.

### Cách sửa

Tách hàm resolve dùng chung, đặt trong `tools/common.py` để cả `audit_dataset.py` và `roboflow_manager.py` import:

```python
def resolve_under_root(root: Path, raw: str) -> Path | None:
    """Thử root/raw; nếu thoát root thì bỏ các '..' ở đầu rồi thử lại.
    Trả None nếu không tồn tại hoặc vẫn thoát root."""
    root_resolved = root.resolve()
    candidates = [raw]
    stripped = Path(raw)
    while stripped.parts and stripped.parts[0] in ("..", "."):
        stripped = Path(*stripped.parts[1:])
    if str(stripped) != raw:
        candidates.append(str(stripped))
    for candidate in candidates:
        try:
            target = (Path(candidate).resolve() if Path(candidate).is_absolute()
                      else (root / candidate).resolve())
            target.relative_to(root_resolved)      # GIỮ guard: phải nằm trong root
        except (ValueError, OSError):
            continue
        if target.exists():
            return target
    return None
```

Thay `resolve_images` (`audit_dataset.py:109-124`):

```python
def resolve_images(root: Path, value) -> list[Path]:
    values = value if isinstance(value, list) else [value]
    output = []
    for raw in values:
        if not isinstance(raw, str):
            raise ToolError("SPLIT_INVALID", "Split path must be a string")
        target = resolve_under_root(root, raw)
        if target is None:
            raise ToolError("SPLIT_PATH_MISSING", f"Split path does not exist: {raw}")
        if target.is_file() and target.suffix.casefold() == ".txt":
            for line in target.read_text(encoding="utf-8-sig").splitlines():
                item = resolve_under_root(root, line.strip())
                if item and item.is_file():
                    output.append(item)
        elif target.is_dir():
            output.extend(item for item in target.rglob("*")
                          if item.is_file() and item.suffix.casefold() in IMAGE_EXTENSIONS)
        else:
            raise ToolError("SPLIT_PATH_MISSING", f"Split path does not exist: {raw}")
    return sorted(set(output))
```

**Bắt buộc kèm theo — chuẩn hoá `data.yaml` sau khi tải**, nếu không Ultralytics cũng resolve `../` từ thư mục chứa yaml và train sẽ hỏng:

```python
def normalize_data_yaml(root: Path) -> Path:
    import yaml
    yaml_path = next(root.rglob("data.yaml"), None)
    if yaml_path is None:
        raise ToolError("DATA_YAML_MISSING", "Roboflow export completed without data.yaml")
    config = yaml.safe_load(yaml_path.read_text(encoding="utf-8")) or {}
    changed = False
    for split in ("train", "val", "test"):
        if split not in config:
            continue
        was_list = isinstance(config[split], list)
        raws = config[split] if was_list else [config[split]]
        fixed = []
        for raw in raws:
            if not isinstance(raw, str):
                fixed.append(raw)
                continue
            target = resolve_under_root(root, raw)
            if target is None:
                changed = True                     # split không có trong bản tải → bỏ
                continue
            rel = target.relative_to(root.resolve()).as_posix()
            changed = changed or rel != raw
            fixed.append(rel)
        if fixed:
            config[split] = fixed if was_list else fixed[0]
        else:
            del config[split]
            changed = True
    if changed:
        yaml_path.with_suffix(".yaml.orig").write_text(
            yaml_path.read_text(encoding="utf-8"), encoding="utf-8")
        yaml_path.write_text(yaml.safe_dump(config, sort_keys=False, allow_unicode=True),
                             encoding="utf-8")
    return yaml_path
```

### Kiểm chứng

Chạy `audit_dataset(datasetPath="datasets/v1")` trên export Roboflow **thô** (chưa sửa tay):

- `splitCounts.train` phải `>= 1` (bằng số ảnh thật).
- Không còn `WORKSPACE_ESCAPE`.
- `data.yaml` sau chuẩn hoá: `train: train/images`, không còn key `val`/`test` nếu thư mục không tồn tại.
- File gốc giữ ở `data.yaml.orig`.

---

## Lỗi 3 — Cache `config.yaml` không bao giờ hết hạn (phải restart DSH)

### Triệu chứng (thực tế)

Sau khi thêm `roboflow.workspaceId`/`projectId` vào `config.yaml` và xác nhận `mlops_onboarding_status` trả `valid: true, mode: "cloud"`, gọi tool vẫn lỗi cũ:

```json
{"status":"ERROR","tool":"roboflow_upload",
 "summary":{"code":"ROBOFLOW_CONFIG_MISSING",
            "message":"Roboflow workspaceId/projectId are required in workspace config",
            "uploadedCount":0,"failureCount":0}}
```

Gọi lại lần 2 vẫn **y hệt**, sau khi restart DSH thì `roboflow_upload` thành công (`uploadedCount: 1, failureCount: 0`). Một tiến trình Node mới đọc cùng file thì thấy config đúng:

```json
{"mode":"cloud","drive":{"folderId":"..."},
 "roboflow":{"workspaceId":"...","projectId":"..."},
 "cloudValidation":true}
```

### Nguyên nhân

`WorkspaceRegistry` (`src/workspace.ts` → `dist/src/workspace.js:56-117`) cache theo `workspaceId` và không kiểm tra file có thay đổi:

```js
cache = new Map();

async resolve(workspaceId, refresh = false) {
    validateWorkspaceId(workspaceId);
    if (!refresh) {
        const cached = this.cache.get(workspaceId);
        if (cached) return cached;        // ← không xét mtime/size/hash
    }
    ...
    this.cache.set(workspaceId, result);
    return result;
}
```

`bootstrap.js:197` gọi `registry.resolve(entry.name, true)` nên `mlops_onboarding_status` luôn đúng; còn `registry.js:70` (đường chạy tool) dùng `workspaces.guard(...)` → `resolve()` không refresh → dùng config cũ trong RAM.

### Cách sửa

```js
async resolve(workspaceId, refresh = false) {
    validateWorkspaceId(workspaceId);
    const cached = this.cache.get(workspaceId);
    if (cached && !refresh && (await this.#isFresh(cached))) return cached;
    // ... phần đọc config/dir-check giữ nguyên ...
    const result = { id: workspaceId, root: guarded.absolutePath, config, agentsFile,
                     configMtimeMs: info.mtimeMs, configSize: info.size };
    this.cache.set(workspaceId, result);
    return result;
}

async #isFresh(cached) {
    try {
        const info = await stat(path.join(cached.root, "config.yaml"));
        return info.mtimeMs === cached.configMtimeMs && info.size === cached.configSize;
    } catch {
        return false;            // file mất/không đọc được → nạp lại để báo lỗi rõ ràng
    }
}
```

Ghi chú:

- Cần `import { stat } from "node:fs/promises"` (đã có sẵn trong file nếu dùng `stat` cho dir check — kiểm tra lại).
- Nếu cần chính xác tuyệt đối (mtime trùng khi ghi nhanh): dùng `sha256(readFile(configPath))`; file ~1 KB nên chi phí không đáng kể. Khi đó bỏ `configMtimeMs/configSize`, lưu `configHash`.
- Đừng xoá cache hoàn toàn mỗi lần resolve — sẽ đọc lại toàn bộ cây thư mục mỗi tool call.

### Kiểm chứng

1. Đang chạy, sửa `pollingIntervalSeconds` trong `config.yaml`.
2. Gọi một tool đọc config ngay (không restart) → phải thấy giá trị mới.
3. Thêm test: ghi file, `touch` (đổi mtime), gọi `resolve()` → config mới; nếu không đổi gì → vẫn trả object cache (so sánh `===`).

---

## Lỗi 4 — `CLASS_MAPPING_MISMATCH` fail oan khi version thiếu class

### Bối cảnh nghiệp vụ

Một version Roboflow được tạo từ **tập con** ảnh đã gán nhãn, nên **không** nhất thiết chứa đủ 4 class. Ví dụ thực tế: version 1 chỉ có `names: ['maturing']`, `nc: 1`, 1 ảnh, 1 box (`0 0.45390625 0.7953125 0.60390625 0.29296875`).

### Nguyên nhân

`audit_dataset.py:30-31` so sánh **bằng nhau tuyệt đối**:

```python
if classes != expected:
    findings.append(issue("CLASS_MAPPING_MISMATCH", ...))
```

Và `passed = not findings` (dòng 85) nên mọi cảnh báo đều thành fail cứng.

### Cách sửa

```python
def compare_classes(dataset_classes, expected):
    if dataset_classes == expected:
        return []
    unknown = [name for name in dataset_classes if name not in expected]
    if unknown:
        return [issue("CLASS_MAPPING_MISMATCH",
                      f"dataset has classes not present in workspace: {unknown}")]
    positions = [expected.index(name) for name in dataset_classes]
    if positions != sorted(positions):
        return [issue("CLASS_ORDER_MISMATCH",
                      f"class order {dataset_classes} conflicts with workspace {expected}")]
    missing = [c for c in expected if c not in dataset_classes]
    return [issue("CLASS_SUBSET",
                  f"version covers {len(dataset_classes)}/{len(expected)} workspace classes; missing={missing}",
                  severity="warning")]
```

Thay dòng 30-31 bằng `findings.extend(compare_classes(classes, expected))`.

Thêm mô hình severity thống nhất:

```python
def issue(code, message, severity="error", **extra):
    return {"code": code, "message": message, "severity": severity, **extra}

...
warnings = [f for f in findings if f.get("severity") == "warning"]
errors = [f for f in findings if f.get("severity") != "warning"]
return {..., "passed": not errors, "findings": findings, "warnings": warnings}
```

Đề xuất hạ `CLASS_UNDERREPRESENTED` (dòng 83) xuống `severity="warning"`: với dataset vài ảnh thì luôn thiếu, không nên chặn; `minSamplesPerClass` nên được kiểm ở **bước trước khi train**, không phải khi audit dữ liệu thô.

### Kiểm chứng

| Input | Kỳ vọng |
|---|---|
| `["maturing"]` vs 4 class workspace | `passed: true`, có `CLASS_SUBSET` trong `warnings` |
| `["maturing","unknown"]` | `passed: false`, `CLASS_MAPPING_MISMATCH` (error) |
| `["fruiting","maturing"]` vs thứ tự workspace `[primordium,fruiting,maturing,harvest_ready]` | warning (thứ tự con giữ nguyên) |
| `["maturing","fruiting"]` | `CLASS_ORDER_MISMATCH` (error) |

---

## Lỗi 5 — Health check báo sai "chưa cấu hình"; `localReady` đòi `ultralytics`

### Triệu chứng (thực tế)

Cùng một thời điểm, `mlops_onboarding_status` trả hai nguồn mâu thuẫn:

```json
{
  "healthCheck": {
    "configuration": {"GEMINI_API_KEY": false, "ROBOFLOW_API_KEY": false,
                      "GOOGLE_APPLICATION_CREDENTIALS": false},
    "geminiModelConfigured": false,
    "localReady": false
  },
  "workspaces": [{
    "envConfigured": {"hasEnvFile": true, "geminiConfigured": true,
                      "roboflowConfigured": true, "driveCredentialsConfigured": true}
  }]
}
```

`.env` thật có đủ 4 biến (`GEMINI_API_KEY`, `GEMINI_MODEL=gemini-2.5-flash`, `ROBOFLOW_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`), và tool chạy thật (Drive, Roboflow) đều xác thực thành công.

### Nguyên nhân

`scripts/health_check.py:17-18` chỉ đọc `os.environ`, nhưng key nằm trong `.env` và được plugin merge lúc **chạy job** (`index.js:33-34`, `registry.js:70-71`), không phải lúc probe. Hai nguồn sự thật khác nhau.

Thêm nữa `health_check.py:25` đòi `ultralytics` cho `localReady` bất kể profile:

```python
report["localReady"] = report["supportedPython"] and all(
    report["modules"][name] for name in ("PIL", "ultralytics", "psutil", "yaml"))
```

### Cách sửa (chọn **một** trong hai, đừng làm cả hai)

**Phương án A — truyền env file vào health check:**

```python
import argparse
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--env-file", default=None)
parser.add_argument("--profile", choices=("core", "full"), default="full")
args = parser.parse_args()
if args.env_file:
    for line in Path(args.env_file).read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if key not in os.environ:
            os.environ[key] = value.strip().strip('"').strip("'")
```

Rồi trong `src/bootstrap.ts` (`probePython`), truyền `--env-file` (env path của workspace) khi spawn.

**Phương án B (ít xâm lấn hơn) — spawn với env đã merge:**

```ts
const hc = spawnSync(executable, [healthScript], {
    env: { ...process.env, ...rootEnv, ...workspaceEnv },
    encoding: 'utf8', shell: false, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
});
```

kèm sửa `localReady` theo profile:

```python
required = ("PIL", "psutil", "yaml") if args.profile == "core" else ("PIL", "ultralytics", "psutil", "yaml")
report["localReady"] = report["supportedPython"] and all(report["modules"][n] for n in required)
report["profile"] = args.profile
```

Nếu không muốn đổi CLI của script, có thể bỏ hẳn `localReady` khỏi health check và để `bootstrap.js:280 hasRequiredProfileModules(healthCheck, profile)` quyết định — hàm đó đã tồn tại và đã đúng profile.

### Kiểm chứng

- `mlops_onboarding_status` phải cho `configuration.GEMINI_API_KEY: true` khi `.env` có key.
- `envConfigured.geminiConfigured` và `healthCheck.configuration.GEMINI_API_KEY` phải **cùng giá trị**.
- Với profile `core`: `localReady: true` dù thiếu `ultralytics`; với `full`: `false`.

---

## Yêu cầu test đi kèm (bắt buộc cho PR)

**Python (`tools/`, pytest):**

1. `resolve_under_root`: `../train/images` trong cấu trúc Roboflow → trả đúng thư mục; đường dẫn tuyệt đối ra ngoài root → `None`.
2. `resolve_images`: yaml Roboflow thô → `len(images) == số ảnh thật`.
3. `normalize_data_yaml`: tạo `train/val/test` và yaml kiểu `../`; sau hàm này path phải trong-root, `data.yaml.orig` tồn tại, chạy 2 lần không đổi kết quả (idempotent).
4. `compare_classes`: 4 case ở bảng Lỗi 4.
5. `issue()` mặc định `severity="error"`; `passed` chỉ phụ thuộc error.

**JS (`dist/tests` hoặc `node --test`):**

6. `WorkspaceRegistry.resolve` trả cache khi file không đổi; trả config mới sau khi ghi đè `config.yaml`.
7. `export_yolo` với thư mục đích rỗng tồn tại sẵn → vẫn tải (mock SDK, assert `download` được gọi với location không tồn tại/overwrite true).

---

## Ghi chú thiết kế (không bắt buộc nhưng nên)

1. **Một nguồn sự thật cho env.** Hiện có 3 chỗ đọc `.env`: `bootstrap.js:184`, `index.js:33`, `registry.js:71`, cộng `health_check.py` đọc `os.environ`. Nên gom thành một hàm `loadWorkspaceEnvironment(workspace)` và dùng ở mọi nơi, kể cả truyền vào health check.
2. **`severity` cho mọi finding** thay vì `passed = not findings` — audit dữ liệu thô luôn có cảnh báo, cần phân biệt "không dùng được" và "cần xem lại".
3. **Không bao giờ `mkdir` thư mục đích trước khi gọi SDK tải.** Nguyên tắc chung: tải vào staging → verify → atomic rename.
4. **`VERSION_IMMUTABLE` nên kiểm bằng hash/thư mục con**, không chỉ "tồn tại và rỗng".

---

## Phụ lục — log tái hiện (rút gọn)

```
# 1. Upload ảnh
roboflow_upload(ganoderma, smoke-test-01, batchId=smoke-batch-01,
                imagePaths=["images/processed/IMG_6010-d19d0582b3b5.jpg"])
→ {"status":"SUCCESS","summary":{"uploadedCount":1,"failureCount":0}}

# 2. Tạo version (SDK, settings bắt buộc có augmentation + preprocessing)
POST settings = {augmentation:{}, preprocessing:{"auto-orient":true,
                 resize:{width:640,height:640,format:"Stretch to"}},
                 train:70,valid:20,test:10}
→ "Dataset version generation initialized for new version 1."
→ version 1: generating=false, progress=1, images=1, splits={train:1}, exports=["yolov11"]

# 3. export_yolo qua tool (3 lần)
→ DATA_YAML_MISSING  (durationMs 7925, 3196, 3456)

# 4. Tải trực tiếp bằng SDK, overwrite=True → OK
→ 5 file: data.yaml, README.dataset.txt, README.roboflow.txt,
          train/images/...jpg (62516 B), train/labels/...txt (44 B)

# 5. audit_dataset
→ FAILED: CLASS_MAPPING_MISMATCH + WORKSPACE_ESCAPE ×3; splitCounts toàn 0

# 6. roboflow_upload trước/sau restart DSH
→ trước: ROBOFLOW_CONFIG_MISSING (2 lần, giống hệt nhau)
→ sau:   SUCCESS
```
