"""QQ 官方机器人（botpy）示例：分析音频/视频附件的调性、旋律、和声、节奏与情感。

前置：启动 integrations/server 的 HTTP 服务。

环境变量：
    QQ_BOT_APPID / QQ_BOT_SECRET
    MUSIC_ANALYZER_URL（默认 http://127.0.0.1:8787/analyze）

说明：
    botpy 的群聊/单聊事件对象随版本略有差异，这里用 getattr 做兼容；
    如你的 botpy 版本回调名不同，按官方文档调整 Client 方法名即可。
"""
import base64
import os
import re

import botpy
import httpx

__version__ = "0.6.13"

ENDPOINT = os.getenv("MUSIC_ANALYZER_URL", "http://127.0.0.1:8787/analyze")
AUDIO_EXT = (".mp3", ".wav", ".ogg", ".flac", ".m4a", ".amr", ".silk", ".opus")
VIDEO_EXT = (".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".flv", ".ts", ".3gp")
MEDIA_EXT = AUDIO_EXT + VIDEO_EXT


def _pick_attachment(message):
    for attachment in getattr(message, "attachments", None) or []:
        filename = str(getattr(attachment, "filename", "") or "").lower()
        content_type = str(getattr(attachment, "content_type", "") or "").lower()
        if content_type.startswith(("audio", "voice", "video")) or filename.endswith(MEDIA_EXT):
            return attachment
    return None


async def _download(url: str) -> bytes:
    async with httpx.AsyncClient(timeout=180, follow_redirects=True) as client:
        response = await client.get(url)
        response.raise_for_status()
        return response.content


async def _post_analyze(payload: dict) -> str:
    async with httpx.AsyncClient(timeout=300) as client:
        response = await client.post(ENDPOINT, json=payload)
        response.raise_for_status()
        data = response.json()
    if not data.get("ok"):
        raise RuntimeError(data.get("error", "分析服务返回异常"))
    return data["text"]


async def _analyze(content: bytes, filename: str) -> str:
    return await _post_analyze(
        {
            "audioBase64": base64.b64encode(content).decode("ascii"),
            "filename": filename,
            "asr": True,
        }
    )


async def _analyze_url(url: str) -> str:
    # 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp），不能直接当音频下载
    return await _post_analyze({"url": url, "asr": True})


class AiHearClient(botpy.Client):
    async def on_ready(self):
        print(f"robot「{self.robot.name}」ready")

    async def on_at_message_create(self, message):
        await self.handle_message(message)

    async def on_group_at_message_create(self, message):
        await self.handle_message(message)

    async def on_c2c_message_create(self, message):
        await self.handle_message(message)

    async def handle_message(self, message):
        attachment = _pick_attachment(message)
        url = getattr(attachment, "url", None) if attachment else None
        filename = getattr(attachment, "filename", None) if attachment else None
        link = None

        if not url:
            content = str(getattr(message, "content", "") or "").strip()
            match = re.search(r"https?://\S+", content)
            if match:
                link = match.group(0)
            else:
                await message.reply(content="请上传音频/视频附件，或发送 /hear <音频/视频链接>")
                return

        try:
            if link:
                # 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp）
                text = await _analyze_url(link)
            else:
                text = await _analyze(await _download(url), filename or "audio.mp3")
        except Exception as exc:
            text = f"分析失败：{exc}"

        await message.reply(content=text)


def main():
    intents = botpy.Intents(public_guild_messages=True, public_messages=True)
    client = AiHearClient(intents=intents)
    client.run(appid=os.getenv("QQ_BOT_APPID"), secret=os.getenv("QQ_BOT_SECRET"))


if __name__ == "__main__":
    main()
