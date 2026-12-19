"""NoneBot2 插件：分析语音/音频/视频的调性、旋律、和声、节奏与情感。

前置：启动 integrations/server 的 HTTP 服务。

指令：
    发送/回复一条语音、音频或视频后发送「听歌」
    或「听歌 <音频/视频直链>」
"""
import base64
import os
import re
from typing import Optional, Tuple

import httpx
from nonebot import on_command
from nonebot.adapters.onebot.v11 import Message, MessageEvent
from nonebot.log import logger
from nonebot.matcher import Matcher
from nonebot.params import CommandArg
from nonebot.plugin import PluginMetadata

__version__ = "0.6.11"

__plugin_meta__ = PluginMetadata(
    name="音乐分析",
    description="分析音频的调性、旋律、和声、节奏与情感",
    usage="发送/回复语音、音频或视频后发送「听歌」，或「听歌 <音频/视频直链>」",
    type="application",
    supported_adapters={"~onebot.v11"},
)

ENDPOINT = os.getenv("MUSIC_ANALYZER_URL", "http://127.0.0.1:8787/analyze")

analyze_cmd = on_command("听歌", aliases={"aihear"}, priority=5, block=True)


def _guess_filename(url: str) -> str:
    path = url.split("?", 1)[0]
    name = path.rsplit("/", 1)[-1]
    return name or "audio.mp3"


def _segment_url(segment) -> Optional[str]:
    data = segment.data or {}
    for key in ("url", "file"):
        value = data.get(key)
        if isinstance(value, str) and value.startswith(("http://", "https://")):
            return value
    return None


def _find_audio(event: MessageEvent, text: str) -> Tuple[Optional[str], str, bool]:
    match = re.search(r"https?://\S+", text or "")
    if match:
        link = match.group(0)
        return link, _guess_filename(link), True

    messages = [event.get_message()]
    if event.reply:
        messages.append(event.reply.message)

    for message in messages:
        for segment in message:
            if segment.type in ("record", "audio", "video", "file"):
                url = _segment_url(segment)
                if url:
                    data = segment.data or {}
                    return url, data.get("file_name") or _guess_filename(url), False
    return None, "audio.mp3", False


@analyze_cmd.handle()
async def handle_analyze(matcher: Matcher, event: MessageEvent, args: Message = CommandArg()):
    text = args.extract_plain_text().strip()
    url, filename, is_link = _find_audio(event, text)

    if not url:
        await matcher.finish(
            "请发送语音/音频/视频，或回复一条语音后发送「听歌」，也可以使用「听歌 <音频/视频链接>」"
        )

    try:
        async with httpx.AsyncClient(timeout=300, follow_redirects=True) as client:
            if is_link:
                # 平台页面（B站 / YouTube / 抖音等）交给服务端用 yt-dlp 解析，不能直接当音频下载
                payload = {"url": url, "asr": True}
            else:
                audio_response = await client.get(url)
                audio_response.raise_for_status()
                payload = {
                    "audioBase64": base64.b64encode(audio_response.content).decode("ascii"),
                    "filename": filename,
                    "asr": True,
                }
            response = await client.post(ENDPOINT, json=payload)
            response.raise_for_status()
            data = response.json()
    except Exception as exc:
        logger.exception("ai-hear request failed")
        await matcher.finish(f"分析失败：{exc}")

    if not data.get("ok"):
        await matcher.finish(f"分析失败：{data.get('error', '分析服务返回异常')}")

    await matcher.finish(data["text"])
