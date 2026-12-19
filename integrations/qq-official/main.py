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

import botpy
import httpx

__version__ = "0.6.10"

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


async def _analyze(content: bytes, filename: str) -> str:
    payload = {
        "audioBase64": base64.b64encode(content).decode("ascii"),
        "filename": filename,
        "asr": True,
    }
    async with httpx.AsyncClient(timeout=180) as client:
        response = await client.post(ENDPOINT, json=payload)
        response.raise_for_status()
        data = response.json()
    if not data.get("ok"):
        raise RuntimeError(data.get("error", "分析服务返回异常"))
    return data["text"]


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

        if not url:
            content = str(getattr(message, "content", "") or "").strip()
            if content.startswith(("http://", "https://")):
                url = content
                filename = content.split("?", 1)[0].rsplit("/", 1)[-1] or "audio.mp3"
            else:
                await message.reply(content="请上传音频/视频附件，或发送音频/视频直链")
                return

        try:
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
