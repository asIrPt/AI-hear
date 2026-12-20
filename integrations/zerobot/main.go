package main

// ZeroBot 适配：分析语音/音频/视频的调性、旋律、和声、节奏与情感。
//
// 前置：启动 integrations/server 的 HTTP 服务。
// 指令：
//   /hear              （附带语音/音频/视频；别名 /听歌）
//   /hear <音频/视频直链>
//
// 运行：
//   go mod tidy
//   go run .

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"time"

	zero "github.com/wdvxdr1123/ZeroBot"
	"github.com/wdvxdr1123/ZeroBot/message"
)

var (
	urlPattern = regexp.MustCompile(`https?://[^\s]+`)
	httpClient = &http.Client{Timeout: 3 * time.Minute}
)

type analyzeRequest struct {
	AudioBase64 string `json:"audioBase64,omitempty"`
	URL         string `json:"url,omitempty"`
	Filename    string `json:"filename,omitempty"`
	ASR         bool   `json:"asr"`
}

type analyzeResponse struct {
	OK    bool   `json:"ok"`
	Text  string `json:"text"`
	Error string `json:"error"`
}

func endpoint() string {
	if value := os.Getenv("MUSIC_ANALYZER_URL"); value != "" {
		return value
	}
	return "http://127.0.0.1:8787/analyze"
}

func init() {
	zero.OnCommandGroup([]string{"hear", "听歌"}).SetBlock(true).Handle(func(ctx *zero.Ctx) {
		audioURL := ""
		for _, segment := range ctx.Event.Message {
			if segment.Type == "record" || segment.Type == "audio" || segment.Type == "video" || segment.Type == "file" {
				if value, ok := segment.Data["url"]; ok && value != "" {
					audioURL = value
					break
				}
			}
		}
		link := ""
		if audioURL == "" {
			link = urlPattern.FindString(ctx.Event.RawMessage)
		}
		if audioURL == "" && link == "" {
			ctx.Send(message.Text("请发送语音/音频/视频，或使用「/hear <音频/视频链接>」"))
			return
		}

		var text string
		var err error
		if link != "" {
			// 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp），不能直接当音频下载
			text, err = analyzeURL(link)
		} else {
			audio, downloadErr := downloadAudio(audioURL)
			if downloadErr != nil {
				ctx.Send(message.Text("下载媒体失败：" + downloadErr.Error()))
				return
			}
			text, err = analyzeAudio(audio, filenameFromURL(audioURL))
		}
		if err != nil {
			ctx.Send(message.Text("分析失败：" + err.Error()))
			return
		}
		ctx.Send(message.Text(text))
	})
}

func filenameFromURL(rawURL string) string {
	name := ""
	if parsed, err := url.Parse(rawURL); err == nil {
		name = path.Base(parsed.Path)
	}
	if name == "" || name == "." || name == "/" {
		return "audio.mp3"
	}
	return name
}

func downloadAudio(url string) ([]byte, error) {
	response, err := httpClient.Get(url)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", response.StatusCode)
	}
	const maxBytes = 40 * 1024 * 1024
	data, err := io.ReadAll(io.LimitReader(response.Body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxBytes {
		return nil, fmt.Errorf("媒体超过 40MB，请先用 ffmpeg 提取音轨")
	}
	return data, nil
}

func analyzeAudio(audio []byte, filename string) (string, error) {
	return postAnalyze(analyzeRequest{
		AudioBase64: base64.StdEncoding.EncodeToString(audio),
		Filename:    filename,
		ASR:         true,
	})
}

func analyzeURL(link string) (string, error) {
	return postAnalyze(analyzeRequest{
		URL: link,
		ASR: true,
	})
}

func postAnalyze(req analyzeRequest) (string, error) {
	payload, err := json.Marshal(req)
	if err != nil {
		return "", err
	}

	response, err := httpClient.Post(endpoint(), "application/json", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	defer response.Body.Close()

	body, err := io.ReadAll(response.Body)
	if err != nil {
		return "", err
	}

	var data analyzeResponse
	if err := json.Unmarshal(body, &data); err != nil {
		return "", err
	}
	if !data.OK {
		return "", fmt.Errorf("%s", data.Error)
	}
	return data.Text, nil
}

func main() {
	zero.Run(&zero.Config{
		NickName:      []string{"Bot"},
		CommandPrefix: "/",
		SuperUsers:    []int64{},
	})
}
