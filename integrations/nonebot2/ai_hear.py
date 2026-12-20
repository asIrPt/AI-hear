"""NoneBot2 插件：分析语音/音频/视频的调性、旋律、和声、节奏与情感。

- 语音消息（record）：自动走 /prosody 做语气分析 + 转写，再把「转写 + 语气」当成用户说的一句话
  交给 aigf_master（如果已加载）继续对话；没有 master 时直接回复转写与语气。
- 音频/视频/链接：发送或回复后发送「/hear」（别名「/听歌」「/aihear」）走 /analyze 做音乐分析。

前置：启动 integrations/server 的 HTTP 服务。
"""
import base64
import os
import re
from copy import deepcopy
from typing import Optional, Tuple
from urllib.parse import unquote

import httpx
from nonebot import on_command, on_message
from nonebot.adapters import Bot, Event
from nonebot.adapters.onebot.v11 import Message, MessageEvent, MessageSegment
from nonebot.log import logger
from nonebot.matcher import Matcher
from nonebot.params import CommandArg
from nonebot.plugin import PluginMetadata, get_plugin

__version__ = "0.6.14"

__plugin_meta__ = PluginMetadata(
    name="音乐分析",
    description="语音消息自动转写 + 语气分析并交给 AI 对话；音频/视频/链接用「/hear」分析音乐",
    usage="直接发语音，或发送/回复音频、视频后发送「/hear」（别名「/听歌」），或「/hear <音频/视频直链>」",
    type="application",
    supported_adapters={"~onebot.v11"},
)

ENDPOINT = os.getenv("MUSIC_ANALYZER_URL", "http://127.0.0.1:8787/analyze")
PROSODY_LANGUAGE = os.getenv("MUSIC_PROSODY_LANGUAGE", "zh").strip() or "zh"

analyze_cmd = on_command("hear", aliases={"听歌", "aihear"}, priority=5, block=True)


def _prosody_endpoint() -> str:
    custom = os.getenv("MUSIC_PROSODY_URL", "").strip()
    if custom:
        return custom
    base = ENDPOINT.strip()
    if base.endswith("/analyze"):
        return base[: -len("/analyze")] + "/prosody"
    return "http://127.0.0.1:8787/prosody"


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


# ========== 语音消息（record）：/prosody → 交给 master ==========


def _record_segment(event: MessageEvent):
    try:
        message = event.get_message()
    except Exception:
        return None
    for segment in message:
        if segment.type == "record":
            return segment
    return None


def _is_voice_message(event: Event) -> bool:
    if not isinstance(event, MessageEvent):
        return False
    if _record_segment(event) is None:
        return False
    # 带音乐分析指令（/hear、听歌、aihear）的语音仍走音乐分析
    text = event.get_plaintext().strip()
    if re.search(r"(听歌|aihear|hear)", text, re.I):
        return False
    return True


def _record_filename(segment, url: Optional[str], file_value: Optional[str]) -> str:
    data = segment.data or {}
    for key in ("file_name", "file"):
        name = data.get(key)
        if (
            isinstance(name, str)
            and name
            and "/" not in name
            and "\\" not in name
            and not name.startswith(("http://", "https://", "base64://", "file://"))
        ):
            return name
    for candidate in (url, file_value):
        if isinstance(candidate, str) and candidate:
            guessed = _guess_filename(candidate)
            if guessed and guessed != "audio.mp3":
                return guessed
    return "voice.silk"


async def _load_record_bytes(
    client: httpx.AsyncClient, url: Optional[str], file_value: Optional[str]
) -> Optional[bytes]:
    for candidate in (url, file_value):
        if not candidate:
            continue
        if candidate.startswith("base64://"):
            return base64.b64decode(candidate[len("base64://"):])
        if candidate.startswith(("http://", "https://")):
            response = await client.get(candidate)
            response.raise_for_status()
            return response.content
        local = candidate
        if local.startswith("file://"):
            local = unquote(local[len("file://"):])
            if local.startswith("/") and len(local) > 3 and local[2] == ":":
                local = local[1:]
        if os.path.isfile(local):
            with open(local, "rb") as fh:
                return fh.read()
    return None


async def _request_prosody(segment) -> dict:
    endpoint = _prosody_endpoint()
    data = segment.data or {}
    raw_url = data.get("url")
    url = raw_url if isinstance(raw_url, str) and raw_url.startswith(("http://", "https://")) else None
    file_value = data.get("file") if isinstance(data.get("file"), str) else None
    path_value = data.get("path") if isinstance(data.get("path"), str) else None
    filename = _record_filename(segment, url, file_value or path_value)
    timeout = httpx.Timeout(300.0, connect=10.0)
    last_error = "语音分析失败"

    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        if url:
            # 优先按约定把 record 的 url 直接交给 /prosody
            try:
                response = await client.post(
                    endpoint,
                    json={"url": url, "asr": True, "language": PROSODY_LANGUAGE},
                )
                response.raise_for_status()
                payload = response.json()
                if payload.get("ok"):
                    return payload
                last_error = str(payload.get("error") or last_error)
                logger.warning(f"ai-hear /prosody url 方式失败，改用 base64 兜底: {last_error}")
            except Exception as exc:
                last_error = str(exc)
                logger.warning(f"ai-hear /prosody url 方式异常，改用 base64 兜底: {exc}")

        audio = await _load_record_bytes(client, url, path_value or file_value)
        if not audio:
            if url:
                raise RuntimeError(f"{last_error}（且无法下载语音文件）")
            raise RuntimeError(last_error)
        response = await client.post(
            endpoint,
            json={
                "audioBase64": base64.b64encode(audio).decode("ascii"),
                "filename": filename,
                "asr": True,
                "language": PROSODY_LANGUAGE,
            },
        )
        response.raise_for_status()
        payload = response.json()
        if not payload.get("ok"):
            raise RuntimeError(payload.get("error") or "语音分析服务返回异常")
        return payload


def _build_voice_sentence(payload: dict) -> str:
    prosody = payload.get("prosody") or {}
    transcript = str(
        prosody.get("text") or (payload.get("asr") or {}).get("text") or ""
    ).strip()
    prosody_text = str(payload.get("text") or "").strip()
    head = f"[语音消息] 转写：{transcript}" if transcript else "[语音消息]（未识别到语音内容）"
    if prosody_text:
        return f"{head}\n[语气] {prosody_text}"
    return head


def _build_text_event(event: MessageEvent, text: str) -> MessageEvent:
    """把语音消息改写成同一条用户的文本消息（保留 @ 机器人，让 master 当成用户说的话）。"""
    message = Message()
    for segment in event.original_message:
        if segment.type == "at":
            message.append(deepcopy(segment))
    message.append(MessageSegment.text(text))
    return event.model_copy(
        update={
            "message": message,
            "original_message": deepcopy(message),
            "to_me": False,
        }
    )


def _master_loaded() -> bool:
    try:
        return get_plugin("nonebot_plugin_aigf_master") is not None
    except Exception:
        return False


async def _handle_voice_message(bot: Bot, event: MessageEvent, matcher: Matcher):
    segment = _record_segment(event)
    if segment is None:
        return
    try:
        payload = await _request_prosody(segment)
    except Exception as exc:
        logger.exception("ai-hear prosody request failed")
        await matcher.finish(f"语音分析失败：{exc}")

    sentence = _build_voice_sentence(payload)
    if not _master_loaded():
        await matcher.finish(sentence)
    try:
        await bot.handle_event(_build_text_event(event, sentence))
    except Exception:
        logger.exception("ai-hear 把语音转写交给 master 失败")


voice_msg = on_message(rule=_is_voice_message, priority=0, block=True)


@voice_msg.handle()
async def handle_voice(bot: Bot, event: MessageEvent, matcher: Matcher):
    await _handle_voice_message(bot, event, matcher)


@analyze_cmd.handle()
async def handle_analyze(matcher: Matcher, event: MessageEvent, args: Message = CommandArg()):
    text = args.extract_plain_text().strip()
    url, filename, is_link = _find_audio(event, text)

    if not url:
        await matcher.finish(
            "请发送语音/音频/视频，或回复一条语音后发送「/hear」（别名「/听歌」），也可以使用「/hear <音频/视频链接>」"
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
