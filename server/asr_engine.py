"""Real-time & Pre-Cache GPU Whisper ASR engine with timestamped segments and hallucination filtering."""

from __future__ import annotations

import logging
import os
import re
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Deque, Dict, List, Optional, Tuple

import numpy as np

logger = logging.getLogger("ylst.asr")


def register_cuda_dll_directories() -> List[str]:
    """Ensure pip-installed nvidia-cublas-cu12 / nvidia-cudnn-cu12 DLLs are discoverable on Windows."""
    added: List[str] = []
    if sys.platform != "win32":
        return added

    candidate_roots = [
        Path(sys.prefix) / "Lib" / "site-packages" / "nvidia",
        Path(sys.base_prefix) / "Lib" / "site-packages" / "nvidia",
    ]
    cuda_path = os.environ.get("CUDA_PATH")
    if cuda_path:
        candidate_roots.append(Path(cuda_path))

    seen: set[str] = set()
    for root in candidate_roots:
        if not root.exists():
            continue
        bin_dirs: List[Path] = []
        if (root / "bin").is_dir():
            bin_dirs.append(root / "bin")
        for sub in root.glob("*/bin"):
            if sub.is_dir():
                bin_dirs.append(sub)
        for bdir in bin_dirs:
            resolved = str(bdir.resolve())
            if resolved in seen:
                continue
            seen.add(resolved)
            try:
                os.add_dll_directory(resolved)
            except (AttributeError, OSError):
                pass
            if resolved not in os.environ.get("PATH", ""):
                os.environ["PATH"] = resolved + os.pathsep + os.environ.get("PATH", "")
            added.append(resolved)
    return added


_CUDA_DIRS = register_cuda_dll_directories()

import ctranslate2  # noqa: E402
from faster_whisper import WhisperModel  # noqa: E402

SAMPLE_RATE = 16000

HALLUCINATION_EXACT = {
    "ご視聴ありがとうございました",
    "ご視聴ありがとうございました。",
    "ご視聴ありがとうございます",
    "ご視聴ありがとうございます。",
    "チャンネル登録よろしくお願いします",
    "チャンネル登録よろしくお願いします。",
    "チャンネル登録お願いします",
    "チャンネル登録お願いします。",
    "字幕制作",
    "おやすみなさい",
    "ありがとうございました",
    "ありがとうございました。",
    "thank you for watching",
    "thank you for watching.",
    "thanks for watching",
    "thanks for watching.",
    "please subscribe",
    "please subscribe.",
    "subscribe",
    "you",
    "you.",
    "bye.",
    "mbc",
    "subtitles by",
}

HALLUCINATION_PATTERNS = [
    re.compile(r"^[\s\W_。、．，,.!！?？…ー〜～・]+$"),
    re.compile(r"^(.)\1{5,}$"),
    re.compile(r"^(視聴|字幕|翻訳|制作).{0,8}(ありがとう|お願い)"),
    re.compile(r"^(thanks for watching|thank you for watching|like and subscribe)", re.IGNORECASE),
    re.compile(r"^(amara\.org|subtitles by|captioned by)", re.IGNORECASE),
]


def is_hallucination(text: str) -> bool:
    cleaned = text.strip()
    if not cleaned:
        return True
    lowered = cleaned.lower()
    if lowered in HALLUCINATION_EXACT:
        return True
    for pat in HALLUCINATION_PATTERNS:
        if pat.match(cleaned):
            return True
    return False


@dataclass
class RecognitionOutput:
    text: str
    lang: str
    lang_prob: float
    duration_sec: float
    inference_ms: int


@dataclass
class TimedSegment:
    start: float
    end: float
    text: str
    lang: str


@dataclass
class LoadedModelInfo:
    model: WhisperModel
    model_size: str
    device: str
    compute_type: str


class WhisperModelPool:
    """Manages cached faster-whisper models with automatic CUDA->CPU fallback."""

    SUPPORTED_MODELS = ("tiny", "base", "small", "medium", "large-v3-turbo")

    def __init__(self, preferred_device: str = "auto") -> None:
        self.preferred_device = preferred_device
        self._lock = threading.Lock()
        self._infer_lock = threading.Lock()
        self._cache: Dict[str, LoadedModelInfo] = {}
        self.active_device = "unknown"
        self.active_compute_type = "unknown"

    def _cuda_available(self) -> bool:
        try:
            return ctranslate2.get_cuda_device_count() > 0
        except Exception:
            return False

    def get_model(self, model_size: str = "small") -> LoadedModelInfo:
        size = model_size if model_size in self.SUPPORTED_MODELS else "small"
        with self._lock:
            if size in self._cache:
                return self._cache[size]

            want_cuda = (
                self.preferred_device == "cuda"
                or (self.preferred_device == "auto" and self._cuda_available())
            )

            attempts: List[Tuple[str, str]] = []
            if want_cuda:
                attempts.append(("cuda", "int8_float16"))
                attempts.append(("cuda", "float16"))
            attempts.append(("cpu", "int8"))

            last_error: Optional[Exception] = None
            for device, compute_type in attempts:
                try:
                    t0 = time.perf_counter()
                    logger.info("Loading faster-whisper '%s' on %s (%s)...", size, device, compute_type)
                    try:
                        model = WhisperModel(
                            size,
                            device=device,
                            compute_type=compute_type,
                            local_files_only=True,
                        )
                    except Exception:
                        logger.info("Model '%s' not found locally, downloading from HuggingFace...", size)
                        model = WhisperModel(
                            size,
                            device=device,
                            compute_type=compute_type,
                        )

                    dummy = np.zeros(int(SAMPLE_RATE * 0.5), dtype=np.float32)
                    segs, _ = model.transcribe(dummy, beam_size=1, vad_filter=False, language="en")
                    list(segs)

                    elapsed = time.perf_counter() - t0
                    logger.info(
                        "Loaded faster-whisper '%s' on %s (%s) in %.2fs",
                        size,
                        device,
                        compute_type,
                        elapsed,
                    )
                    info = LoadedModelInfo(
                        model=model,
                        model_size=size,
                        device=device,
                        compute_type=compute_type,
                    )
                    self._cache[size] = info
                    self.active_device = device
                    self.active_compute_type = compute_type
                    return info
                except Exception as exc:
                    last_error = exc
                    logger.warning(
                        "Failed loading '%s' on %s (%s): %s",
                        size,
                        device,
                        compute_type,
                        exc,
                    )

            raise RuntimeError(f"Unable to load Whisper model '{size}': {last_error}")

    def loaded_models(self) -> List[str]:
        with self._lock:
            return list(self._cache.keys())

    def transcribe(
        self,
        audio_f32: np.ndarray,
        model_size: str = "small",
        source_lang: str = "auto",
        beam_size: int = 1,
        initial_prompt: Optional[str] = None,
        vad_filter: bool = True,
    ) -> RecognitionOutput:
        info = self.get_model(model_size)
        duration_sec = float(len(audio_f32)) / SAMPLE_RATE
        lang_arg = source_lang if source_lang in ("ja", "en") else None

        t0 = time.perf_counter()
        with self._infer_lock:
            segments, meta = info.model.transcribe(
                audio_f32,
                language=lang_arg,
                task="transcribe",
                beam_size=beam_size,
                best_of=1 if beam_size == 1 else beam_size,
                temperature=0.0,
                vad_filter=vad_filter,
                vad_parameters={"min_silence_duration_ms": 260, "speech_pad_ms": 150},
                condition_on_previous_text=False,
                initial_prompt=initial_prompt or None,
                no_speech_threshold=0.62,
                log_prob_threshold=-1.1,
                compression_ratio_threshold=2.4,
            )

            parts: List[str] = []
            for seg in segments:
                if getattr(seg, "no_speech_prob", 0.0) > 0.65:
                    continue
                if getattr(seg, "avg_logprob", 0.0) < -1.15:
                    continue
                if getattr(seg, "compression_ratio", 0.0) > 2.4:
                    continue
                text = seg.text.strip()
                if text and not is_hallucination(text):
                    parts.append(text)

        inference_ms = int((time.perf_counter() - t0) * 1000)
        detected_lang = lang_arg or getattr(meta, "language", "en") or "en"
        lang_prob = float(getattr(meta, "language_probability", 1.0))

        joined = ("".join(parts) if detected_lang == "ja" else " ".join(parts)).strip()
        if is_hallucination(joined):
            joined = ""

        return RecognitionOutput(
            text=joined,
            lang=detected_lang,
            lang_prob=lang_prob,
            duration_sec=duration_sec,
            inference_ms=inference_ms,
        )

    @staticmethod
    def _split_long_segment_by_words(
        seg, offset_sec: float, chunk_dur: float, lang: str
    ) -> List[TimedSegment]:
        words = getattr(seg, "words", None) or []
        raw_text = seg.text.strip()
        max_chars = 30 if lang == "ja" else 76
        seg_dur = float(seg.end) - float(seg.start)

        if not words or (len(raw_text) <= max_chars and seg_dur <= 4.8):
            s = max(0.0, min(chunk_dur, float(seg.start)))
            e = max(s + 0.35, min(chunk_dur + 0.15, float(seg.end)))
            return [TimedSegment(start=round(offset_sec + s, 2), end=round(offset_sec + e, 2), text=raw_text, lang=lang)]

        groups: List[TimedSegment] = []
        buf_words = []
        buf_text = ""

        def flush_buf() -> None:
            nonlocal buf_words, buf_text
            txt = buf_text.strip()
            if txt and not is_hallucination(txt) and buf_words:
                s = max(0.0, min(chunk_dur, float(buf_words[0].start)))
                e = max(s + 0.35, min(chunk_dur + 0.15, float(buf_words[-1].end)))
                groups.append(
                    TimedSegment(
                        start=round(offset_sec + s, 2),
                        end=round(offset_sec + e, 2),
                        text=txt,
                        lang=lang,
                    )
                )
            buf_words = []
            buf_text = ""

        sentence_end = (".", "!", "?", "。", "！", "？")
        soft_break = (",", ";", "、", "，")

        for idx, w in enumerate(words):
            wtxt = getattr(w, "word", "") or ""
            if not wtxt.strip():
                continue
            if buf_words:
                gap = float(w.start) - float(buf_words[-1].end)
                cur_dur = float(w.end) - float(buf_words[0].start)
                if gap >= 0.42 and len(buf_text.strip()) >= (6 if lang == "ja" else 14):
                    flush_buf()
                elif (len(buf_text) + len(wtxt) > max_chars or cur_dur > 4.8) and len(buf_words) >= 2:
                    flush_buf()

            buf_words.append(w)
            buf_text += wtxt

            stripped = wtxt.strip()
            cur_dur = float(buf_words[-1].end) - float(buf_words[0].start)
            if stripped.endswith(sentence_end) and (len(buf_text.strip()) >= (8 if lang == "ja" else 18) or cur_dur >= 1.8):
                flush_buf()
            elif stripped.endswith(soft_break) and (len(buf_text.strip()) >= int(max_chars * 0.65) or cur_dur >= 3.2):
                flush_buf()

        flush_buf()
        return groups

    def transcribe_segments(
        self,
        audio_f32: np.ndarray,
        offset_sec: float,
        model_size: str = "small",
        source_lang: str = "auto",
        beam_size: int = 2,
        initial_prompt: Optional[str] = None,
    ) -> Tuple[List[TimedSegment], str, int]:
        """Transcribe a pre-cached audio chunk into crisp, accurately timestamped subtitle segments."""
        info = self.get_model(model_size)
        lang_arg = source_lang if source_lang in ("ja", "en") else None
        chunk_dur = float(len(audio_f32)) / SAMPLE_RATE

        t0 = time.perf_counter()
        results: List[TimedSegment] = []
        with self._infer_lock:
            segments, meta = info.model.transcribe(
                audio_f32,
                language=lang_arg,
                task="transcribe",
                beam_size=beam_size,
                best_of=1 if beam_size == 1 else beam_size,
                temperature=0.0,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 300, "speech_pad_ms": 160},
                condition_on_previous_text=True,
                initial_prompt=initial_prompt or None,
                word_timestamps=True,
                no_speech_threshold=0.62,
                log_prob_threshold=-1.15,
                compression_ratio_threshold=2.4,
            )
            detected_lang = lang_arg or getattr(meta, "language", "en") or "en"

            for seg in segments:
                if getattr(seg, "no_speech_prob", 0.0) > 0.65:
                    continue
                if getattr(seg, "avg_logprob", 0.0) < -1.18:
                    continue
                if getattr(seg, "compression_ratio", 0.0) > 2.4:
                    continue
                text = seg.text.strip()
                if not text or is_hallucination(text):
                    continue
                results.extend(self._split_long_segment_by_words(seg, offset_sec, chunk_dur, detected_lang))

        inference_ms = int((time.perf_counter() - t0) * 1000)
        return results, detected_lang, inference_ms


@dataclass
class VADConfig:
    partial_interval_ms: int = 550
    pause_ms: int = 360
    max_utterance_ms: int = 5200
    min_speech_ms: int = 250
    preroll_ms: int = 250
    min_rms_threshold: float = 0.0085


@dataclass
class UtteranceJob:
    segment_id: int
    audio_f32: np.ndarray
    is_final: bool
    rms_peak: float


class StreamingAudioSegmenter:
    """Adaptive RMS VAD + low-energy split segmenter for live YouTube streams."""

    def __init__(self, config: Optional[VADConfig] = None) -> None:
        self.config = config or VADConfig()
        self._preroll: Deque[np.ndarray] = deque(maxlen=3)
        self._chunks: List[np.ndarray] = []
        self._chunk_rms: List[float] = []
        self._in_speech = False
        self._speech_samples = 0
        self._silence_samples = 0
        self._samples_since_partial = 0
        self._noise_floor = 0.004
        self._rms_peak = 0.0
        self._segment_id = 1

    def reset(self) -> None:
        self._preroll.clear()
        self._chunks.clear()
        self._chunk_rms.clear()
        self._in_speech = False
        self._speech_samples = 0
        self._silence_samples = 0
        self._samples_since_partial = 0
        self._rms_peak = 0.0

    def feed_pcm16(self, pcm_bytes: bytes) -> List[UtteranceJob]:
        if not pcm_bytes:
            return []
        pcm_i16 = np.frombuffer(pcm_bytes, dtype=np.int16)
        if pcm_i16.size == 0:
            return []
        chunk = pcm_i16.astype(np.float32) / 32768.0
        rms = float(np.sqrt(np.mean(chunk * chunk) + 1e-12))

        speech_thresh = max(self.config.min_rms_threshold, self._noise_floor * 2.6)
        is_voiced = rms >= speech_thresh

        if not is_voiced:
            alpha = 0.06 if not self._in_speech else 0.015
            self._noise_floor = float(np.clip((1.0 - alpha) * self._noise_floor + alpha * rms, 0.002, 0.025))

        jobs: List[UtteranceJob] = []

        if not self._in_speech:
            if is_voiced:
                self._in_speech = True
                for pre in self._preroll:
                    self._chunks.append(pre)
                    self._chunk_rms.append(float(np.sqrt(np.mean(pre * pre) + 1e-12)))
                self._preroll.clear()
                self._chunks.append(chunk)
                self._chunk_rms.append(rms)
                self._speech_samples = chunk.size
                self._silence_samples = 0
                self._samples_since_partial = chunk.size
                self._rms_peak = rms
            else:
                self._preroll.append(chunk)
            return jobs

        self._chunks.append(chunk)
        self._chunk_rms.append(rms)
        self._rms_peak = max(self._rms_peak, rms)
        self._samples_since_partial += chunk.size

        if is_voiced:
            self._speech_samples += chunk.size
            self._silence_samples = 0
        else:
            self._silence_samples += chunk.size

        total_samples = sum(c.size for c in self._chunks)
        total_ms = int(total_samples * 1000 / SAMPLE_RATE)
        speech_ms = int(self._speech_samples * 1000 / SAMPLE_RATE)
        silence_ms = int(self._silence_samples * 1000 / SAMPLE_RATE)
        since_partial_ms = int(self._samples_since_partial * 1000 / SAMPLE_RATE)

        if silence_ms >= self.config.pause_ms:
            if speech_ms >= self.config.min_speech_ms:
                audio = np.concatenate(self._chunks)
                jobs.append(
                    UtteranceJob(
                        segment_id=self._segment_id,
                        audio_f32=audio,
                        is_final=True,
                        rms_peak=self._rms_peak,
                    )
                )
                self._segment_id += 1
            self.reset()
            return jobs

        if total_ms >= self.config.max_utterance_ms and len(self._chunks) >= 6:
            tail_chunks = min(10, max(3, len(self._chunks) // 4))
            search_start = len(self._chunks) - tail_chunks
            rel_min = int(np.argmin(self._chunk_rms[search_start:]))
            split_idx = search_start + rel_min + 1

            final_part = np.concatenate(self._chunks[:split_idx])
            remainder_chunks = self._chunks[split_idx:]
            remainder_rms = self._chunk_rms[split_idx:]

            jobs.append(
                UtteranceJob(
                    segment_id=self._segment_id,
                    audio_f32=final_part,
                    is_final=True,
                    rms_peak=self._rms_peak,
                )
            )
            self._segment_id += 1

            self._chunks = list(remainder_chunks)
            self._chunk_rms = list(remainder_rms)
            self._speech_samples = sum(c.size for c in self._chunks)
            self._silence_samples = 0
            self._samples_since_partial = 0
            self._rms_peak = max(self._chunk_rms) if self._chunk_rms else 0.0
            self._in_speech = len(self._chunks) > 0
            return jobs

        if since_partial_ms >= self.config.partial_interval_ms and speech_ms >= 380:
            self._samples_since_partial = 0
            audio = np.concatenate(self._chunks)
            jobs.append(
                UtteranceJob(
                    segment_id=self._segment_id,
                    audio_f32=audio,
                    is_final=False,
                    rms_peak=self._rms_peak,
                )
            )

        return jobs

    def flush(self) -> Optional[UtteranceJob]:
        speech_ms = int(self._speech_samples * 1000 / SAMPLE_RATE)
        if not self._chunks or speech_ms < self.config.min_speech_ms:
            self.reset()
            return None
        audio = np.concatenate(self._chunks)
        job = UtteranceJob(
            segment_id=self._segment_id,
            audio_f32=audio,
            is_final=True,
            rms_peak=self._rms_peak,
        )
        self._segment_id += 1
        self.reset()
        return job
