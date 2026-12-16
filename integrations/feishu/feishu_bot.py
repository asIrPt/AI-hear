"""飞书 / Lark 适配：分析语音/音频/视频的调性、旋律、和声、节奏与情感。

使用 lark-oapi 的 WebSocket 长连接接收事件，无需公网回调地址。

前置：
    pip install -r requirements.txt
    启动 integrations/server 的 HTTP 服务

环境变量：
    FEISHU_APP_ID
    FEISHU_APP_SECRET
    MUSIC_ANALYZER_URL（默认 http://127.0.0.1:8787/analyze）

飞书应用需要开通：
    im:message（接收/发送消息）
    im:resource（下载语音/文件/视频资源）

用法：
    在群里 @机器人 发送语音、音频文件或视频
    或 @机器人 发送「听歌 <音频/视频URL>」
"""
import base64
import json
import os
import re

import httpx
import lark_oapi as lark
from lark_oapi.api.im.v1 import (
    CreateMessageRequest,
    CreateMessageRequestBody,
    GetMessageResourceRequest,
    P2ImMessageReceiveV1,
)

APP_ID = os.getenv("FEISHU_APP_ID", "")
APP_SECRET = os.getenv("FEISHU_APP_SECRET", "")
__version__ = "0.5.10"
ENDPOINT = os.getenv("MUSIC_ANALYZER_URL", "http://127.0.0.1:8787/analyze")
AUDIO_EXT = (".mp3", ".wav", ".flac", ".m4a", ".ogg", ".oga", ".opus", ".aac", ".amr", ".silk")
VIDEO_EXT = (".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".flv", ".ts", ".3gp")
MEDIA_EXT = AUDIO_EXT + VIDEO_EXT

if not APP_ID or not APP_SECRET:
    raise SystemExit("缺少 FEISHU_APP_ID / FEISHU_APP_SECRET")

client = lark.Client.builder().app_id(APP_ID).app_secret(APP_SECRET).build()


def send_text(chat_id: str, text: str) -> None:
    body = (
        CreateMessageRequestBody.builder()
        .receive_id(chat_id)
        .msg_type("text")
        .content(json.dumps({"text": text}, ensure_ascii=False))
        .build()
    )
    request = (
        CreateMessageRequest.builder()
        .receive_id_type("chat_id")
        .request_body(body)
        .build()
    )
    response = client.im.v1.message.create(request)
    if not response.success():
        print(f"[feishu] send failed: {response.code} {response.msg}")


def download_resource(message_id: str, file_key: str) -> bytes:
    request = (
        GetMessageResourceRequest.builder()
        .message_id(message_id)
        .file_key(file_key)
        .type("file")
        .build()
    )
    response = client.im.v1.message_resource.get(request)
    if not response.success():
        raise RuntimeError(f"下载飞书资源失败：{response.code} {response.msg}")
    return response.file.read()


def analyze(content: bytes, filename: str) -> str:
    payload = {
        "audioBase64": base64.b64encode(content).decode("ascii"),
        "filename": filename,
        "asr": True,
    }
    with httpx.Client(timeout=180, follow_redirects=True) as http:
        response = http.post(ENDPOINT, json=payload)
        response.raise_for_status()
        data = response.json()
    if not data.get("ok"):
        raise RuntimeError(data.get("error", "分析服务返回异常"))
    return data["text"]


def on_message(data: P2ImMessageReceiveV1) -> None:
    message = data.event.message
    chat_id = message.chat_id
    msg_type = message.message_type
    content = json.loads(message.content or "{}")

    try:
        if msg_type == "audio":
            file_key = content.get("file_key")
            if not file_key:
                return
            reply = analyze(download_resource(message.message_id, file_key), "audio.opus")
        elif msg_type == "media":
            file_key = content.get("file_key")
            if not file_key:
                return
            filename = content.get("file_name") or "video.mp4"
            reply = analyze(download_resource(message.message_id, file_key), filename)
        elif msg_type == "file":
            filename = content.get("file_name") or "audio"
            if not filename.lower().endswith(MEDIA_EXT):
                return
            file_key = content.get("file_key")
            if not file_key:
                return
            reply = analyze(download_resource(message.message_id, file_key), filename)
        elif msg_type == "text":
            text = str(content.get("text", ""))
            match = re.search(r"https?://\S+", text)
            if not match:
                return
            url = match.group(0)
            with httpx.Client(timeout=180, follow_redirects=True) as http:
                audio = http.get(url)
                audio.raise_for_status()
            filename = url.split("?", 1)[0].rsplit("/", 1)[-1] or "audio.mp3"
            reply = analyze(audio.content, filename)
        else:
            return
    except Exception as exc:
        reply = f"分析失败：{exc}"

    send_text(chat_id, reply)


event_handler = (
    lark.EventDispatcherHandler.builder("", "")
    .register_p2_im_message_receive_v1(on_message)
    .build()
)

ws_client = lark.ws.Client(
    APP_ID,
    APP_SECRET,
    event_handler=event_handler,
    log_level=lark.LogLevel.INFO,
)

if __name__ == "__main__":
    print("飞书音乐分析机器人已启动")
    ws_client.start()
