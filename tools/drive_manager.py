from __future__ import annotations

import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file

MAX_RETRIES = 3
MAX_BATCH_ITEMS = 256
MAX_CONCURRENCY = 16
DEFAULT_CONCURRENCY = 8


def dispatch(_request, data):
    action = data["action"]
    if action == "list":
        return list_files(drive_service(), data)
    if action == "download":
        batch_mode = "fileIds" in data or "destinations" in data
        single_mode = "fileId" in data or "destination" in data
        if batch_mode and single_mode:
            raise ToolError("DRIVE_INPUT_INVALID", "Use either single-file or batch download fields, not both")
        if batch_mode:
            return download_batch(data)
        if "fileId" not in data or "destination" not in data:
            raise ToolError("DRIVE_INPUT_INVALID", "Single download requires fileId and destination")
        return download(drive_service(), data)
    if action == "upload":
        if "sources" in data and "source" in data:
            raise ToolError("DRIVE_INPUT_INVALID", "Use either source or sources, not both")
        if "sources" in data:
            return upload_batch(data)
        if "source" not in data:
            raise ToolError("DRIVE_INPUT_INVALID", "Single upload requires source")
        return upload(drive_service(), data)
    raise ToolError("UNKNOWN_ACTION", f"Unsupported Drive action {action}")


def drive_credentials():
    try:
        import google.auth
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "google-auth is required") from exc
    try:
        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/drive"])
        return credentials
    except Exception as exc:
        raise ToolError("DRIVE_AUTH_FAILED", "Google Drive credentials could not be initialized", {"error": str(exc)}) from exc


def drive_service(credentials=None):
    try:
        from googleapiclient.discovery import build
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "google-api-python-client is required") from exc
    try:
        return build("drive", "v3", credentials=credentials if credentials is not None else drive_credentials(), cache_discovery=False)
    except ToolError:
        raise
    except Exception as exc:
        raise ToolError("DRIVE_AUTH_FAILED", "Google Drive service could not be initialized", {"error": str(exc)}) from exc


def list_files(service, data):
    folder_id = data["folderId"]
    kwargs = {
        "q": f"'{folder_id}' in parents and trashed=false",
        "fields": "nextPageToken,files(id,name,mimeType,md5Checksum,size,modifiedTime)",
        "pageSize": 100,
    }
    if data.get("pageToken"):
        kwargs["pageToken"] = data["pageToken"]
    response = retry(lambda: service.files().list(**kwargs).execute())
    files = [{"fileId": item["id"], "name": item["name"], "mimeType": item.get("mimeType"), "checksum": item.get("md5Checksum"), "size": item.get("size"), "modifiedTime": item.get("modifiedTime")} for item in response.get("files", [])]
    return {"source": "google-drive-api", "files": files, "nextPageToken": response.get("nextPageToken")}


def download(service, data):
    try:
        from googleapiclient.http import MediaIoBaseDownload
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "google-api-python-client is required") from exc
    destination = guard_path(data["workspaceRoot"], data["destination"], mutation=True)
    destination.parent.mkdir(parents=True, exist_ok=True)
    temp = destination.with_suffix(destination.suffix + ".part")
    try:
        request = service.files().get_media(fileId=data["fileId"])
        with temp.open("wb") as stream:
            downloader = MediaIoBaseDownload(stream, request, chunksize=8 * 1024 * 1024)
            done = False
            while not done:
                _, done = downloader.next_chunk(num_retries=MAX_RETRIES)
        os.replace(temp, destination)
    except Exception as exc:
        temp.unlink(missing_ok=True)
        raise ToolError("DRIVE_DOWNLOAD_FAILED", "Drive download failed", {"error": str(exc)}) from exc
    return {"source": "google-drive-api", "fileId": data["fileId"], "localPath": str(destination), "sha256": sha256_file(destination)}


def upload(service, data):
    try:
        from googleapiclient.http import MediaFileUpload
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "google-api-python-client is required") from exc
    source = guard_path(data["workspaceRoot"], data["source"])
    if not source.is_file():
        raise ToolError("FILE_NOT_FOUND", "Drive upload source does not exist")
    media = MediaFileUpload(str(source), resumable=True)
    try:
        response = retry(lambda: service.files().create(body={"name": source.name, "parents": [data["folderId"]]}, media_body=media, fields="id,md5Checksum,size").execute())
    except Exception as exc:
        raise ToolError("DRIVE_UPLOAD_FAILED", "Drive upload failed", {"error": str(exc)}) from exc
    return {"source": "google-drive-api", "fileId": response["id"], "localPath": str(source), "sha256": sha256_file(source), "remoteChecksum": response.get("md5Checksum")}


def download_batch(data, service_factory=None, worker=None):
    file_ids = data.get("fileIds")
    destinations = data.get("destinations")
    if not isinstance(file_ids, list) or not isinstance(destinations, list) or not file_ids:
        raise ToolError("DRIVE_BATCH_INVALID", "fileIds and destinations must be non-empty arrays")
    if len(file_ids) != len(destinations):
        raise ToolError("DRIVE_BATCH_INVALID", "fileIds and destinations must contain the same number of items")
    if not all(isinstance(item, str) and item for item in file_ids) or not all(isinstance(item, str) and item for item in destinations):
        raise ToolError("DRIVE_BATCH_INVALID", "Every fileId and destination must be a non-empty string")
    if len(set(destinations)) != len(destinations):
        raise ToolError("DRIVE_BATCH_INVALID", "Batch download destinations must be unique")
    items = [{"fileId": file_id, "destination": destination} for file_id, destination in zip(file_ids, destinations)]
    return execute_batch("download", data, items, service_factory, worker or download)


def upload_batch(data, service_factory=None, worker=None):
    sources = data.get("sources")
    folder_id = data.get("folderId")
    if not isinstance(sources, list) or not sources:
        raise ToolError("DRIVE_BATCH_INVALID", "sources must be a non-empty array")
    if not isinstance(folder_id, str) or not folder_id:
        raise ToolError("DRIVE_BATCH_INVALID", "folderId must be a non-empty string")
    if not all(isinstance(item, str) and item for item in sources):
        raise ToolError("DRIVE_BATCH_INVALID", "Every upload source must be a non-empty string")
    if len(set(sources)) != len(sources):
        raise ToolError("DRIVE_BATCH_INVALID", "Batch upload sources must be unique")
    items = [{"source": source, "folderId": folder_id} for source in sources]
    return execute_batch("upload", data, items, service_factory, worker or upload)


def execute_batch(operation, data, items, service_factory, worker):
    if len(items) > MAX_BATCH_ITEMS:
        raise ToolError("DRIVE_BATCH_TOO_LARGE", f"Drive batch is limited to {MAX_BATCH_ITEMS} files")
    concurrency = data.get("concurrency", DEFAULT_CONCURRENCY)
    if isinstance(concurrency, bool) or not isinstance(concurrency, int) or not 1 <= concurrency <= MAX_CONCURRENCY:
        raise ToolError("DRIVE_BATCH_INVALID", f"concurrency must be an integer from 1 to {MAX_CONCURRENCY}")
    workers = min(concurrency, len(items))
    get_service = thread_local_service_factory(service_factory or authenticated_service_factory())
    results = [None] * len(items)
    failures = []
    started = time.monotonic()

    def invoke(index, item):
        payload = {**data, **item}
        payload.pop("fileIds", None)
        payload.pop("destinations", None)
        payload.pop("sources", None)
        payload.pop("concurrency", None)
        return index, worker(get_service(), payload)

    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix=f"drive-{operation}") as executor:
        futures = {executor.submit(invoke, index, item): (index, item) for index, item in enumerate(items)}
        for future in as_completed(futures):
            index, item = futures[future]
            try:
                _, result = future.result()
                results[index] = result
            except Exception as exc:
                failure = {"index": index, **item}
                if isinstance(exc, ToolError):
                    failure.update({"code": exc.code, "message": str(exc)})
                else:
                    failure.update({"code": f"DRIVE_{operation.upper()}_FAILED", "message": str(exc)})
                failures.append(failure)

    completed = [item for item in results if item is not None]
    failures.sort(key=lambda item: item["index"])
    return {
        "source": "google-drive-api",
        "mode": "batch",
        "operation": operation,
        "totalCount": len(items),
        "succeededCount": len(completed),
        "failureCount": len(failures),
        "complete": not failures,
        "concurrency": workers,
        "durationMs": round((time.monotonic() - started) * 1000),
        "results": results,
        "failures": failures,
    }


def authenticated_service_factory():
    credentials = drive_credentials()
    return lambda: drive_service(credentials)


def thread_local_service_factory(factory):
    local = threading.local()

    def get_service():
        if not hasattr(local, "service"):
            local.service = factory()
        return local.service

    return get_service


def retry(operation):
    last = None
    for attempt in range(MAX_RETRIES + 1):
        try:
            return operation()
        except Exception as exc:
            last = exc
            status = getattr(getattr(exc, "resp", None), "status", None)
            if attempt >= MAX_RETRIES or (status is not None and status < 500 and status != 429):
                raise
            time.sleep(2**attempt)
    raise last


if __name__ == "__main__":
    run(dispatch)
