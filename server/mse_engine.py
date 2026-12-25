"""Native YouTube MSE Lookahead Audio Decoder -> GPU Whisper -> Batch Translation -> Zero-Latency Synced Cues."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import re
import struct
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable, Deque, Dict, List, Optional, Tuple

import av
import numpy as np

from asr_engine import SAMPLE_RATE, WhisperModelPool
from translator import TranslationService, TranslatorConfig

logger = logging.getLogger("ylst.mse")

CACHE_DIR = Path(__file__).resolve().parent / "cache"
CACHE_DIR.mkdir(parents=True, exist_ok=True)

EBML_MAGIC = b"\x1a\x45\xdf\xa3"
WEBM_CLUSTER_MAGIC = b"\x1f\x43\xb6\x75"


def _sanitize(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_\-]", "_", s or "default")


@dataclass
class TrackState:
    track_id: int
    mime_type: str
    is_mp4: bool
    init_segment: bytes = b""
    pending: bytearray = field(default_factory=bytearray)
    timestamp_offset: float = 0.0
    last_append_ts: float = 0.0


def _split_webm_init_and_media(raw: bytes) -> Tuple[Optional[bytes], bytes]:
    if raw.startswith(EBML_MAGIC):
        idx = raw.find(WEBM_CLUSTER_MAGIC, 4)
        if idx > 0:
            return raw[:idx], raw[idx:]
        return raw, b""
    return None, raw


def _pop_complete_webm_clusters(buf: bytearray, flush_all: bool = False) -> bytes:
    """Extract all complete WebM clusters from buf; keep trailing incomplete cluster unless flush_all."""
    if not buf:
        return b""
    first = buf.find(WEBM_CLUSTER_MAGIC)
    if first < 0:
        if len(buf) > 2 * 1024 * 1024:
            buf.clear()
        return b""
    if first > 0:
        del buf[:first]

    # Locate all cluster boundaries
    positions: List[int] = [0]
    pos = 4
    while True:
        nxt = buf.find(WEBM_CLUSTER_MAGIC, pos)
        if nxt < 0:
            break
        positions.append(nxt)
        pos = nxt + 4

    if flush_all:
        out = bytes(buf)
        buf.clear()
        return out

    if len(positions) >= 2:
        cut = positions[-1]
        out = bytes(buf[:cut])
        del buf[:cut]
        return out
    return b""


def _parse_mp4_boxes(buf: bytearray) -> Tuple[bytes, bytes]:
    """Parse exact ISO-BMFF top-level boxes; returns (init_bytes, complete_media_bytes)."""
    init_parts: List[bytes] = []
    media_parts: List[bytes] = []
    cur_frag: List[bytes] = []
    has_moof = False

    off = 0
    consumed = 0
    total = len(buf)

    while off + 8 <= total:
        size = struct.unpack(">I", buf[off : off + 4])[0]
        btype = bytes(buf[off + 4 : off + 8])
        if size == 1:
            if off + 16 > total:
                break
            size = struct.unpack(">Q", buf[off + 8 : off + 16])[0]
        elif size == 0:
            break
        if size < 8 or off + size > total:
            break

        box = bytes(buf[off : off + size])
        off += size

        if btype in (b"ftyp", b"moov"):
            init_parts.append(box)
            consumed = off
        elif btype in (b"styp", b"sidx", b"free", b"skip", b"prft", b"emsg"):
            if cur_frag:
                cur_frag.append(box)
            else:
                consumed = off
        elif btype == b"moof":
            cur_frag = [box]
            has_moof = True
        elif btype == b"mdat":
            if has_moof:
                cur_frag.append(box)
                media_parts.extend(cur_frag)
                cur_frag = []
                has_moof = False
                consumed = off
            else:
                consumed = off
        else:
            if has_moof:
                cur_frag.append(box)
            else:
                consumed = off

    if consumed > 0:
        del buf[:consumed]
    elif len(buf) > 4 * 1024 * 1024:
        buf.clear()

    return b"".join(init_parts), b"".join(media_parts)


def decode_mse_segment_sync(
    init_segment: bytes, media_bytes: bytes, timestamp_offset: float
) -> Optional[Tuple[float, np.ndarray]]:
    """Decode init_segment + media_bytes with PyAV into (exact_pts_start_sec, 16kHz_float32_mono)."""
    if not init_segment or not media_bytes:
        return None
    bio = io.BytesIO(init_segment + media_bytes)
    resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
    chunks: List[np.ndarray] = []
    start_sec: Optional[float] = None

    try:
        with av.open(bio, mode="r") as container:
            if not container.streams.audio:
                return None
            stream = container.streams.audio[0]
            tb = float(stream.time_base) if stream.time_base else (1.0 / stream.sample_rate)
            for frame in container.decode(stream):
                if start_sec is None and frame.pts is not None:
                    start_sec = float(frame.pts) * tb + timestamp_offset
                for rf in resampler.resample(frame):
                    arr = rf.to_ndarray()
                    if arr.ndim == 2:
                        arr = arr[0]
                    chunks.append(arr.astype(np.float32, copy=False))
            # Flush resampler tail
            for rf in resampler.resample(None):
                arr = rf.to_ndarray()
                if arr.ndim == 2:
                    arr = arr[0]
                chunks.append(arr.astype(np.float32, copy=False))
    except Exception as exc:
        logger.debug("PyAV MSE chunk decode notice: %s", exc)
        if not chunks:
            return None

    if not chunks or start_sec is None:
        return None

    pcm = np.concatenate(chunks)
    if pcm.size < int(0.15 * SAMPLE_RATE):
        return None
    return max(0.0, start_sec), pcm


class MseLookaheadRunner:
    """Consumes YouTube's native ahead-of-playhead audio MSE buffers and emits 0-latency synced cues."""

    def __init__(
        self,
        model_pool: WhisperModelPool,
        translator: TranslationService,
        emit: Callable[[dict], Awaitable[None]],
    ) -> None:
        self.model_pool = model_pool
        self.translator = translator
        self.emit = emit

        self._video_id: str = ""
        self._source_lang: str = "auto"
        self._model_size: str = "small"
        self._tr_config: TranslatorConfig = TranslatorConfig()
        self._tracks: Dict[int, TrackState] = {}
        self._done_ranges: List[Tuple[float, float]] = []
        self._cues: List[dict] = []
        self._context_pairs: Deque[Tuple[str, str]] = deque(maxlen=4)
        self._prompt_tail: str = ""
        self._cached_from: float = 0.0
        self._cached_until: float = 0.0
        self._duration: float = 0.0
        self._detected_lang: str = "auto"

        # Contiguous audio assembly before GPU dispatch
        self._asm_start: Optional[float] = None
        self._asm_parts: List[np.ndarray] = []
        self._asm_samples: int = 0

        self._job_queue: asyncio.Queue[Optional[Tuple[float, np.ndarray]]] = asyncio.Queue()
        self._worker_task: Optional[asyncio.Task] = None
        self._idle_flush_task: Optional[asyncio.Task] = None
        self._active = False
        self._chunks_processed = 0

    def _cache_path(self) -> Path:
        name = (
            f"mse_{_sanitize(self._video_id)}_{_sanitize(self._source_lang)}_"
            f"{_sanitize(self._model_size)}_{_sanitize(self._tr_config.engine)}.json"
        )
        return CACHE_DIR / name

    def _load_disk_cache(self) -> Optional[dict]:
        p = self._cache_path()
        if not p.is_file():
            return None
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("cues"), list):
                return data
        except Exception:
            pass
        return None

    def _save_disk_cache(self) -> None:
        if not self._video_id or not self._cues:
            return
        try:
            p = self._cache_path()
            payload = {
                "videoId": self._video_id,
                "duration": self._duration,
                "doneRanges": self._done_ranges,
                "updatedAt": int(time.time()),
                "cues": self._cues,
            }
            tmp = p.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            tmp.replace(p)
        except Exception as exc:
            logger.debug("Failed saving MSE cache: %s", exc)

    def _is_covered(self, start: float, end: float) -> bool:
        for rs, re_ in self._done_ranges:
            if start >= rs - 0.15 and end <= re_ + 0.15:
                return True
        return False

    def _add_done_range(self, start: float, end: float) -> None:
        self._done_ranges.append((start, end))
        self._done_ranges.sort()
        merged: List[Tuple[float, float]] = []
        for s, e in self._done_ranges:
            if not merged or s > merged[-1][1] + 0.35:
                merged.append((s, e))
            else:
                merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        self._done_ranges = merged
        if merged:
            self._cached_from = merged[0][0]
            self._cached_until = max(self._cached_until, max(e for _, e in merged))

    def _merge_cues(self, incoming: List[dict]) -> None:
        for c in incoming:
            idx = None
            for i, ex in enumerate(self._cues):
                if abs(ex["start"] - c["start"]) <= 0.35:
                    idx = i
                    break
            if idx is not None:
                self._cues[idx] = c
            else:
                self._cues.append(c)
        self._cues.sort(key=lambda x: (x["start"], x["end"]))

    async def start(
        self,
        video_id: str,
        source_lang: str,
        model_size: str,
        tr_config: TranslatorConfig,
        duration: float = 0.0,
        force_refresh: bool = False,
    ) -> None:
        await self.stop()
        self._active = True
        self._video_id = video_id
        self._source_lang = source_lang if source_lang in ("auto", "ja", "en") else "auto"
        self._model_size = model_size if model_size in WhisperModelPool.SUPPORTED_MODELS else "small"
        self._tr_config = tr_config
        self._duration = float(duration or 0.0)
        self._tracks.clear()
        self._done_ranges = []
        self._cues = []
        self._context_pairs.clear()
        self._prompt_tail = ""
        self._cached_from = 0.0
        self._cached_until = 0.0
        self._detected_lang = self._source_lang
        self._asm_start = None
        self._asm_parts.clear()
        self._asm_samples = 0
        self._chunks_processed = 0
        self._job_queue = asyncio.Queue()

        # Preload model asynchronously
        info = await asyncio.to_thread(self.model_pool.get_model, self._model_size)

        # Load any previously cached cues for this video immediately!
        if not force_refresh:
            disk = self._load_disk_cache()
            if disk and disk.get("cues"):
                self._cues = disk["cues"]
                for r in disk.get("doneRanges") or []:
                    if isinstance(r, list) and len(r) == 2:
                        self._add_done_range(float(r[0]), float(r[1]))
                await self.emit(
                    {
                        "type": "precache_cues",
                        "videoId": self._video_id,
                        "cues": self._cues,
                        "replace": True,
                        "cachedFrom": round(self._cached_from, 2),
                        "cachedUntil": round(self._cached_until, 2),
                        "duration": round(self._duration, 2),
                        "completed": False,
                        "fromCache": True,
                    }
                )

        self._worker_task = asyncio.create_task(self._worker_loop())
        await self.emit(
            {
                "type": "precache_status",
                "videoId": self._video_id,
                "state": "caching",
                "device": info.device,
                "modelSize": info.model_size,
                "message": f"GPU({info.device.upper()}) 超前缓冲同步就绪",
                "cachedUntil": round(self._cached_until, 2),
                "duration": round(self._duration, 2),
            }
        )

    async def stop(self) -> None:
        self._active = False
        if self._idle_flush_task and not self._idle_flush_task.done():
            self._idle_flush_task.cancel()
        self._idle_flush_task = None
        if self._worker_task and not self._worker_task.done():
            await self._job_queue.put(None)
            try:
                await asyncio.wait_for(self._worker_task, timeout=2.0)
            except Exception:
                self._worker_task.cancel()
        self._worker_task = None
        self._save_disk_cache()

    async def feed_chunk(self, msg: dict) -> None:
        if not self._active:
            return
        video_id = str(msg.get("videoId") or "")
        if video_id and self._video_id and video_id != self._video_id:
            return

        if isinstance(msg.get("duration"), (int, float)) and msg["duration"] > 0:
            self._duration = float(msg["duration"])

        track_id = int(msg.get("trackId") or 1)
        mime = str(msg.get("mimeType") or "audio/webm").lower()
        ts_offset = float(msg.get("timestampOffset") or 0.0)
        b64 = msg.get("dataB64") or ""
        if not b64:
            return

        try:
            raw = base64.b64decode(b64)
        except Exception:
            return
        if not raw:
            return

        track = self._tracks.get(track_id)
        if track is None:
            track = TrackState(
                track_id=track_id,
                mime_type=mime,
                is_mp4=("mp4" in mime),
                timestamp_offset=ts_offset,
            )
            self._tracks[track_id] = track

        track.timestamp_offset = ts_offset
        track.last_append_ts = time.monotonic()

        media_to_decode = b""
        if track.is_mp4:
            track.pending.extend(raw)
            init_b, media_to_decode = _parse_mp4_boxes(track.pending)
            if init_b:
                track.init_segment = init_b
        else:
            init_b, media_part = _split_webm_init_and_media(raw)
            if init_b:
                track.init_segment = init_b
                track.pending.clear()
            if media_part:
                track.pending.extend(media_part)
                media_to_decode = _pop_complete_webm_clusters(track.pending, flush_all=False)

        if media_to_decode and track.init_segment:
            await self._decode_and_enqueue(track.init_segment, media_to_decode, track.timestamp_offset)

        # Schedule idle flush for the trailing WebM cluster / short remaining audio
        self._schedule_idle_flush()

    def _schedule_idle_flush(self) -> None:
        if self._idle_flush_task and not self._idle_flush_task.done():
            self._idle_flush_task.cancel()
        self._idle_flush_task = asyncio.create_task(self._idle_flush_after(0.55))

    async def _idle_flush_after(self, delay_sec: float) -> None:
        try:
            await asyncio.sleep(delay_sec)
            if not self._active:
                return
            for track in list(self._tracks.values()):
                if not track.is_mp4 and track.init_segment and track.pending:
                    tail = _pop_complete_webm_clusters(track.pending, flush_all=True)
                    if tail:
                        await self._decode_and_enqueue(track.init_segment, tail, track.timestamp_offset)
            await self._flush_assembly(min_sec=0.8)
        except asyncio.CancelledError:
            pass

    async def _decode_and_enqueue(
        self, init_segment: bytes, media_bytes: bytes, ts_offset: float
    ) -> None:
        decoded = await asyncio.to_thread(decode_mse_segment_sync, init_segment, media_bytes, ts_offset)
        if decoded is None:
            return
        seg_start, pcm = decoded
        seg_dur = float(pcm.size) / SAMPLE_RATE
        seg_end = seg_start + seg_dur

        if self._is_covered(seg_start, seg_end):
            return

        # Trim overlap against already-processed ranges
        for rs, re_ in self._done_ranges:
            if rs <= seg_start < re_ < seg_end:
                trim_samples = int((re_ - seg_start) * SAMPLE_RATE)
                if 0 < trim_samples < pcm.size:
                    pcm = pcm[trim_samples:]
                    seg_start = re_
                    seg_dur = float(pcm.size) / SAMPLE_RATE
            elif seg_start < rs < seg_end <= re_:
                keep_samples = int((rs - seg_start) * SAMPLE_RATE)
                if 0 < keep_samples < pcm.size:
                    pcm = pcm[:keep_samples]
                    seg_end = rs
                    seg_dur = float(pcm.size) / SAMPLE_RATE

        if seg_dur < 0.25:
            return

        # Check continuity with current assembly buffer
        if self._asm_start is not None:
            asm_end = self._asm_start + (float(self._asm_samples) / SAMPLE_RATE)
            gap = seg_start - asm_end
            if abs(gap) > 0.6:
                # Non-contiguous jump (e.g., user seeked timeline!) -> flush existing first
                await self._flush_assembly(min_sec=0.5)
            elif gap < -0.05:
                # Slight overlap with assembly tail -> trim
                overlap = int((-gap) * SAMPLE_RATE)
                if overlap >= pcm.size:
                    return
                pcm = pcm[overlap:]
                seg_start += -gap

        if self._asm_start is None:
            self._asm_start = seg_start
        self._asm_parts.append(pcm)
        self._asm_samples += pcm.size

        # First chunk dispatches fast at ~7s; subsequent chunks batch ~12s with silence-valley split
        # so words are never cut across chunk boundaries.
        target_sec = 7.5 if self._chunks_processed == 0 else 12.5
        if (float(self._asm_samples) / SAMPLE_RATE) >= target_sec:
            await self._flush_assembly(min_sec=0.5, valley_split=True)

    @staticmethod
    def _find_silence_valley(audio: np.ndarray, tail_sec: float = 2.6) -> int:
        total = len(audio)
        tail_samples = int(tail_sec * SAMPLE_RATE)
        if total <= tail_samples + int(2.0 * SAMPLE_RATE):
            return total
        start_search = total - tail_samples
        end_search = total - int(0.15 * SAMPLE_RATE)
        win = int(0.16 * SAMPLE_RATE)
        step = int(0.04 * SAMPLE_RATE)
        best_pos = total
        best_rms = float("inf")
        for pos in range(start_search, end_search - win, step):
            seg = audio[pos : pos + win]
            rms = float(np.sqrt(np.mean(seg * seg) + 1e-12))
            if rms < best_rms:
                best_rms = rms
                best_pos = pos + win // 2
        return best_pos

    async def _flush_assembly(self, min_sec: float = 0.5, valley_split: bool = False) -> None:
        if self._asm_start is None or not self._asm_parts:
            return
        dur = float(self._asm_samples) / SAMPLE_RATE
        if dur < min_sec:
            return
        full_audio = np.concatenate(self._asm_parts)
        start_sec = self._asm_start

        if valley_split and dur >= 6.5:
            split_idx = self._find_silence_valley(full_audio, tail_sec=2.6)
            audio = full_audio[:split_idx]
            remainder = full_audio[split_idx:]
            if remainder.size > int(0.15 * SAMPLE_RATE):
                self._asm_start = start_sec + float(split_idx) / SAMPLE_RATE
                self._asm_parts = [remainder]
                self._asm_samples = remainder.size
            else:
                self._asm_start = None
                self._asm_parts.clear()
                self._asm_samples = 0
        else:
            audio = full_audio
            self._asm_start = None
            self._asm_parts.clear()
            self._asm_samples = 0

        seg_dur = float(audio.size) / SAMPLE_RATE
        end_sec = start_sec + seg_dur
        if seg_dur < min_sec or self._is_covered(start_sec, end_sec):
            return
        self._add_done_range(start_sec, end_sec)
        self._chunks_processed += 1
        await self._job_queue.put((start_sec, audio))

    async def _worker_loop(self) -> None:
        while self._active:
            item = await self._job_queue.get()
            if item is None:
                break
            start_sec, audio = item
            try:
                await self._transcribe_and_emit(start_sec, audio)
            except Exception as exc:
                logger.warning("MSE Whisper worker error at %.2fs: %s", start_sec, exc)
            finally:
                self._job_queue.task_done()

    async def _transcribe_and_emit(self, start_sec: float, audio: np.ndarray) -> None:
        if not self._active:
            return
        segs, det_lang, asr_ms = await asyncio.to_thread(
            self.model_pool.transcribe_segments,
            audio,
            start_sec,
            self._model_size,
            self._source_lang,
            2,
            self._prompt_tail or None,
        )
        if not self._active:
            return
        if det_lang:
            self._detected_lang = det_lang

        new_cues: List[dict] = []
        warn_msg: Optional[str] = None
        if segs:
            src_texts = [s.text for s in segs]
            zh_texts, warn_msg = await self.translator.translate_batch(
                src_texts,
                source_lang=det_lang,
                config=self._tr_config,
                context_pairs=list(self._context_pairs),
            )
            for s, zh in zip(segs, zh_texts):
                cue = {
                    "start": s.start,
                    "end": s.end,
                    "sourceText": s.text,
                    "translatedText": zh,
                    "lang": s.lang,
                }
                new_cues.append(cue)
                if zh:
                    self._context_pairs.append((s.text, zh))
            self._prompt_tail = segs[-1].text[-60:]
            self._merge_cues(new_cues)

        chunk_end = start_sec + float(audio.size) / SAMPLE_RATE
        self._cached_until = max(self._cached_until, chunk_end)
        completed = bool(self._duration > 0 and self._cached_until >= self._duration - 2.0)

        await self.emit(
            {
                "type": "precache_cues",
                "videoId": self._video_id,
                "cues": new_cues,
                "replace": False,
                "cachedFrom": round(self._cached_from, 2),
                "cachedUntil": round(self._cached_until, 2),
                "duration": round(self._duration, 2),
                "lang": self._detected_lang,
                "asrMs": asr_ms,
                "completed": completed,
                "warning": warn_msg,
            }
        )

        if self._chunks_processed % 2 == 0 or completed:
            self._save_disk_cache()
