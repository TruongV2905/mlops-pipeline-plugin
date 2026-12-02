from __future__ import annotations

import os
import time
from pathlib import Path

from common import ToolError, guard_path, run, sha256_file

MAX_RETRIES = 3


def dispatch(_request, data):
    action = data["action"]
    service = drive_service()
    if action == "list":
        return list_files(service, data)
    if action == "download":
        return download(service, data)
    if action == "upload":
        return upload(service, data)
    raise ToolError("UNKNOWN_ACTION", f"Unsupported Drive action {action}")


def drive_service():
    try:
        import google.auth
        from googleapiclient.discovery import build
    except ImportError as exc:
        raise ToolError("DEPENDENCY_MISSING", "google-api-python-client and google-auth are required") from exc
    try:
        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/drive"])
        return build("drive", "v3", credentials=credentials, cache_discovery=False)
    except Exception as exc:
        raise ToolError("DRIVE_AUTH_FAILED", "Google Drive credentials could not be initialized", {"error": str(exc)}) from exc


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
