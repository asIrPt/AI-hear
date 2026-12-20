// Mirai 2.16 把 Voice 标记为 DeprecationLevel.ERROR，但新的 Audio 不暴露下载 URL；
// 这里继续使用 Voice.url 获取语音直链，并抑制弃用错误。
@file:Suppress("DEPRECATION_ERROR", "DEPRECATION")

package com.example.aihear

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import net.mamoe.mirai.console.plugin.jvm.JvmPluginDescription
import net.mamoe.mirai.console.plugin.jvm.KotlinPlugin
import net.mamoe.mirai.event.GlobalEventChannel
import net.mamoe.mirai.event.events.FriendMessageEvent
import net.mamoe.mirai.event.events.GroupMessageEvent
import net.mamoe.mirai.event.events.MessageEvent
import net.mamoe.mirai.message.data.Voice
import org.json.JSONObject
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.Base64

/**
 * Mirai 插件：分析语音/音频/视频的调性、旋律、和声、节奏与情感。
 *
 * 前置：启动 integrations/server 的 HTTP 服务。
 *
 * 指令：
 *   /hear              （附带语音；别名 /听歌、听歌）
 *   /hear <音频/视频直链>
 */
object AiHearPlugin : KotlinPlugin(
    JvmPluginDescription(
        id = "com.example.aihear",
        name = "ai-hear",
        version = "0.6.17",
    ) {
        author("you")
        info("分析音频的调性、旋律、和声、节奏与情感")
    },
) {
    private val endpoint: String =
        System.getenv("MUSIC_ANALYZER_URL") ?: "http://127.0.0.1:8787/analyze"

    private val http: HttpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(15))
        .build()

    override fun onEnable() {
        val events = GlobalEventChannel.parentScope(this)
        events.subscribeAlways<GroupMessageEvent> { handle(this) }
        events.subscribeAlways<FriendMessageEvent> { handle(this) }
    }

    private suspend fun handle(event: MessageEvent) {
        val plain = event.message.contentToString().trim()
        if (Regex("^[/#]?(?:hear|听歌)(?:\\s|$)", RegexOption.IGNORE_CASE).find(plain) == null) return

        val link = Regex("https?://\\S+").find(plain)?.value
        val voiceUrl = event.message.filterIsInstance<Voice>().firstOrNull()?.url

        if (link.isNullOrBlank() && voiceUrl.isNullOrBlank()) {
            event.subject.sendMessage("请发送语音/音频，或使用「/hear <音频/视频链接>」")
            return
        }

        try {
            val payload = JSONObject().put("asr", true)
            if (!link.isNullOrBlank()) {
                // 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp），不能直接当音频下载
                payload.put("url", link)
            } else {
                val audio = download(voiceUrl!!)
                payload.put("audioBase64", Base64.getEncoder().encodeToString(audio))
                payload.put("filename", filenameFromUrl(voiceUrl))
            }

            val request = HttpRequest.newBuilder(URI.create(endpoint))
                .header("Content-Type", "application/json")
                .timeout(Duration.ofSeconds(300))
                .POST(HttpRequest.BodyPublishers.ofString(payload.toString()))
                .build()

            val response = withContext(Dispatchers.IO) {
                http.send(request, HttpResponse.BodyHandlers.ofString())
            }
            val json = JSONObject(response.body())
            val reply = if (json.optBoolean("ok")) {
                json.optString("text")
            } else {
                "分析失败：" + json.optString("error")
            }
            event.subject.sendMessage(reply)
        } catch (e: Exception) {
            event.subject.sendMessage("分析失败：${e.message}")
        }
    }

    private fun filenameFromUrl(url: String): String {
        val path = runCatching { URI.create(url).path }.getOrNull().orEmpty()
        val name = path.substringAfterLast('/', "").trim()
        return name.ifBlank { "audio.mp3" }
    }

    private fun download(url: String): ByteArray {
        val request = HttpRequest.newBuilder(URI.create(url))
            .timeout(Duration.ofSeconds(120))
            .GET()
            .build()
        return http.send(request, HttpResponse.BodyHandlers.ofByteArray()).body()
    }
}
