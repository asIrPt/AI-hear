"""本地 ASR 服务：Vosk 轻量后端 + faster-whisper（可选 Demucs 人声分离）后端。

HTTP 接口保持稳定：
  GET  /health
  POST /transcribe   {"audioBase64": "...", "filename": "song.mp3", "language": "zh"?}
  POST /instruments  {"audioBase64": "...", "filename": "song.mp3"}
                     → 按 10 秒窗口返回乐器时间线（AudioSet AST）
  POST /audio/embedding
                     {"audioBase64": "...", "filename": "song.mp3"}
                     → 通用音频嵌入（AST 隐状态均值池化，768 维 L2 归一化），供检索/聚类/比对
  POST /vocal        {"audioBase64": "...", "filename": "song.mp3"}
                     → Demucs 分离人声轨，返回 16k 单声道 WAV 的 Base64

后端通过环境变量 ASR_BACKEND 选择：
  vosk     默认，轻量离线
  whisper  faster-whisper，可用 Demucs 先分离人声
乐器识别默认启用，可用 INSTRUMENTS=0 关闭。
"""
import base64
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# 必须在任何 huggingface_hub / transformers / speechbrain 导入之前设置：
# huggingface_hub 在 import 时就把 HF_ENDPOINT 读成常量，晚设置会继续连 huggingface.co 卡住。
# setdefault 保留用户显式配置；国内直连不畅时默认走镜像。
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

FFMPEG = os.environ.get("FFMPEG_PATH") or "ffmpeg"
HOST = os.environ.get("ASR_HOST", "127.0.0.1")
PORT = int(os.environ.get("ASR_PORT", "8790"))
MAX_AUDIO = 40 * 1024 * 1024

BACKEND = (os.environ.get("ASR_BACKEND") or "vosk").strip().lower()
if BACKEND in ("faster-whisper", "faster_whisper", "whisperx"):
    BACKEND = "whisper"


def default_vosk_model_path() -> str:
    # 使用 ASCII 路径，避免 Vosk 在中文路径下无法加载模型
    return os.path.expanduser("~/.cache/ai-hear/asr/vosk-model-small-cn-0.22")


VOSK_MODEL_PATH = os.environ.get("VOSK_MODEL_PATH") or default_vosk_model_path()
WHISPER_MODEL = os.environ.get("WHISPER_MODEL") or "large-v3-turbo"
WHISPER_DEVICE = os.environ.get("WHISPER_DEVICE") or "auto"
WHISPER_COMPUTE = os.environ.get("WHISPER_COMPUTE_TYPE") or ""
WHISPER_LANGUAGE = (os.environ.get("WHISPER_LANGUAGE") or "auto").strip().lower()
WHISPER_LANGUAGE_ARG = None if WHISPER_LANGUAGE in ("auto", "detect", "none", "") else WHISPER_LANGUAGE
WHISPER_PROMPT = os.environ.get("WHISPER_PROMPT") or "Transcribe the lyrics of this song."
# 语音输入（speech:true）不用英文歌词提示词：英文 prompt 会把中文语音带成英文译文
WHISPER_SPEECH_PROMPT = os.environ.get("WHISPER_SPEECH_PROMPT")
# 静音或弱唱段 Whisper 常输出的固定套话，命中就丢弃
WHISPER_BOILERPLATE = (
    "transcription by castingwords",
    "transcribe the lyrics",
    "amara.org",
    "字幕由",
    "感谢观看",
    "谢谢观看",
    "请不吝点赞",
)
# 短语音（speech:true）在弱音/噪声上容易复读训练集里的字幕套话，或把提示词原样吐出来。
# 命中这些短语时改用无提示词重试；重试仍命中就丢弃，避免把垃圾文字插进输入框。
WHISPER_SPEECH_HALLUCINATION_HINTS = (
    "字幕志愿者",
    "字幕提供",
    "请不吝点赞",
    "订阅 转发",
    "打赏支持",
    "明镜与点点",
    "优优独播剧场",
    "yoyo television",
    "请用简体中文字幕",
    "中文字幕翻译",
)
WHISPER_CONDITION = (os.environ.get("WHISPER_CONDITION") or "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)
DEMUCS_MODEL = os.environ.get("DEMUCS_MODEL") or "htdemucs"
DEMUCS_ENABLED = os.environ.get("DEMUCS", "1").strip().lower() not in ("0", "false", "no", "off")

INSTRUMENTS_ENABLED = os.environ.get("INSTRUMENTS", "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)
INSTRUMENT_MODEL = (
    os.environ.get("INSTRUMENT_MODEL") or "MIT/ast-finetuned-audioset-10-10-0.4593"
)
INSTRUMENT_WINDOW_SEC = float(os.environ.get("INSTRUMENT_WINDOW_SEC") or 10)
INSTRUMENT_MIN_STRENGTH = float(os.environ.get("INSTRUMENT_MIN_STRENGTH") or 0.03)
# 贝斯兜底的门槛：htdemucs_6s 会把低音钢琴/大提琴也塞进 bass 轨，能量占比高不等于贝斯，
# 必须 bass 轨 AST 分类也判成贝斯、且贝斯组占乐器概率过半才认。
INSTRUMENT_BASS_MIN_CONFIDENCE = float(
    os.environ.get("INSTRUMENT_BASS_MIN_CONFIDENCE") or 0.5
)
# 贝斯高把位泛音/和弦常被 AST 听成吉他/弹拨乐：若整窗能量几乎全在 250 Hz 以下、
# 质心也很低，且 AST 候选里有贝斯，就把弹拨乐改判成贝斯（见 classify_stems_window）。
INSTRUMENT_BASS_LOW_RATIO = float(os.environ.get("INSTRUMENT_BASS_LOW_RATIO") or 0.8)
INSTRUMENT_BASS_MAX_CENTROID = float(os.environ.get("INSTRUMENT_BASS_MAX_CENTROID") or 230)
# 先用 Demucs 分轨再分类，能避免混音里被鼓和贝斯掩盖的乐器
INSTRUMENT_STEMS_ENABLED = os.environ.get("INSTRUMENT_STEMS", "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)
# 乐器分轨默认用 6 轨模型，额外拆出 guitar / piano，减少吉他误判成钢琴
INSTRUMENT_STEM_MODEL = os.environ.get("INSTRUMENT_STEM_MODEL") or "htdemucs_6s"
# 通用音频嵌入（「耳朵」）：复用 AST 模型隐状态均值池化，不需要额外下载模型；
# 长音频按窗口分段求向量再平均，超过窗口上限时均匀采样覆盖整首。
AUDIO_EMBEDDING_ENABLED = os.environ.get("AUDIO_EMBEDDING", "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)
AUDIO_EMBEDDING_WINDOW_SEC = float(os.environ.get("AUDIO_EMBEDDING_WINDOW_SEC") or 10)
AUDIO_EMBEDDING_MAX_WINDOWS = max(1, int(os.environ.get("AUDIO_EMBEDDING_MAX_WINDOWS") or 30))
AUDIO_EMBEDDING_MIN_SEC = float(os.environ.get("AUDIO_EMBEDDING_MIN_SEC") or 0.5)

VOSK_MODEL = None
WHISPER_MODEL_INSTANCE = None
WHISPER_DEVICE_RESOLVED = None
MODEL_LOCK = threading.Lock()
TRANSCRIBE_LOCK = threading.Lock()
LOAD_ERROR = None

INSTRUMENT_MODEL_INSTANCE = None
INSTRUMENT_FEATURE_EXTRACTOR = None
INSTRUMENT_LABELS = None
INSTRUMENT_DEVICE_RESOLVED = None
INSTRUMENT_LOAD_ERROR = None
INSTRUMENT_MODEL_LOCK = threading.Lock()
INSTRUMENT_LOCK = threading.Lock()
# Demucs 是外部进程，同一个时间只跑一个，避免显存和 CPU 争抢
DEMUCS_LOCK = threading.Lock()

# 声纹（说话人音色）比对：ECAPA 等说话人嵌入模型，看的是音色而不是音高。
# Vosk 轻量安装只有 vosk，没装 speechbrain/torch，默认关闭声纹，避免默认路径 500；
# 装了 speechbrain 或显式 SPEAKER=1 时才在 Vosk 下开启，Whisper 后端默认开启。
_speaker_env = os.environ.get("SPEAKER")
if _speaker_env is None:
    SPEAKER_ENABLED = BACKEND == "whisper" or importlib.util.find_spec("speechbrain") is not None
else:
    SPEAKER_ENABLED = _speaker_env.strip().lower() not in ("0", "false", "no", "off")
SPEAKER_MODEL = os.environ.get("SPEAKER_MODEL") or "speechbrain/spkrec-ecapa-voxceleb"
SPEAKER_SAVEDIR = os.environ.get("SPEAKER_SAVEDIR") or os.path.join(
    os.path.expanduser("~"), ".cache", "ai-hear", "speaker", "ecapa-voxceleb"
)
SPEAKER_MIN_ACTIVE_SEC = float(os.environ.get("SPEAKER_MIN_ACTIVE_SEC") or 1.0)
SPEAKER_ACTIVE_DB = float(os.environ.get("SPEAKER_ACTIVE_DB") or -40)
SPEAKER_MAX_SEC = float(os.environ.get("SPEAKER_MAX_SEC") or 120)
SPEAKER_MODEL_INSTANCE = None
SPEAKER_LOAD_ERROR = None
SPEAKER_MODEL_LOCK = threading.Lock()
SPEAKER_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# 通用工具
# ---------------------------------------------------------------------------

def run_ffmpeg_to_wav(input_path: str, output_path: str, sample_rate: int = 16000, channels: int = 1) -> None:
    proc = subprocess.run(
        [
            FFMPEG,
            "-v",
            "error",
            "-y",
            "-i",
            input_path,
            "-ac",
            str(channels),
            "-ar",
            str(sample_rate),
            output_path,
        ],
        capture_output=True,
        timeout=600,
    )
    if proc.returncode != 0 or not os.path.isfile(output_path):
        message = proc.stderr.decode("utf-8", "ignore")[:500]
        raise RuntimeError(message or "ffmpeg 解码失败")


def join_words(words):
    text = ""
    for item in words:
        word = str(item.get("word", ""))
        if text and word.isascii() and text[-1:].isascii() and text[-1:] not in "，。！？、 ":
            text += " "
        text += word
    return text.strip()


def split_words(words, max_gap=0.7, max_words=14):
    groups = []
    current = []
    for item in words:
        if current and (
            item.get("start", 0) - current[-1].get("end", 0) > max_gap
            or len(current) >= max_words
        ):
            groups.append(current)
            current = []
        current.append(item)
    if current:
        groups.append(current)
    return groups


def make_segment(words):
    if not words:
        return None
    confs = [float(w.get("conf", 0)) for w in words]
    return {
        "start": round(float(words[0].get("start", 0)), 3),
        "end": round(float(words[-1].get("end", 0)), 3),
        "text": join_words(words),
        "confidence": round(sum(confs) / len(confs), 3) if confs else 0,
        "words": [
            {
                "word": w.get("word", ""),
                "start": round(float(w.get("start", 0)), 3),
                "end": round(float(w.get("end", 0)), 3),
                "confidence": round(float(w.get("conf", 0)), 3),
            }
            for w in words
        ],
    }


# ---------------------------------------------------------------------------
# Vosk 后端
# ---------------------------------------------------------------------------

def get_vosk_model():
    global VOSK_MODEL
    with MODEL_LOCK:
        if VOSK_MODEL is None:
            from vosk import Model, SetLogLevel

            SetLogLevel(-1)
            if not os.path.isdir(VOSK_MODEL_PATH):
                raise RuntimeError(
                    f"Vosk 模型不存在：{VOSK_MODEL_PATH}。请先运行 node integrations/asr/setup.mjs"
                )
            VOSK_MODEL = Model(VOSK_MODEL_PATH)
        return VOSK_MODEL


def transcribe_vosk_file(path):
    from vosk import KaldiRecognizer

    model = get_vosk_model()
    recognizer = KaldiRecognizer(model, 16000)
    recognizer.SetWords(True)

    proc = subprocess.Popen(
        [FFMPEG, "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    segments = []
    try:
        while True:
            data = proc.stdout.read(8000)
            if not data:
                break
            if recognizer.AcceptWaveform(data):
                result = json.loads(recognizer.Result())
                words = result.get("result", [])
                for group in split_words(words):
                    segment = make_segment(group)
                    if segment and segment["text"]:
                        segments.append(segment)
        final = json.loads(recognizer.FinalResult())
        for group in split_words(final.get("result", [])):
            segment = make_segment(group)
            if segment and segment["text"]:
                segments.append(segment)
    finally:
        try:
            proc.stdout.close()
        except Exception:
            pass
        stderr = b""
        try:
            stderr = proc.stderr.read() or b""
        except Exception:
            pass
        proc.wait(timeout=30)
        if proc.returncode not in (0, None) and not segments:
            raise RuntimeError(stderr.decode("utf-8", "ignore")[:500] or "ffmpeg 解码失败")

    segments.sort(key=lambda item: item["start"])
    text = "".join(segment["text"] for segment in segments)
    duration = segments[-1]["end"] if segments else 0
    return {
        "backend": "vosk",
        "model": os.path.basename(VOSK_MODEL_PATH),
        "language": "zh",
        "duration": round(duration, 3),
        "text": text,
        "segments": segments,
    }


# ---------------------------------------------------------------------------
# faster-whisper 后端
# ---------------------------------------------------------------------------

def resolve_whisper_device() -> str:
    if WHISPER_DEVICE and WHISPER_DEVICE != "auto":
        return WHISPER_DEVICE
    try:
        import torch

        return "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:
        return "cpu"


def prepare_cuda_dll_paths():
    """把 PyTorch 自带的 cuBLAS / cuDNN 加入 DLL 搜索路径，供 ctranslate2 使用。"""
    if os.name != "nt":
        return
    try:
        import torch
    except Exception:
        return
    lib = os.path.join(os.path.dirname(torch.__file__), "lib")
    if not os.path.isdir(lib):
        return
    os.environ["PATH"] = lib + os.pathsep + os.environ.get("PATH", "")
    try:
        os.add_dll_directory(lib)
    except Exception:
        pass


def resolve_whisper_model():
    """WHISPER_MODEL 是名字时，优先用 setup.mjs 下载到本地的目录，避免离线时去 Hub 查找。"""
    name = WHISPER_MODEL
    if os.path.isabs(name) or "/" in name or "\\" in name:
        return name
    local = os.path.join(
        os.path.expanduser("~"), ".cache", "ai-hear", "asr", f"faster-whisper-{name}"
    )
    if os.path.isfile(os.path.join(local, "model.bin")):
        return local
    return name


def get_whisper_model():
    global WHISPER_MODEL_INSTANCE, WHISPER_DEVICE_RESOLVED
    with MODEL_LOCK:
        if WHISPER_MODEL_INSTANCE is None:
            prepare_cuda_dll_paths()
            from faster_whisper import WhisperModel

            model_source = resolve_whisper_model()
            device = resolve_whisper_device()
            compute = WHISPER_COMPUTE or ("float16" if device == "cuda" else "int8")
            try:
                WHISPER_MODEL_INSTANCE = WhisperModel(model_source, device=device, compute_type=compute)
                WHISPER_DEVICE_RESOLVED = device
            except Exception as exc:
                if device == "cuda":
                    print(f"[asr] CUDA 初始化失败，回退 CPU：{exc}", file=sys.stderr)
                    WHISPER_MODEL_INSTANCE = WhisperModel(model_source, device="cpu", compute_type="int8")
                    WHISPER_DEVICE_RESOLVED = "cpu"
                else:
                    raise
        return WHISPER_MODEL_INSTANCE


def separate_vocals(input_wav: str, work_dir: str):
    """用 Demucs 分离人声；失败返回 None，让调用方回退到原音频。"""
    out_dir = os.path.join(work_dir, "demucs")
    os.makedirs(out_dir, exist_ok=True)
    device = resolve_whisper_device()
    command = [
        sys.executable,
        "-m",
        "demucs.separate",
        "--two-stems=vocals",
        "-n",
        DEMUCS_MODEL,
        "-o",
        out_dir,
        "--device",
        device,
        input_wav,
    ]
    print(f"[asr] demucs: {' '.join(command)}", file=sys.stderr)
    with DEMUCS_LOCK:
        proc = subprocess.run(command, capture_output=True, timeout=1800)
    if proc.returncode != 0:
        message = proc.stderr.decode("utf-8", "ignore")[-800:]
        raise RuntimeError(message or f"demucs 退出码 {proc.returncode}")

    track = os.path.splitext(os.path.basename(input_wav))[0]
    expected = os.path.join(out_dir, DEMUCS_MODEL, track, "vocals.wav")
    if os.path.isfile(expected):
        return expected
    for root, _dirs, files in os.walk(out_dir):
        if "vocals.wav" in files:
            return os.path.join(root, "vocals.wav")
    return None


def separate_stems(input_wav: str, work_dir: str, model_name: str = None):
    """Demucs 分轨，返回 {'drums'|'bass'|'other'|'vocals'|'guitar'|'piano': 路径}。"""
    model_name = model_name or INSTRUMENT_STEM_MODEL
    out_dir = os.path.join(work_dir, "demucs-stems")
    os.makedirs(out_dir, exist_ok=True)
    device = resolve_whisper_device()
    command = [
        sys.executable,
        "-m",
        "demucs.separate",
        "-n",
        model_name,
        "-o",
        out_dir,
        "--device",
        device,
        "--shifts",
        "0",
        input_wav,
    ]
    print(f"[asr] demucs stems: {' '.join(command)}", file=sys.stderr)
    with DEMUCS_LOCK:
        proc = subprocess.run(command, capture_output=True, timeout=1800)
    if proc.returncode != 0:
        message = proc.stderr.decode("utf-8", "ignore")[-800:]
        raise RuntimeError(message or f"demucs 退出码 {proc.returncode}")

    track = os.path.splitext(os.path.basename(input_wav))[0]
    base = os.path.join(out_dir, model_name, track)
    stems = {
        name: os.path.join(base, f"{name}.wav")
        for name in ("drums", "bass", "other", "vocals", "guitar", "piano")
        if os.path.isfile(os.path.join(base, f"{name}.wav"))
    }
    if stems:
        return stems
    for root, _dirs, files in os.walk(out_dir):
        for name in ("drums", "bass", "other", "guitar", "piano"):
            if f"{name}.wav" in files:
                stems[name] = os.path.join(root, f"{name}.wav")
    return stems


def extract_vocals(path, work_dir):
    """分离人声轨并返回 16k 单声道 WAV 的 Base64，供分析服务做演唱专项分析。"""
    if not DEMUCS_ENABLED:
        raise RuntimeError("人声分离已关闭（DEMUCS=0）")
    demucs_input = os.path.join(work_dir, "vocal44k.wav")
    run_ffmpeg_to_wav(path, demucs_input, 44100, 2)
    vocal_path = separate_vocals(demucs_input, work_dir)
    if not vocal_path:
        raise RuntimeError("Demucs 未输出人声轨")
    vocal_16k = os.path.join(work_dir, "vocal16k.wav")
    run_ffmpeg_to_wav(vocal_path, vocal_16k, 16000, 1)
    with open(vocal_16k, "rb") as handle:
        data = handle.read()

    # 顺带给这条“人声轨”本身做一次乐器分类：独奏弦乐/管乐会被 Demucs 收进 vocals，
    # 只按音高判断就会把 500Hz 的独奏小提琴读成女声，这里留一份反证
    stem_instruments = None
    try:
        stem_instruments = classify_vocal_stem(vocal_16k)
    except Exception as exc:
        print(f"[asr] 人声轨分类失败：{exc}", file=sys.stderr)

    return {
        "ok": True,
        "filename": "vocals.wav",
        "bytes": len(data),
        "audioBase64": base64.b64encode(data).decode(),
        "stemInstruments": stem_instruments,
    }


def get_speaker_model():
    global SPEAKER_MODEL_INSTANCE, SPEAKER_LOAD_ERROR
    if SPEAKER_MODEL_INSTANCE is not None:
        return SPEAKER_MODEL_INSTANCE
    with SPEAKER_MODEL_LOCK:
        if SPEAKER_MODEL_INSTANCE is not None:
            return SPEAKER_MODEL_INSTANCE
        try:
            # HF_ENDPOINT 等已在本模块顶部、任何 huggingface_hub 导入前设置好
            from speechbrain.inference.speaker import EncoderClassifier
            from speechbrain.utils.fetching import LocalStrategy

            SPEAKER_MODEL_INSTANCE = EncoderClassifier.from_hparams(
                source=SPEAKER_MODEL,
                savedir=SPEAKER_SAVEDIR,
                run_opts={"device": "cpu"},
                # Windows 没开开发者模式时 symlink 会失败，统一用复制
                local_strategy=LocalStrategy.COPY,
            )
            SPEAKER_LOAD_ERROR = None
        except Exception as exc:
            if isinstance(exc, ModuleNotFoundError) and "speechbrain" in str(exc):
                SPEAKER_LOAD_ERROR = (
                    "声纹依赖缺失：未安装 speechbrain/torchaudio；请使用 Whisper 后端，"
                    "或 pip install speechbrain torch torchaudio，或设置 SPEAKER=0 关闭声纹"
                )
                raise RuntimeError(SPEAKER_LOAD_ERROR) from exc
            SPEAKER_LOAD_ERROR = str(exc)
            raise
    return SPEAKER_MODEL_INSTANCE


def speaker_health():
    return {
        "enabled": SPEAKER_ENABLED,
        "model": SPEAKER_MODEL,
        "savedir": SPEAKER_SAVEDIR,
        "loaded": SPEAKER_MODEL_INSTANCE is not None,
        "minActiveSec": SPEAKER_MIN_ACTIVE_SEC,
        "reason": None
        if SPEAKER_ENABLED
        else "Vosk 轻量安装默认关闭声纹；需要时安装 speechbrain torch torchaudio 并设 SPEAKER=1，或改用 Whisper 后端",
        "error": SPEAKER_LOAD_ERROR,
    }


def preload_speaker():
    global SPEAKER_LOAD_ERROR
    try:
        get_speaker_model()
        print("[asr] 声纹模型加载完成", file=sys.stderr)
    except Exception as exc:
        SPEAKER_LOAD_ERROR = str(exc)
        print(f"[asr] 声纹模型加载失败：{exc}", file=sys.stderr)


def trim_active_audio(audio, sample_rate, threshold_db=SPEAKER_ACTIVE_DB):
    """按帧 RMS 裁掉首尾静音，返回 (裁剪后的音频, 有效时长秒)。"""
    import numpy as np

    frame = max(1, int(sample_rate * 0.02))
    count = len(audio) // frame
    if count <= 0:
        return audio[:0], 0.0
    frames = audio[: count * frame].reshape(count, frame)
    rms = np.sqrt(np.mean(frames**2, axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-9)
    active = np.where(db > threshold_db)[0]
    if len(active) == 0:
        return audio[:0], 0.0
    start = max(0, int(active[0]) * frame - frame)
    end = min(len(audio), (int(active[-1]) + 1) * frame + frame)
    return audio[start:end], (end - start) / sample_rate


def extract_speaker_embedding(path, work_dir, source="auto"):
    """提取说话人声纹嵌入；有伴奏时默认先 Demucs 分离人声轨，再提 ECAPA 嵌入。"""
    import numpy as np
    import soundfile as sf
    import torch

    if not SPEAKER_ENABLED:
        raise RuntimeError("声纹功能已关闭（SPEAKER=0）")

    source = str(source or "auto").strip().lower()
    if source not in ("auto", "original", "vocals"):
        raise ValueError("source 只支持 auto / original / vocals")

    mix16k = os.path.join(work_dir, "speaker-mix16k.wav")
    run_ffmpeg_to_wav(path, mix16k, 16000, 1)
    mix_audio, sample_rate = sf.read(mix16k, dtype="float32")
    if mix_audio.ndim > 1:
        mix_audio = mix_audio.mean(axis=1)
    if len(mix_audio) == 0:
        raise RuntimeError("音频为空")

    chosen = mix_audio
    chosen_source = "original"
    vocal_share = None
    warning = None

    if source != "original":
        if not DEMUCS_ENABLED:
            if source == "vocals":
                raise RuntimeError(
                    "Demucs 已关闭（DEMUCS=0），无法分离人声轨；请改用 source=original 或开启 Demucs"
                )
            warning = "Demucs 已关闭（DEMUCS=0），source=auto 直接使用原音频；带伴奏时声纹可能不准"
        else:
            try:
                demucs_input = os.path.join(work_dir, "speaker44k.wav")
                run_ffmpeg_to_wav(path, demucs_input, 44100, 2)
                vocal_path = separate_vocals(demucs_input, work_dir)
                if vocal_path:
                    vocal16k = os.path.join(work_dir, "speaker-vocal16k.wav")
                    run_ffmpeg_to_wav(vocal_path, vocal16k, 16000, 1)
                    vocal_audio, _ = sf.read(vocal16k, dtype="float32")
                    if vocal_audio.ndim > 1:
                        vocal_audio = vocal_audio.mean(axis=1)
                    n = min(len(vocal_audio), len(mix_audio))
                    if n > 0:
                        v_rms = float(np.sqrt(np.mean(vocal_audio[:n] ** 2) + 1e-12))
                        m_rms = float(np.sqrt(np.mean(mix_audio[:n] ** 2) + 1e-12))
                        vocal_share = (v_rms / m_rms) ** 2 if m_rms > 1e-9 else 0.0
                        if source == "vocals" or vocal_share >= 0.01:
                            chosen = vocal_audio
                            chosen_source = "vocals"
                        else:
                            raise RuntimeError(
                                f"未检测到明显人声（人声轨能量占比 {vocal_share * 100:.2f}%），无法提取声纹"
                            )
                elif source == "vocals":
                    raise RuntimeError("Demucs 未输出人声轨")
                else:
                    warning = "Demucs 未输出人声轨，已退回原音频；带伴奏时声纹可能不准"
            except Exception as exc:
                if source == "vocals" or "未检测到明显人声" in str(exc):
                    raise
                warning = f"人声分离失败（{exc}），已退回原音频；带伴奏时声纹可能不准"

    trimmed, active_sec = trim_active_audio(chosen, sample_rate)
    if active_sec < SPEAKER_MIN_ACTIVE_SEC or len(trimmed) == 0:
        raise RuntimeError(
            f"有效人声太短（{active_sec:.2f} 秒，至少需要 {SPEAKER_MIN_ACTIVE_SEC:.1f} 秒），声纹不可靠"
        )

    max_samples = int(SPEAKER_MAX_SEC * sample_rate)
    if len(trimmed) > max_samples:
        trimmed = trimmed[:max_samples]

    peak = float(np.max(np.abs(trimmed)))
    if peak > 0:
        trimmed = trimmed / peak * 0.5

    model = get_speaker_model()
    with SPEAKER_LOCK, torch.no_grad():
        embedding = (
            model.encode_batch(torch.tensor(trimmed, dtype=torch.float32).unsqueeze(0))
            .squeeze()
            .cpu()
            .numpy()
            .astype(np.float32)
        )
    norm = float(np.linalg.norm(embedding))
    if norm > 0:
        embedding = embedding / norm

    return {
        "model": SPEAKER_MODEL,
        "dim": int(embedding.shape[0]),
        "embedding": [round(float(value), 6) for value in embedding],
        "durationSec": round(len(mix_audio) / sample_rate, 2),
        "activeSec": round(active_sec, 2),
        "source": chosen_source,
        "vocalShare": round(vocal_share, 4) if vocal_share is not None else None,
        "warning": warning,
        "device": "cpu",
        "note": "声纹向量用于比较音色相似度，不用于确认身份",
    }


def normalize_language(value):
    """请求级语言提示：空 / auto / detect 视为自动检测，其余小写后透传给 Whisper。"""
    if value is None:
        return None
    text = str(value).strip().lower()
    if text in ("", "auto", "detect", "none"):
        return None
    return text


def transcribe_whisper_file(path, work_dir, language=None, skip_demucs=False):
    model = get_whisper_model()
    request_language = normalize_language(language)
    language_arg = request_language or WHISPER_LANGUAGE_ARG
    input_wav = os.path.join(work_dir, "input16k.wav")
    run_ffmpeg_to_wav(path, input_wav)

    vocal_path = None
    # 语音输入本身就是人声：跳过 Demucs 与 VAD。短录音/带环境噪的语音输入经过
    # 人声分离再 VAD 会被削弱甚至整段丢掉，Whisper 容易在残留片段上胡编。
    if DEMUCS_ENABLED and not skip_demucs:
        try:
            # Demucs 按 44.1kHz 立体声训练，转成它期望的格式效果更稳
            demucs_input = os.path.join(work_dir, "input44k.wav")
            run_ffmpeg_to_wav(path, demucs_input, 44100, 2)
            vocal_path = separate_vocals(demucs_input, work_dir)
        except Exception as exc:
            print(f"[asr] 人声分离失败，改用原音频：{exc}", file=sys.stderr)

    audio_path = vocal_path or input_wav
    if skip_demucs:
        if WHISPER_SPEECH_PROMPT is not None:
            speech_prompt = WHISPER_SPEECH_PROMPT.strip()
        else:
            lang = (language_arg or "").lower()
            if lang.startswith("zh"):
                speech_prompt = "以下是普通话的句子，请用简体中文转写。"
            elif lang.startswith("en"):
                speech_prompt = "Transcribe this English speech."
            else:
                speech_prompt = ""
        initial_prompt = speech_prompt or None
    else:
        initial_prompt = WHISPER_PROMPT or None
    def run_pass(prompt):
        segments_iter, pass_info = model.transcribe(
            audio_path,
            language=language_arg,
            word_timestamps=True,
            # 有干净人声时才用 VAD；没有分离成功时，VAD 容易把歌声当噪声整段丢掉
            vad_filter=bool(vocal_path),
            # 唱歌有长音和弱起，放宽阈值并缩短静音判断，避免整句被跳过
            vad_parameters={
                "threshold": 0.3,
                "min_speech_duration_ms": 100,
                "min_silence_duration_ms": 200,
                "speech_pad_ms": 200,
            },
            beam_size=5,
            condition_on_previous_text=WHISPER_CONDITION,
            initial_prompt=prompt,
        )
        collected = []
        for seg in segments_iter:
            text = (seg.text or "").strip()
            if not text:
                continue
            # Whisper 在静音/弱唱段容易输出固定套话，直接丢掉
            lowered = text.lower()
            if any(pattern in lowered for pattern in WHISPER_BOILERPLATE):
                continue
            words = []
            for word in seg.words or []:
                words.append(
                    {
                        "word": word.word.strip(),
                        "start": round(float(word.start), 3),
                        "end": round(float(word.end), 3),
                        "confidence": round(float(word.probability), 3),
                    }
                )
            confidence = round(sum(w["confidence"] for w in words) / len(words), 3) if words else 0
            collected.append(
                {
                    "start": round(float(seg.start), 3),
                    "end": round(float(seg.end), 3),
                    "text": text,
                    "confidence": confidence,
                    "words": words,
                }
            )
        collected.sort(key=lambda item: item["start"])
        return collected, pass_info

    segments, info = run_pass(initial_prompt)
    if skip_demucs:
        def has_hallucination(items):
            joined = "".join(item["text"] for item in items).lower()
            return any(hint in joined for hint in WHISPER_SPEECH_HALLUCINATION_HINTS)

        if has_hallucination(segments):
            retry_segments, retry_info = run_pass(None)
            if retry_segments and not has_hallucination(retry_segments):
                segments, info = retry_segments, retry_info
            else:
                segments, info = [], retry_info
        if segments:
            average_confidence = sum(item["confidence"] for item in segments) / len(segments)
            # 置信度极低多半是噪声上硬猜出来的；宁可返回空文本也不插入乱码
            if average_confidence < 0.30:
                segments = []
    text = "".join(segment["text"] for segment in segments)
    duration = segments[-1]["end"] if segments else 0
    detected_language = getattr(info, "language", None)
    return {
        "backend": "faster-whisper",
        "model": WHISPER_MODEL,
        "device": WHISPER_DEVICE_RESOLVED or resolve_whisper_device(),
        "demucs": bool(vocal_path),
        "language": detected_language or language_arg or WHISPER_LANGUAGE,
        "languageAuto": language_arg is None,
        "duration": round(duration, 3),
        "text": text,
        "segments": segments,
    }


# ---------------------------------------------------------------------------
# 乐器时间线（AudioSet AST）
# ---------------------------------------------------------------------------

INSTRUMENT_GROUPS = {
    "钢琴": ["Piano", "Electric piano", "Keyboard (musical)", "Organ", "Harpsichord"],
    "弹拨乐": [
        "Guitar",
        "Electric guitar",
        "Acoustic guitar",
        "Steel guitar, slide guitar",
        "Tapping (guitar technique)",
        "Banjo",
        "Mandolin",
        "Sitar",
        "Plucked string instrument",
        "Zither",
    ],
    "贝斯": ["Bass guitar", "Double bass"],
    "弦乐": [
        "Violin, fiddle",
        "Cello",
        "Viola",
        "String section",
        "Bowed string instrument",
        "Harp",
        "Orchestra",
    ],
    "管乐": [
        "Clarinet",
        "Oboe",
        "Bassoon",
        "Saxophone",
        "Trumpet",
        "Trombone",
        "French horn",
        "Brass instrument",
        "Harmonica",
    ],
    "笛子/长笛": ["Flute"],
    # 只保留乐器类标签；Electronic music / Techno 等是曲风，会把整段误判成合成器
    "合成器": ["Synthesizer", "Sampler", "Drum machine"],
    "鼓/打击乐": [
        "Drum kit",
        "Drum",
        "Snare drum",
        "Bass drum",
        "Hi-hat",
        "Cymbal",
        "Tambourine",
        "Maracas",
        "Gong",
        "Wood block",
        "Percussion",
        "Timpani",
    ],
}
INSTRUMENT_LABEL_TO_GROUP = {
    label: group for group, labels in INSTRUMENT_GROUPS.items() for label in labels
}
# 曲风、场景与非乐器标签只用于展示时过滤，不参与判断
INSTRUMENT_IGNORED_LABELS = {
    "Music",
    "Musical instrument",
    "Background music",
    "Theme music",
    "Soundtrack music",
    "Video game music",
    "Music for children",
    "New-age music",
    "Electronic music",
    "Electronica",
    "Techno",
    "House music",
    "Scary music",
    "Sad music",
    "Tender music",
    "Exciting music",
    "Speech",
    "Sound effect",
    "Bang",
}

# 环境声/声音事件：AudioSet 里有很多非乐器标签，按常见中文事件归类，
# 只用于在摘要和时间线里补充“听到了什么声音”，不参与乐器 primary 的判定。
SOUND_EVENT_GROUPS = {
    "电钻": ["Drill", "Power tool", "Jackhammer"],
    "脚步": ["Walk, footsteps"],
    "狗叫": ["Bark", "Dog", "Howl", "Whimper (dog)"],
    "车流": [
        "Traffic noise, roadway noise",
        "Motor vehicle (road)",
        "Car",
        "Truck",
        "Bus",
        "Motorcycle",
    ],
    "鸟叫": ["Bird", "Bird vocalization, bird call, bird song", "Chirp, tweet", "Coo"],
    "猫叫": ["Meow", "Cat", "Purr"],
    "雨声": ["Rain", "Raindrop", "Rain on surface"],
    "雷声": ["Thunder", "Thunderstorm"],
    "风声": ["Wind", "Rustling leaves"],
    # 不把 Waterfall 算进来：白噪声/宽带噪声经分轨后常被 AST 高置信判成 Waterfall
    "水声": ["Water", "Stream", "Ocean", "Waves, surf"],
    "警报": [
        "Siren",
        "Alarm",
        "Smoke detector, smoke alarm",
        "Fire alarm",
        "Police car (siren)",
        "Ambulance (siren)",
        "Fire engine, fire truck (siren)",
    ],
    "掌声": ["Applause"],
    "咳嗽": ["Cough", "Sneeze", "Sniff"],
    "键盘": ["Typing", "Computer keyboard", "Typewriter"],
    "风扇/空调": ["Mechanical fan", "Air conditioning", "Vacuum cleaner", "Hair dryer"],
    "钟声": ["Bell", "Church bell", "Bicycle bell"],
    "敲击": ["Knock"],
    "虫鸣": ["Insect", "Cricket"],
    "动物": ["Animal", "Domestic animals, pets"],
}
SOUND_EVENT_LABEL_TO_GROUP = {
    label: group for group, labels in SOUND_EVENT_GROUPS.items() for label in labels
}
SOUND_EVENT_MIN_SCORE = float(os.environ.get("SOUND_EVENT_MIN_SCORE") or 0.05)


def extract_sound_events(probs, labels):
    """从 AST 概率里提取中文环境声事件；只有组内最佳标签进入原始 top2 才采用，
    避免白噪声被 Waterfall 之类的次要标签误标成水声。"""
    import numpy as np

    order = np.argsort(probs)[::-1]
    top_names = [
        labels[index]
        for index in order
        if labels[index] not in INSTRUMENT_IGNORED_LABELS
    ][:2]
    scores = {}
    members = {}
    for index, probability in enumerate(probs):
        group = SOUND_EVENT_LABEL_TO_GROUP.get(labels[index])
        if not group:
            continue
        scores[group] = scores.get(group, 0.0) + float(probability)
        members.setdefault(group, []).append((labels[index], float(probability)))

    events = []
    for group, score in sorted(scores.items(), key=lambda item: -item[1]):
        if score < SOUND_EVENT_MIN_SCORE:
            continue
        member_labels = [
            name for name, _ in sorted(members[group], key=lambda item: -item[1])
        ]
        if not any(name in top_names for name in member_labels[:2]):
            continue
        events.append(
            {
                "name": group,
                "score": round(score, 3),
                "labels": member_labels[:3],
            }
        )
        if len(events) >= 3:
            break
    return events


def merge_sound_events(first, second):
    merged = {}
    for item in list(first or []) + list(second or []):
        name = item.get("name")
        if not name:
            continue
        current = merged.get(name)
        if current is None or item.get("score", 0) > current.get("score", 0):
            merged[name] = item
    return sorted(merged.values(), key=lambda item: -item.get("score", 0))


def get_instrument_model():
    global INSTRUMENT_MODEL_INSTANCE
    global INSTRUMENT_FEATURE_EXTRACTOR
    global INSTRUMENT_LABELS
    global INSTRUMENT_DEVICE_RESOLVED
    global INSTRUMENT_LOAD_ERROR

    if INSTRUMENT_MODEL_INSTANCE is not None:
        return (
            INSTRUMENT_MODEL_INSTANCE,
            INSTRUMENT_FEATURE_EXTRACTOR,
            INSTRUMENT_LABELS,
            INSTRUMENT_DEVICE_RESOLVED,
        )

    with INSTRUMENT_MODEL_LOCK:
        if INSTRUMENT_MODEL_INSTANCE is not None:
            return (
                INSTRUMENT_MODEL_INSTANCE,
                INSTRUMENT_FEATURE_EXTRACTOR,
                INSTRUMENT_LABELS,
                INSTRUMENT_DEVICE_RESOLVED,
            )
        try:
            os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
            os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
            os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

            import torch
            from transformers import AutoFeatureExtractor, AutoModelForAudioClassification

            device = "cuda" if torch.cuda.is_available() else "cpu"
            feature_extractor = AutoFeatureExtractor.from_pretrained(INSTRUMENT_MODEL)
            model = (
                AutoModelForAudioClassification.from_pretrained(INSTRUMENT_MODEL)
                .to(device)
                .eval()
            )
            INSTRUMENT_FEATURE_EXTRACTOR = feature_extractor
            INSTRUMENT_MODEL_INSTANCE = model
            INSTRUMENT_LABELS = model.config.id2label
            INSTRUMENT_DEVICE_RESOLVED = device
            INSTRUMENT_LOAD_ERROR = None
        except Exception as exc:
            INSTRUMENT_LOAD_ERROR = str(exc)
            raise

    return (
        INSTRUMENT_MODEL_INSTANCE,
        INSTRUMENT_FEATURE_EXTRACTOR,
        INSTRUMENT_LABELS,
        INSTRUMENT_DEVICE_RESOLVED,
    )


def classify_instrument_chunk(part):
    import numpy as np
    import torch

    model, feature_extractor, labels, device = get_instrument_model()
    inputs = feature_extractor(part, sampling_rate=16000, return_tensors="pt")
    inputs = {key: value.to(device) for key, value in inputs.items()}
    with torch.no_grad():
        probs = torch.softmax(model(**inputs).logits, dim=-1)[0].cpu().numpy()

    scores = {}
    for index, probability in enumerate(probs):
        group = INSTRUMENT_LABEL_TO_GROUP.get(labels[index])
        if group:
            scores[group] = scores.get(group, 0.0) + float(probability)
    total = sum(scores.values())
    ranked = sorted(scores.items(), key=lambda item: -item[1])

    raw_labels = [
        {"name": labels[index], "score": round(float(probs[index]), 4)}
        for index in np.argsort(probs)[-8:][::-1]
        if labels[index] not in INSTRUMENT_IGNORED_LABELS
    ][:4]
    events = extract_sound_events(probs, labels)

    if not ranked or total < INSTRUMENT_MIN_STRENGTH:
        return {
            "primary": "不确定",
            "confidence": 0.0,
            "candidates": [{"name": name, "score": 0.0} for name, _ in ranked[:3]],
            "strength": round(total, 4),
            "labels": raw_labels,
            "events": events,
        }

    top = ranked[0]
    return {
        "primary": top[0],
        "confidence": round(top[1] / total, 3),
        "candidates": [
            {"name": name, "score": round(score / total, 3)}
            for name, score in ranked[:3]
        ],
        "strength": round(total, 4),
        "labels": raw_labels,
        "events": events,
    }


def extract_audio_embedding(path, work_dir):
    """提取整段音频的通用嵌入向量（AST AudioSet 隐状态均值池化，L2 归一化）。"""
    import numpy as np
    import soundfile as sf
    import torch

    if not AUDIO_EMBEDDING_ENABLED:
        raise RuntimeError("音频嵌入功能已关闭（AUDIO_EMBEDDING=0）")

    wav_path = os.path.join(work_dir, "embedding16k.wav")
    run_ffmpeg_to_wav(path, wav_path, 16000, 1)
    audio, sample_rate = sf.read(wav_path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    duration = len(audio) / sample_rate
    if duration <= 0:
        raise RuntimeError("音频为空")
    if duration < AUDIO_EMBEDDING_MIN_SEC:
        raise RuntimeError(
            f"音频太短（{duration:.2f} 秒，至少需要 {AUDIO_EMBEDDING_MIN_SEC:.1f} 秒）"
        )

    model, feature_extractor, _labels, device = get_instrument_model()
    window_samples = max(1, int(max(1.0, AUDIO_EMBEDDING_WINDOW_SEC) * sample_rate))
    total_windows = max(1, (len(audio) + window_samples - 1) // window_samples)
    if total_windows <= AUDIO_EMBEDDING_MAX_WINDOWS:
        starts = [index * window_samples for index in range(total_windows)]
    elif AUDIO_EMBEDDING_MAX_WINDOWS <= 1:
        starts = [0]
    else:
        last_start = max(0, len(audio) - window_samples)
        starts = [
            int(round(index * last_start / (AUDIO_EMBEDDING_MAX_WINDOWS - 1)))
            for index in range(AUDIO_EMBEDDING_MAX_WINDOWS)
        ]

    vectors = []
    with INSTRUMENT_LOCK, torch.no_grad():
        for start in starts:
            part = audio[start : start + window_samples]
            if len(part) < max(1, int(AUDIO_EMBEDDING_MIN_SEC * sample_rate)):
                continue
            inputs = feature_extractor(part, sampling_rate=16000, return_tensors="pt")
            inputs = {key: value.to(device) for key, value in inputs.items()}
            pooled = None
            base_model = getattr(model, "audio_spectrogram_transformer", None)
            if base_model is not None:
                try:
                    pooled = base_model(**inputs).pooler_output
                except Exception:
                    pooled = None
            if pooled is None:
                # 老版本 transformers 没有 audio_spectrogram_transformer 时退回隐状态均值池化
                outputs = model(**inputs, output_hidden_states=True)
                if outputs.hidden_states is None:
                    raise RuntimeError("AST 模型没有返回可用的池化输出，无法提取音频嵌入")
                pooled = outputs.hidden_states[-1].mean(dim=1)
            pooled = pooled.squeeze(0).detach().cpu().numpy().astype(np.float32)
            norm = float(np.linalg.norm(pooled))
            if norm > 0:
                pooled = pooled / norm
            vectors.append(pooled)

    if not vectors:
        raise RuntimeError("没有足够的有效音频窗口")
    embedding = np.mean(np.stack(vectors, axis=0), axis=0)
    norm = float(np.linalg.norm(embedding))
    if norm > 0:
        embedding = embedding / norm

    return {
        "model": INSTRUMENT_MODEL,
        "dim": int(embedding.shape[0]),
        "embedding": [round(float(value), 6) for value in embedding],
        "normalized": True,
        "durationSec": round(duration, 2),
        "windows": len(vectors),
        "windowSec": round(max(1.0, AUDIO_EMBEDDING_WINDOW_SEC), 2),
        "device": device,
        "note": "通用音频嵌入（AST 池化表示，768 维 L2 归一化），用于相似度检索/聚类；不等同于人工语义标签",
    }


# 人声轨自身的乐器分类窗口：与乐器时间线同粒度，便于对照
VOCAL_STEM_WINDOW_SEC = 10.0


def classify_vocal_stem(path, window_sec=VOCAL_STEM_WINDOW_SEC):
    """
    给 Demucs 的“人声轨”本身做乐器分类（不再分轨，直接用 AST 判）。

    独奏弦乐/管乐/合成器持续音会被 Demucs 收进 vocals，只按音高判断会读成女声；
    这里按 10 秒窗给出主类与标签，供分析侧判断“这条轨到底像不像人声”。
    """
    import numpy as np
    import soundfile as sf

    audio, sample_rate = sf.read(path, dtype="float32", always_2d=False)
    if audio is None or not len(audio):
        return None
    if getattr(audio, "ndim", 1) > 1:
        audio = audio.mean(axis=1)

    step = int(max(1.0, window_sec) * sample_rate)
    windows = []
    for start in range(0, len(audio), step):
        chunk = audio[start:start + step]
        if len(chunk) < sample_rate:
            break
        windows.append(classify_instrument_chunk(np.asarray(chunk, dtype=np.float32)))
    if not windows:
        return None

    counts = {}
    for result in windows:
        name = result.get("primary") or "不确定"
        counts[name] = counts.get(name, 0) + 1
    primary, hits = max(counts.items(), key=lambda item: item[1])

    label_scores = {}
    for result in windows:
        for label in result.get("labels") or []:
            name = label.get("name")
            score = float(label.get("score") or 0.0)
            if name and score > label_scores.get(name, 0.0):
                label_scores[name] = score

    return {
        "primary": primary,
        "confidence": round(hits / len(windows), 3),
        "strength": round(max((float(result.get("strength") or 0.0) for result in windows), default=0.0), 4),
        "labels": [
            {"name": name, "score": round(score, 4)}
            for name, score in sorted(label_scores.items(), key=lambda item: -item[1])[:6]
        ],
        "windows": len(windows),
    }


def spectral_low_features(part, sample_rate):
    """整窗功率谱的质心（Hz）与 250 Hz 以下能量占比。"""
    import numpy as np

    if part is None or len(part) < 256:
        return 0.0, 0.0
    spectrum = np.abs(np.fft.rfft(np.asarray(part, dtype=np.float32) * np.hanning(len(part)))) ** 2
    freqs = np.fft.rfftfreq(len(part), 1.0 / sample_rate)
    total = float(spectrum[1:].sum()) or 1e-9
    centroid = float((freqs[1:] * spectrum[1:]).sum() / total)
    low_ratio = float(spectrum[(freqs > 0) & (freqs < 250)].sum() / total)
    return centroid, low_ratio


def classify_stems_window(stems, sample_rate, start, end, mix_part=None):
    """按分轨判断一个时间窗：other 轨给主奏乐器，鼓/贝斯按能量占比兜底。"""
    import numpy as np

    begin = int(start * sample_rate)
    finish = int(end * sample_rate)
    parts = {}
    for name, data in stems.items():
        segment = data[begin:finish]
        if len(segment) >= sample_rate:
            parts[name] = segment
    if "other" not in parts and "drums" not in parts:
        return None

    def rms(values):
        return float(np.sqrt(np.mean(np.asarray(values, dtype=np.float64) ** 2)))

    energies = {name: rms(part) for name, part in parts.items()}
    total_energy = sum(energies.values()) or 1e-9
    shares = {name: value / total_energy for name, value in energies.items()}

    other_result = classify_instrument_chunk(parts["other"]) if "other" in parts else None
    drums_share = shares.get("drums", 0.0)
    bass_share = shares.get("bass", 0.0)

    # 6 轨模型会单独拆出 guitar / piano：用分轨结果纠正“吉他听成钢琴”
    guitar_result = None
    piano_result = None
    if "guitar" in parts and shares.get("guitar", 0.0) >= 0.03:
        guitar_result = classify_instrument_chunk(parts["guitar"])
    if "piano" in parts and shares.get("piano", 0.0) >= 0.03:
        piano_result = classify_instrument_chunk(parts["piano"])
    guitar_ok = bool(
        guitar_result
        and guitar_result["primary"] == "弹拨乐"
        and guitar_result["strength"] >= INSTRUMENT_MIN_STRENGTH
    )
    piano_ok = bool(
        piano_result
        and piano_result["primary"] == "钢琴"
        and piano_result["strength"] >= INSTRUMENT_MIN_STRENGTH
    )

    result = None
    if guitar_ok and (not piano_ok or guitar_result["strength"] >= piano_result["strength"]):
        result = guitar_result
    elif piano_ok:
        result = piano_result
    elif other_result and other_result["primary"] != "不确定":
        result = other_result
    elif drums_share >= 0.3 and "drums" in parts:
        drums_result = classify_instrument_chunk(parts["drums"])
        result = {
            "primary": "鼓/打击乐",
            "confidence": round(min(0.95, drums_share), 3),
            "candidates": [{"name": "鼓/打击乐", "score": round(drums_share, 3)}],
            "strength": drums_result["strength"],
            "labels": drums_result["labels"],
            "events": drums_result.get("events", []),
        }
    elif bass_share >= 0.25 and "bass" in parts:
        bass_result = classify_instrument_chunk(parts["bass"])
        if (
            bass_result["primary"] == "贝斯"
            and bass_result["strength"] >= INSTRUMENT_MIN_STRENGTH
            and bass_result["confidence"] >= INSTRUMENT_BASS_MIN_CONFIDENCE
        ):
            result = bass_result
        else:
            # 低音能量高不等于贝斯：低音钢琴/大提琴也会被分到 bass 轨。
            # 返回 None，让调用方用原混音窗再做一次整曲分类。
            return None
    else:
        result = {
            "primary": "不确定",
            "confidence": 0.0,
            "candidates": other_result["candidates"] if other_result else [],
            "strength": other_result["strength"] if other_result else 0.0,
            "labels": other_result["labels"] if other_result else [],
            "events": other_result.get("events", []) if other_result else [],
        }

    result = dict(result)
    result.setdefault("events", [])
    if result["primary"] == "弹拨乐" and mix_part is not None:
        centroid, low_ratio = spectral_low_features(mix_part, sample_rate)
        bass_candidate = next(
            (item for item in (result.get("candidates") or []) if item.get("name") == "贝斯"),
            None,
        )
        bass_score = float(bass_candidate.get("score") or 0.0) if bass_candidate else 0.0
        if (
            low_ratio >= INSTRUMENT_BASS_LOW_RATIO
            and centroid <= INSTRUMENT_BASS_MAX_CENTROID
            and bass_score >= 0.05
        ):
            result["primary"] = "贝斯"
            result["confidence"] = round(bass_score, 3)
            result["candidates"] = [{"name": "贝斯", "score": round(bass_score, 3)}] + [
                item for item in (result.get("candidates") or []) if item.get("name") != "贝斯"
            ]
    result["stems"] = {name: round(value, 3) for name, value in shares.items()}
    return result


def analyze_instruments(path, work_dir):
    import numpy as np
    import soundfile as sf

    if not INSTRUMENTS_ENABLED:
        raise RuntimeError("乐器识别已关闭（INSTRUMENTS=0）")

    wav_path = os.path.join(work_dir, "instruments16k.wav")
    run_ffmpeg_to_wav(path, wav_path, 16000, 1)
    audio, sample_rate = sf.read(wav_path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    duration = len(audio) / sample_rate
    if duration <= 0:
        raise RuntimeError("音频为空")

    stems = {}
    if DEMUCS_ENABLED and INSTRUMENT_STEMS_ENABLED:
        demucs_input = os.path.join(work_dir, "instruments44k.wav")
        try:
            # Demucs 按 44.1kHz 立体声训练
            run_ffmpeg_to_wav(path, demucs_input, 44100, 2)
            try:
                stem_paths = separate_stems(demucs_input, work_dir, INSTRUMENT_STEM_MODEL)
            except Exception as exc:
                if INSTRUMENT_STEM_MODEL == DEMUCS_MODEL:
                    raise
                print(f"[asr] {INSTRUMENT_STEM_MODEL} 不可用，回退 {DEMUCS_MODEL}：{exc}", file=sys.stderr)
                stem_paths = separate_stems(demucs_input, work_dir, DEMUCS_MODEL)
            for name, stem_path in stem_paths.items():
                stem_16k = os.path.join(work_dir, f"stem-{name}-16k.wav")
                run_ffmpeg_to_wav(stem_path, stem_16k, 16000, 1)
                stem_audio, _ = sf.read(stem_16k, dtype="float32")
                if stem_audio.ndim > 1:
                    stem_audio = stem_audio.mean(axis=1)
                stems[name] = stem_audio
        except Exception as exc:
            print(f"[asr] 分轨失败，回退整曲分类：{exc}", file=sys.stderr)
            stems = {}

    step = max(5.0, float(INSTRUMENT_WINDOW_SEC))
    segments = []
    with INSTRUMENT_LOCK:
        for start in range(0, int(duration), int(step)):
            end = min(duration, start + step)
            part = audio[int(start * sample_rate) : int(end * sample_rate)]
            if len(part) < sample_rate:
                continue
            result = (
                classify_stems_window(stems, sample_rate, start, end, part) if stems else None
            )
            if result is None:
                result = classify_instrument_chunk(part)
            segment = {
                "start": round(start, 1),
                "end": round(end, 1),
                **result,
            }
            last = segments[-1] if segments else None
            if (
                last
                and last["primary"] == segment["primary"]
                and abs(last["end"] - segment["start"]) < 0.6
            ):
                last["end"] = segment["end"]
                last["confidence"] = max(last["confidence"], segment["confidence"])
                if segment["strength"] > last["strength"]:
                    last["candidates"] = segment["candidates"]
                    last["labels"] = segment["labels"]
                last["strength"] = max(last["strength"], segment["strength"])
                last["events"] = merge_sound_events(
                    last.get("events"), segment.get("events")
                )
            else:
                segments.append(segment)

    known = [item for item in segments if item["primary"] != "不确定"]
    durations = {}
    for item in known:
        durations[item["primary"]] = durations.get(item["primary"], 0.0) + (
            item["end"] - item["start"]
        )
    total_duration = sum(durations.values())
    ranked_groups = sorted(durations.items(), key=lambda item: -item[1])
    segment_total = sum(max(0.0, item["end"] - item["start"]) for item in segments) or duration
    event_seconds = {}
    for item in segments:
        span = max(0.0, item["end"] - item["start"])
        for event in item.get("events") or []:
            name = event.get("name")
            if name:
                event_seconds[name] = event_seconds.get(name, 0.0) + span
    events_summary = [
        {
            "name": name,
            "seconds": round(seconds, 1),
            "score": round(seconds / max(segment_total, 0.001), 3),
        }
        for name, seconds in sorted(event_seconds.items(), key=lambda item: -item[1])[:6]
    ]
    if ranked_groups:
        primary, primary_duration = ranked_groups[0]
        instruments = {
            "primary": primary,
            "confidence": round(primary_duration / total_duration, 3),
            "candidates": [
                {
                    "name": name,
                    "seconds": round(seconds, 1),
                    "score": round(seconds / total_duration, 3),
                }
                for name, seconds in ranked_groups[:4]
            ],
            "detected": [
                name
                for name, seconds in ranked_groups
                if seconds / total_duration >= 0.1
            ],
            "events": events_summary,
            "source": "ast",
        }
    else:
        instruments = {
            "primary": "不确定",
            "confidence": 0,
            "candidates": [],
            "detected": [],
            "events": events_summary,
            "source": "ast",
        }

    return {
        "backend": "ast",
        "model": INSTRUMENT_MODEL,
        "windowSec": step,
        "duration": round(duration, 1),
        "stems": sorted(stems.keys()),
        "segments": segments,
        "events": events_summary,
        "instruments": instruments,
        "error": INSTRUMENT_LOAD_ERROR,
    }


# ---------------------------------------------------------------------------
# HTTP 服务
# ---------------------------------------------------------------------------

def instrument_health():
    return {
        "enabled": INSTRUMENTS_ENABLED,
        "model": INSTRUMENT_MODEL,
        "loaded": INSTRUMENT_MODEL_INSTANCE is not None,
        "device": INSTRUMENT_DEVICE_RESOLVED,
        "windowSec": INSTRUMENT_WINDOW_SEC,
        "minStrength": INSTRUMENT_MIN_STRENGTH,
        "stems": DEMUCS_ENABLED and INSTRUMENT_STEMS_ENABLED,
        "stemModel": INSTRUMENT_STEM_MODEL if INSTRUMENT_STEMS_ENABLED else None,
        "error": INSTRUMENT_LOAD_ERROR,
    }


def embedding_health():
    return {
        "enabled": AUDIO_EMBEDDING_ENABLED,
        "model": INSTRUMENT_MODEL,
        "loaded": INSTRUMENT_MODEL_INSTANCE is not None,
        "device": INSTRUMENT_DEVICE_RESOLVED,
        "windowSec": max(1.0, AUDIO_EMBEDDING_WINDOW_SEC),
        "maxWindows": AUDIO_EMBEDDING_MAX_WINDOWS,
        "minSec": AUDIO_EMBEDDING_MIN_SEC,
        "error": INSTRUMENT_LOAD_ERROR,
    }


def health_payload():
    base = {
        "ok": True,
        "instruments": instrument_health(),
        "audioEmbedding": embedding_health(),
        "speaker": speaker_health(),
    }
    if BACKEND == "whisper":
        return {
            **base,
            "backend": "faster-whisper",
            "model": WHISPER_MODEL,
            "modelPath": resolve_whisper_model(),
            "device": WHISPER_DEVICE_RESOLVED or resolve_whisper_device(),
            "demucs": DEMUCS_ENABLED,
            "demucsModel": DEMUCS_MODEL if DEMUCS_ENABLED else None,
            "language": WHISPER_LANGUAGE,
            "languageAuto": WHISPER_LANGUAGE_ARG is None,
            "conditionOnPreviousText": WHISPER_CONDITION,
            "loaded": WHISPER_MODEL_INSTANCE is not None,
            "error": LOAD_ERROR,
        }
    return {
        **base,
        "backend": "vosk",
        "model": os.path.basename(VOSK_MODEL_PATH),
        "modelPath": VOSK_MODEL_PATH,
        "loaded": VOSK_MODEL is not None,
        "error": LOAD_ERROR,
    }


def transcribe_file(path, work_dir, language=None, skip_demucs=False):
    if BACKEND == "whisper":
        return transcribe_whisper_file(path, work_dir, language, skip_demucs)
    return transcribe_vosk_file(path)


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.end_headers()

    def do_GET(self):
        if self.path.split("?")[0] != "/health":
            self._send(404, {"ok": False, "error": "Not found"})
            return
        self._send(200, health_payload())

    def do_POST(self):
        path = self.path.split("?")[0]
        if path not in (
            "/transcribe",
            "/instruments",
            "/vocal",
            "/speaker/embedding",
            "/audio/embedding",
        ):
            self._send(404, {"ok": False, "error": "Not found"})
            return
        if path == "/speaker/embedding" and not SPEAKER_ENABLED:
            self._send(
                503,
                {
                    "ok": False,
                    "error": "声纹功能未启用：Vosk 轻量安装默认关闭（安装 speechbrain torch torchaudio 并设 SPEAKER=1，或改用 Whisper 后端）",
                },
            )
            return
        if path == "/audio/embedding" and not AUDIO_EMBEDDING_ENABLED:
            self._send(503, {"ok": False, "error": "音频嵌入功能已关闭（AUDIO_EMBEDDING=0）"})
            return

        work_dir = None
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_AUDIO * 2:
                raise ValueError("请求体为空或过大")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            audio_b64 = payload.get("audioBase64")
            if not audio_b64:
                raise ValueError("缺少 audioBase64")
            audio = base64.b64decode(audio_b64)
            if not audio:
                raise ValueError("媒体数据为空")
            if len(audio) > MAX_AUDIO:
                raise ValueError("媒体文件过大（音频/视频上限 40MB）")

            filename = str(payload.get("filename") or "audio.bin")
            ext = os.path.splitext(filename)[1][:10] or ".bin"
            work_dir = tempfile.mkdtemp(prefix="ai-hear-asr-")
            input_path = os.path.join(work_dir, f"{uuid.uuid4().hex}{ext}")
            with open(input_path, "wb") as handle:
                handle.write(audio)

            if path == "/instruments":
                result = analyze_instruments(input_path, work_dir)
            elif path == "/audio/embedding":
                result = extract_audio_embedding(input_path, work_dir)
            elif path == "/vocal":
                result = extract_vocals(input_path, work_dir)
            elif path == "/speaker/embedding":
                result = extract_speaker_embedding(
                    input_path, work_dir, payload.get("source")
                )
            else:
                # 单 worker，避免并发占满显存
                skip_demucs = bool(payload.get("speech")) or payload.get("demucs") is False
                with TRANSCRIBE_LOCK:
                    result = transcribe_file(input_path, work_dir, payload.get("language"), skip_demucs)

            self._send(200, {"ok": True, **result})
        except Exception as exc:
            status = 503 if path == "/speaker/embedding" and "声纹依赖缺失" in str(exc) else 500
            self._send(status, {"ok": False, "error": str(exc)})
        finally:
            if work_dir:
                shutil.rmtree(work_dir, ignore_errors=True)

    def log_message(self, fmt, *args):
        sys.stderr.write("[asr] " + (fmt % args) + "\n")


def preload_instruments():
    global INSTRUMENT_LOAD_ERROR
    try:
        get_instrument_model()
        print("[asr] 乐器模型加载完成", file=sys.stderr)
    except Exception as exc:
        INSTRUMENT_LOAD_ERROR = str(exc)
        print(f"[asr] 乐器模型加载失败：{exc}", file=sys.stderr)


def preload_model():
    global LOAD_ERROR
    try:
        if BACKEND == "whisper":
            get_whisper_model()
        else:
            get_vosk_model()
        print("[asr] 模型加载完成", file=sys.stderr)
    except Exception as exc:
        LOAD_ERROR = str(exc)
        print(f"[asr] 模型加载失败：{exc}", file=sys.stderr)
    finally:
        if INSTRUMENTS_ENABLED:
            preload_instruments()
        if SPEAKER_ENABLED:
            preload_speaker()


def main():
    threading.Thread(target=preload_model, daemon=True).start()

    server = ThreadingHTTPServer((HOST, PORT), Handler)
    if BACKEND == "whisper":
        print(f"[asr] faster-whisper ASR server on http://{HOST}:{PORT}", file=sys.stderr)
        print(
            f"[asr] model: {WHISPER_MODEL} device: {WHISPER_DEVICE} demucs: {DEMUCS_ENABLED}",
            file=sys.stderr,
        )
    else:
        print(f"[asr] Vosk ASR server on http://{HOST}:{PORT}", file=sys.stderr)
        print(f"[asr] model: {VOSK_MODEL_PATH}", file=sys.stderr)
    server.serve_forever()


if __name__ == "__main__":
    main()
