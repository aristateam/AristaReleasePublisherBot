import json
import os
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse

import requests
from requests_toolbelt.multipart.encoder import MultipartEncoder

TELEGRAM_API = "https://api.telegram.org"
MAX_FILE_SIZE = 50 * 1024 * 1024
ALLOWED_GITHUB_HOSTS = {
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
    "githubusercontent.com",
    "raw.githubusercontent.com",
}


def required_env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Required environment variable is missing: {name}")
    return value


def internal_request(path, payload):
    base = required_env("WORKER_URL").rstrip("/")
    secret = required_env("INTERNAL_SECRET")
    response = requests.post(
        base + path,
        json=payload,
        headers={"X-Internal-Secret": secret},
        timeout=(20, 60),
    )
    response.raise_for_status()
    data = response.json()
    if not data.get("ok"):
        raise RuntimeError(data.get("error", "Worker internal API rejected the request"))
    return data


def download_asset(file_info, destination):
    url = file_info["url"]
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != "github.com" or "/releases/download/" not in parsed.path:
        raise RuntimeError("Only direct HTTPS GitHub Release asset links are accepted")

    headers = {"Accept": "application/octet-stream"}
    token = os.environ.get("GH_RELEASE_TOKEN", "").strip()
    if token:
        headers["Authorization"] = "Bearer " + token

    with requests.get(url, headers=headers, stream=True, allow_redirects=True, timeout=(30, 180)) as response:
        response.raise_for_status()
        final_host = urlparse(response.url).hostname
        if final_host not in ALLOWED_GITHUB_HOSTS:
            raise RuntimeError("GitHub asset redirected to an untrusted host")

        declared_size = int(response.headers.get("Content-Length", "0") or "0")
        if declared_size > MAX_FILE_SIZE:
            raise RuntimeError(f"{file_info['filename']} exceeds Telegram's 50 MB file limit")

        total = 0
        with destination.open("wb") as output:
            for chunk in response.iter_content(chunk_size=1024 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_FILE_SIZE:
                    raise RuntimeError(f"{file_info['filename']} exceeds Telegram's 50 MB file limit")
                output.write(chunk)

        if total == 0:
            raise RuntimeError(f"Downloaded file is empty: {file_info['filename']}")


def telegram_upload(files, paths):
    token = required_env("BOT_TOKEN")
    channel_id = required_env("CHANNEL_ID")
    if len(files) == 1:
        handle = paths[0].open("rb")
        try:
            fields = {
                "chat_id": str(channel_id),
                "caption": (files[0].get("caption", "") + "\n======")[:1024],
                "parse_mode": "HTML",
                "document": (
                    files[0]["filename"],
                    handle,
                    "application/vnd.android.package-archive",
                ),
            }
            encoder = MultipartEncoder(fields=fields)
            response = requests.post(
                f"{TELEGRAM_API}/bot{token}/sendDocument",
                data=encoder,
                headers={"Content-Type": encoder.content_type},
                timeout=(30, 300),
            )
        finally:
            handle.close()
    else:
        media = [
            {
                "type": "document",
                "media": f"attach://file{index}",
                "caption": (file_info.get("caption", "") + "\n======")[:1024],
                "parse_mode": "HTML",
            }
            for index, file_info in enumerate(files)
        ]
        fields = {
            "chat_id": str(channel_id),
            "media": json.dumps(media, ensure_ascii=False),
        }
        opened = []
        try:
            for index, (file_info, path) in enumerate(zip(files, paths)):
                handle = path.open("rb")
                opened.append(handle)
                fields[f"file{index}"] = (
                    file_info["filename"],
                    handle,
                    "application/vnd.android.package-archive",
                )
            encoder = MultipartEncoder(fields=fields)
            response = requests.post(
                f"{TELEGRAM_API}/bot{token}/sendMediaGroup",
                data=encoder,
                headers={"Content-Type": encoder.content_type},
                timeout=(30, 300),
            )
        finally:
            for handle in opened:
                handle.close()

    response.raise_for_status()
    result = response.json()
    if not result.get("ok"):
        raise RuntimeError("Telegram API error: " + str(result.get("description", "unknown error")))
    return result



def telegram_send_footer():
    token = required_env("BOT_TOKEN")
    channel_id = required_env("CHANNEL_ID")
    text = (
        "<blockquote>@aristapanel</blockquote>\n"
        "======\n"
        '<blockquote><a href="https://github.com/aristateam/AristaVpn_Android">گیتهاب پروژه</a></blockquote>'
    )
    response = requests.post(
        f"{TELEGRAM_API}/bot{token}/sendMessage",
        json={
            "chat_id": str(channel_id),
            "text": text,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        },
        timeout=(30, 60),
    )
    response.raise_for_status()
    result = response.json()
    if not result.get("ok"):
        raise RuntimeError("Telegram footer error: " + str(result.get("description", "unknown error")))
    return result


def main():
    admin_id = required_env("ADMIN_ID")
    operation_id = required_env("OPERATION_ID")
    payload = {"adminId": admin_id, "operationId": operation_id}
    session_data = internal_request("/internal/session", payload)
    session = session_data["session"]
    files = session["files"]
    cursor = int(session.get("cursor", 0))

    if cursor < 0 or cursor > len(files):
        raise RuntimeError("Invalid saved publication cursor")

    while cursor < len(files):
        batch = files[cursor:cursor + 10]
        with tempfile.TemporaryDirectory(prefix="arista-release-") as temp_dir:
            paths = []
            for index, file_info in enumerate(batch):
                filename = re.sub(r'[\\/\r\n"]', "_", file_info.get("filename") or f"file-{cursor + index}.apk")
                destination = Path(temp_dir) / f"{index}-{filename[:160]}"
                download_asset(file_info, destination)
                paths.append(destination)

            telegram_upload(batch, paths)

        cursor += len(batch)
        internal_request("/internal/progress", {**payload, "cursor": cursor})
        print(f"Published batch successfully. Progress: {cursor}/{len(files)}")

    telegram_send_footer()
    internal_request("/internal/complete", payload)
    print("Release publication completed; temporary KV session was deleted.")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Publication failed: {error}", file=sys.stderr)
        admin_id = os.environ.get("ADMIN_ID", "").strip()
        operation_id = os.environ.get("OPERATION_ID", "").strip()
        if admin_id and operation_id:
            try:
                internal_request(
                    "/internal/fail",
                    {"adminId": admin_id, "operationId": operation_id, "error": str(error)[:500]},
                )
            except Exception as report_error:
                print(f"Could not report failure to Worker: {report_error}", file=sys.stderr)
        sys.exit(1)
