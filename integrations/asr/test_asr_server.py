"""ASR 服务纯逻辑单元测试（不加载任何模型/不依赖 torch/transformers）。

覆盖：
  - 语种路由（auto 后端：zh/ja -> funasr，其他/低置信 -> whisper）
  - 英文 segment 拼接空格、中文不插空格
  - Fun-ASR token/概率聚句、时间戳线性估算与置信度口径
  - AST 乐器标签映射与分轨窗口判定优先级（显存/模型之外的核心逻辑）
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import asr_server as asr  # noqa: E402


class JoinAndRouteTests(unittest.TestCase):
    def test_join_segments_text_english_adds_space(self):
        segments = [
            {"text": "Never lose my heart"},
            {"text": "You're there now"},
            {"text": "in my mind's eye"},
        ]
        self.assertEqual(
            asr.join_segments_text(segments),
            "Never lose my heart You're there now in my mind's eye",
        )

    def test_join_segments_text_chinese_no_space(self):
        segments = [{"text": "今天天气"}, {"text": "很好。"}]
        self.assertEqual(asr.join_segments_text(segments), "今天天气很好。")

    def test_join_segments_text_punctuation_boundary(self):
        self.assertEqual(
            asr.join_segments_text([{"text": "Hello."}, {"text": "World"}]), "Hello. World"
        )
        self.assertEqual(
            asr.join_segments_text([{"text": "Hello"}, {"text": "，世界"}]), "Hello，世界"
        )

    def test_join_segments_text_skips_empty(self):
        self.assertEqual(
            asr.join_segments_text([{"text": " "}, {"text": "abc"}, {"text": ""}]), "abc"
        )
        self.assertEqual(asr.join_segments_text([]), "")

    def test_normalize_language(self):
        self.assertIsNone(asr.normalize_language(None))
        self.assertIsNone(asr.normalize_language(" auto "))
        self.assertIsNone(asr.normalize_language("detect"))
        self.assertEqual(asr.normalize_language(" ZH-CN "), "zh-cn")

    def test_route_engine_for_language(self):
        for lang in ("zh", "zh-CN", "cmn", "yue", "wuu", "nan", "hak", "ja", "ja-JP"):
            self.assertEqual(asr.route_engine_for_language(lang, 0.99), "funasr", lang)
        for lang in ("en", "en-US", "ko", "fr", "", None):
            self.assertEqual(asr.route_engine_for_language(lang, 0.99), "whisper", str(lang))
        # 低置信语种判别回退 Whisper，避免把英文歌错送进 Fun-ASR
        self.assertEqual(asr.route_engine_for_language("zh", 0.49), "whisper")
        self.assertEqual(asr.route_engine_for_language("zh", 0.5), "funasr")


class TranscribeAutoRouteTests(unittest.TestCase):
    def setUp(self):
        self._orig = {
            name: getattr(asr, name)
            for name in (
                "run_ffmpeg_to_wav",
                "detect_language_with_langid",
                "prepare_engine_for_route",
                "transcribe_whisper_file",
                "transcribe_funasr_file",
                "WHISPER_LANGUAGE_ARG",
                "LANGID_MIN_PROBABILITY",
            )
        }
        asr.WHISPER_LANGUAGE_ARG = None
        asr.LANGID_MIN_PROBABILITY = 0.5
        self.calls = []

    def tearDown(self):
        for name, value in self._orig.items():
            setattr(asr, name, value)

    def _wire(self, detected):
        asr.run_ffmpeg_to_wav = lambda src, dst, *a, **k: None
        self.detect_calls = []

        def fake_detect(path):
            self.detect_calls.append(path)
            if isinstance(detected, Exception):
                raise detected
            return detected

        asr.detect_language_with_langid = fake_detect
        asr.prepare_engine_for_route = lambda route: self.calls.append(("prepare", route))

        def fake_whisper(path, work_dir, language=None, skip_demucs=False):
            self.calls.append(("whisper", language, skip_demucs))
            return {"text": "english", "segments": []}

        def fake_funasr(path, work_dir, language=None, skip_demucs=False):
            self.calls.append(("funasr", language, skip_demucs))
            return {"text": "中文", "segments": []}

        asr.transcribe_whisper_file = fake_whisper
        asr.transcribe_funasr_file = fake_funasr

    def test_auto_detect_zh_routes_funasr(self):
        self._wire(("zh", 0.976))
        with tempfile.TemporaryDirectory() as tmp:
            result = asr.transcribe_auto_file("song.m4a", tmp)
        self.assertEqual(result["engine"], "funasr")
        self.assertEqual(result["routedBy"], "auto")
        self.assertEqual(result["languageDetected"], "zh")
        self.assertEqual(result["languageProbability"], 0.976)
        self.assertTrue(result.get("languageAuto"))
        self.assertEqual(self.calls[0], ("prepare", "funasr"))
        self.assertEqual(self.calls[1][0], "funasr")
        self.assertEqual(len(self.detect_calls), 1)

    def test_auto_detect_en_routes_whisper(self):
        self._wire(("en", 0.9))
        with tempfile.TemporaryDirectory() as tmp:
            result = asr.transcribe_auto_file("song.m4a", tmp)
        self.assertEqual(result["engine"], "whisper")
        self.assertEqual(result["languageDetected"], "en")
        self.assertEqual(self.calls[0], ("prepare", "whisper"))
        self.assertEqual(self.calls[1][0], "whisper")

    def test_low_language_confidence_falls_back_to_whisper(self):
        self._wire(("zh", 0.4))
        with tempfile.TemporaryDirectory() as tmp:
            result = asr.transcribe_auto_file("song.m4a", tmp)
        self.assertEqual(result["engine"], "whisper")
        self.assertEqual(result["languageProbability"], 0.4)

    def test_language_detect_failure_falls_back_to_whisper(self):
        self._wire(RuntimeError("boom"))
        with tempfile.TemporaryDirectory() as tmp:
            result = asr.transcribe_auto_file("song.m4a", tmp)
        self.assertEqual(result["engine"], "whisper")
        self.assertIsNone(result["languageDetected"])
        self.assertIsNone(result["languageProbability"])

    def test_speech_request_forces_whisper_without_langid(self):
        self._wire(("zh", 0.99))
        with tempfile.TemporaryDirectory() as tmp:
            result = asr.transcribe_auto_file("speech.wav", tmp, skip_demucs=True)
        self.assertEqual(result["engine"], "whisper")
        self.assertEqual(self.detect_calls, [])
        self.assertEqual(self.calls[0], ("prepare", "whisper"))
        self.assertEqual(self.calls[1], ("whisper", None, True))

    def test_explicit_zh_language_skips_langid_and_routes_funasr(self):
        self._wire(("en", 0.99))
        with tempfile.TemporaryDirectory() as tmp:
            result = asr.transcribe_auto_file("song.m4a", tmp, language="zh-CN")
        self.assertEqual(result["engine"], "funasr")
        self.assertEqual(result["languageDetected"], "zh-cn")
        self.assertEqual(result["languageProbability"], 1.0)
        self.assertEqual(self.detect_calls, [])
        self.assertNotIn("languageAuto", result)


class FunAsrSegmentsTests(unittest.TestCase):
    def test_is_cjk(self):
        self.assertTrue(asr._funasr_is_cjk("中"))
        self.assertFalse(asr._funasr_is_cjk("A"))
        self.assertFalse(asr._funasr_is_cjk("，"))

    def test_empty_tokens(self):
        self.assertEqual(asr.funasr_tokens_to_segments([]), [])

    def test_chinese_sentence_confidence_and_timing(self):
        tokens = [
            {"token": "今天", "probability": 0.9},
            {"token": "天气", "probability": 0.8},
            {"token": "很好。", "probability": 0.7},
        ]
        segs = asr.funasr_tokens_to_segments(tokens, offset_sec=10.0, duration=12.0)
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.assertEqual(seg["text"], "今天天气很好。")
        # 标点不算置信度，只平均 6 个可见字
        self.assertAlmostEqual(seg["confidence"], round((0.9 * 2 + 0.8 * 2 + 0.7 * 2) / 6, 3), places=3)
        self.assertEqual(len(seg["words"]), 6)
        # 时间戳按非空白字符数（6 个汉字 + 1 个句号）均分 12 秒，偏移 10 秒起
        unit = 12.0 / 7
        self.assertAlmostEqual(seg["start"], 10.0, places=3)
        self.assertAlmostEqual(seg["words"][0]["start"], 10.0, places=3)
        self.assertAlmostEqual(seg["words"][0]["end"], round(10 + unit, 3), places=3)
        self.assertAlmostEqual(seg["words"][-1]["start"], round(10 + 5 * unit, 3), places=3)
        self.assertAlmostEqual(seg["words"][-1]["end"], round(10 + 6 * unit, 3), places=3)
        self.assertAlmostEqual(seg["end"], round(10 + 6 * unit, 3), places=3)

    def test_sentence_splits_on_end_punctuation(self):
        tokens = [
            {"token": "第一句。", "probability": 0.9},
            {"token": "第二句！", "probability": 0.8},
            {"token": "第三句", "probability": 0.7},
        ]
        segs = asr.funasr_tokens_to_segments(tokens, offset_sec=0.0, duration=9.0)
        self.assertEqual([s["text"] for s in segs], ["第一句。", "第二句！", "第三句"])
        self.assertEqual([round(s["confidence"], 1) for s in segs], [0.9, 0.8, 0.7])
        # 时间戳不重叠且递增
        self.assertLessEqual(segs[0]["end"], segs[1]["start"] + 1e-6)
        self.assertLessEqual(segs[1]["end"], segs[2]["start"] + 1e-6)

    def test_probability_is_clamped(self):
        segs = asr.funasr_tokens_to_segments(
            [{"token": "你好", "probability": 1.7}], offset_sec=0.0, duration=2.0
        )
        self.assertEqual(segs[0]["confidence"], 1.0)
        segs = asr.funasr_tokens_to_segments(
            [{"token": "你好", "probability": -0.2}], offset_sec=0.0, duration=2.0
        )
        self.assertEqual(segs[0]["confidence"], 0.0)

    def test_english_sentence_split(self):
        tokens = [
            {"token": "Hello, world. ", "probability": 0.9},
            {"token": "How are you?", "probability": 0.8},
        ]
        segs = asr.funasr_tokens_to_segments(tokens, offset_sec=0.0, duration=8.0)
        self.assertGreaterEqual(len(segs), 2)
        self.assertEqual(segs[0]["text"], "Hello, world.")
        self.assertEqual(segs[-1]["text"], "How are you?")


class InstrumentMappingTests(unittest.TestCase):
    def test_label_group_mapping(self):
        by_label = {}
        for group, labels in asr.INSTRUMENT_GROUPS.items():
            for label in labels:
                self.assertNotIn(label, by_label, f"重复映射：{label}")
                by_label[label] = group
        self.assertEqual(by_label["Keyboard (musical)"], "合成器")
        self.assertEqual(by_label["Synthesizer"], "合成器")
        self.assertEqual(by_label["Drum machine"], "合成器")
        self.assertEqual(by_label["Piano"], "钢琴")
        self.assertEqual(by_label["Electric piano"], "钢琴")
        self.assertEqual(by_label["Wind instrument, woodwind instrument"], "管乐")
        self.assertEqual(by_label["Flute"], "笛子/长笛")
        self.assertEqual(by_label["Bass guitar"], "贝斯")
        self.assertEqual(by_label["Electric guitar"], "弹拨乐")


class ClassifyStemsWindowTests(unittest.TestCase):
    SR = 16000

    def setUp(self):
        self._orig_classify = asr.classify_instrument_chunk
        self._orig_share = asr.INSTRUMENT_STEM_MIN_SHARE
        self._orig_strength = asr.INSTRUMENT_MIN_STRENGTH
        asr.INSTRUMENT_STEM_MIN_SHARE = 0.2
        asr.INSTRUMENT_MIN_STRENGTH = 0.03

    def tearDown(self):
        asr.classify_instrument_chunk = self._orig_classify
        asr.INSTRUMENT_STEM_MIN_SHARE = self._orig_share
        asr.INSTRUMENT_MIN_STRENGTH = self._orig_strength

    def _arr(self, marker):
        import numpy as np

        return np.full(self.SR, marker, dtype=np.float32)

    def _res(self, primary, strength=0.2, confidence=0.6):
        return {
            "primary": primary,
            "confidence": confidence,
            "candidates": [{"name": primary, "score": confidence}],
            "strength": strength,
            "labels": [],
            "events": [],
        }

    def test_low_share_guitar_ignored_uses_mix_result(self):
        import numpy as np

        # guitar 占 1/(1+19)=5%，低于 20% 不采信；原混音判成合成器
        results = {
            1: self._res("弹拨乐", strength=0.9),
            19: self._res("钢琴"),
            100: self._res("合成器", strength=0.5),
        }
        asr.classify_instrument_chunk = lambda part: dict(results[int(round(float(part[0])))])
        stems = {"guitar": self._arr(1), "other": self._arr(19)}
        mix = np.full(self.SR, 100, dtype=np.float32)
        out = asr.classify_stems_window(stems, self.SR, 0, 1, mix_part=mix)
        self.assertEqual(out["primary"], "合成器")
        self.assertAlmostEqual(out["stems"]["guitar"], 0.05, places=3)

    def test_high_share_guitar_overrides_mix(self):
        results = {
            30: self._res("弹拨乐", strength=0.5),
            70: self._res("不确定", strength=0.0),
            100: self._res("合成器", strength=0.8),
        }
        asr.classify_instrument_chunk = lambda part: dict(results[int(round(float(part[0])))])
        import numpy as np

        stems = {"guitar": self._arr(30), "other": self._arr(70)}
        mix = np.full(self.SR, 100, dtype=np.float32)
        out = asr.classify_stems_window(stems, self.SR, 0, 1, mix_part=mix)
        self.assertEqual(out["primary"], "弹拨乐")

    def test_mix_uncertain_falls_back_to_drums(self):
        import numpy as np

        results = {
            40: self._res("鼓/打击乐", strength=0.1),
            10: self._res("弹拨乐"),
            100: self._res("不确定", strength=0.0),
        }
        asr.classify_instrument_chunk = lambda part: dict(results[int(round(float(part[0])))])
        stems = {"drums": self._arr(40), "other": self._arr(10)}
        mix = np.full(self.SR, 100, dtype=np.float32)
        out = asr.classify_stems_window(stems, self.SR, 0, 1, mix_part=mix)
        self.assertEqual(out["primary"], "鼓/打击乐")
        self.assertAlmostEqual(out["confidence"], 0.8, places=3)

    def test_drums_only_win_when_not_smaller_than_other(self):
        import numpy as np

        results = {
            30: self._res("鼓/打击乐", strength=0.1),
            40: self._res("弹拨乐"),
            100: self._res("不确定", strength=0.0),
        }
        asr.classify_instrument_chunk = lambda part: dict(results[int(round(float(part[0])))])
        stems = {"drums": self._arr(30), "other": self._arr(40)}
        mix = np.full(self.SR, 100, dtype=np.float32)
        out = asr.classify_stems_window(stems, self.SR, 0, 1, mix_part=mix)
        self.assertEqual(out["primary"], "弹拨乐")

    def test_bass_stem_requires_ast_bass_evidence(self):
        import numpy as np

        results = {
            50: self._res("贝斯", strength=0.3, confidence=0.6),
            10: self._res("不确定", strength=0.0),
            100: self._res("不确定", strength=0.0),
        }
        asr.classify_instrument_chunk = lambda part: dict(results[int(round(float(part[0])))])
        stems = {"bass": self._arr(50), "other": self._arr(10)}
        mix = np.full(self.SR, 100, dtype=np.float32)
        out = asr.classify_stems_window(stems, self.SR, 0, 1, mix_part=mix)
        self.assertEqual(out["primary"], "贝斯")

        # bass 轨 AST 不认贝斯时返回 None，让调用方回退整曲混音分类
        results[50] = self._res("钢琴", strength=0.3, confidence=0.6)
        out = asr.classify_stems_window(stems, self.SR, 0, 1, mix_part=mix)
        self.assertIsNone(out)

    def test_spectral_low_features(self):
        import numpy as np

        t = np.arange(self.SR) / self.SR
        low = np.sin(2 * np.pi * 100 * t).astype(np.float32)
        centroid, low_ratio = asr.spectral_low_features(low, self.SR)
        self.assertLess(centroid, 230)
        self.assertGreater(low_ratio, 0.8)


if __name__ == "__main__":
    unittest.main()
