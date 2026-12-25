"""Progressive YouTube audio pre-cache + GPU Whisper + batch translation for 0-latency synced subtitles."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable, Deque, Dict, List, Optional, Tuple

import numpy as np
import yt_dlp

from asr_engine import SAMPLE_RATE, WhisperModelPool
from translator import TranslationService, TranslatorConfig, resolve_system_proxy

logger = logging.getLogger("ylst.precache")

CACHE_DIR = Path(__file__).resolve().parent / "cache"
CACHE_DIR.mkdir(parents=True, exist_ok=True)


def sanitize_key(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_\-]", "_", s or "default")


def find_ffmpeg() -> str:
    found = shutil.which("ffmpeg")
    if found:
        return found
    # Fallback common Windows WinGet / local locations
    winget_glob = Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft" / "WinGet" / "Packages"
    if winget_glob.exists():
        for exe in winget_glob.rglob("ffmpeg.exe"):
            return str(exe)
    raise FileNotFoundError("未找到 ffmpeg，请确认系统 PATH 中已安装 ffmpeg。")


@dataclass
class ResolvedMedia:
    video_id: str
    title: str
    duration: float
    is_live: bool
    audio_url: str
    http_headers: Dict[str, str]
    resolved_at: float


class VideoPrecacheRunner:
    """Streams YouTube audio ahead of playback at network speed and emits synced subtitle cues."""

    def __init__(
        self,
        model_pool: WhisperModelPool,
        translator: TranslationService,
        emit: Callable[[dict], Awaitable[None]],
    ) -> None:
        self.model_pool = model_pool
        self.translator = translator
        self.emit = emit
        self._task: Optional[asyncio.Task] = None
        self._ffmpeg_proc: Optional[asyncio.subprocess.Process] = None
        self._resolved: Dict[str, ResolvedMedia] = {}
        self._active_video_id: str = ""
        self._active_url: str = ""
        self._active_source_lang: str = "auto"
        self._active_model_size: str = "small"
        self._active_tr_config: TranslatorConfig = TranslatorConfig()
        self._cues: List[dict] = []
        self._cached_until: float = 0.0
        self._cached_from: float = 0.0
        self._duration: float = 0.0
        self._cancelled = False

    def _cache_file(self, video_id: str, source_lang: str, model_size: str, engine: str) -> Path:
        name = (
            f"{sanitize_key(video_id)}_{sanitize_key(source_lang)}_"
            f"{sanitize_key(model_size)}_{sanitize_key(engine)}.json"
        )
        return CACHE_DIR / name

    def _load_disk_cache(self, path: Path) -> Optional[dict]:
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("cues"), list):
                return data
        except Exception:
            pass
        return None

    def _save_disk_cache(
        self,
        path: Path,
        video_id: str,
        duration: float,
        completed: bool,
        cues: List[dict],
    ) -> None:
        try:
            payload = {
                "videoId": video_id,
                "duration": duration,
                "completed": completed,
                "updatedAt": int(time.time()),
                "cues": cues,
            }
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            tmp.replace(path)
        except Exception as exc:
            logger.debug("Failed saving disk cache %s: %s", path, exc)

    def _merge_cues(self, existing: List[dict], incoming: List[dict]) -> List[dict]:
        if not incoming:
            return existing
        merged = list(existing)
        for c in incoming:
            # Replace near-duplicate start timestamps within 0.35s
            dup_idx = None
            for i, ex in enumerate(merged):
                if abs(ex["start"] - c["start"]) <= 0.35:
                    dup_idx = i
                    break
            if dup_idx is not None:
                merged[dup_idx] = c
            else:
                merged.append(c)
        merged.sort(key=lambda x: (x["start"], x["end"]))
        return merged

    async def stop(self) -> None:
        self._cancelled = True
        if self._ffmpeg_proc is not None and self._ffmpeg_proc.returncode is None:
            try:
                self._ffmpeg_proc.kill()
            except Exception:
                pass
            self._ffmpeg_proc = None
        if self._task is not None and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass
        self._task = None

    async def start(
        self,
        video_id: str,
        url: str,
        start_time: float,
        source_lang: str,
        model_size: str,
        tr_config: TranslatorConfig,
        force_refresh: bool = False,
    ) -> None:
        await self.stop()
        self._cancelled = False
        self._active_video_id = video_id
        self._active_url = url
        self._active_source_lang = source_lang
        self._active_model_size = model_size
        self._active_tr_config = tr_config
        self._cues = []
        self._cached_from = max(0.0, float(start_time or 0.0))
        self._cached_until = self._cached_from

        self._task = asyncio.create_task(
            self._run_pipeline(
                video_id=video_id,
                url=url,
                start_time=max(0.0, float(start_time or 0.0)),
                source_lang=source_lang,
                model_size=model_size,
                tr_config=tr_config,
                force_refresh=force_refresh,
            )
        )

    async def seek(self, video_id: str, start_time: float) -> None:
        """Reprioritize progressive caching immediately around a new seek timestamp."""
        if not video_id or video_id != self._active_video_id:
            return
        target = max(0.0, float(start_time or 0.0))
        # Already covered in cached window -> nothing to do
        if self._cached_from - 1.0 <= target <= self._cached_until - 3.0:
            return

        logger.info("Pre-cache seek reprioritized for %s -> %.1fs", video_id, target)
        await self.stop()
        self._cancelled = False
        self._cached_from = max(0.0, target - 1.5)
        self._cached_until = self._cached_from
        self._task = asyncio.create_task(
            self._run_pipeline(
                video_id=self._active_video_id,
                url=self._active_url,
                start_time=self._cached_from,
                source_lang=self._active_source_lang,
                model_size=self._active_model_size,
                tr_config=self._active_tr_config,
                force_refresh=False,
                preserve_existing_cues=True,
            )
        )

    def _resolve_audio_sync(self, url: str, video_id: str, proxy: str) -> ResolvedMedia:
        cached = self._resolved.get(video_id)
        if cached and (time.time() - cached.resolved_at) < 1800:
            return cached

        ydl_opts: dict = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "skip_download": True,
            "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
            "socket_timeout": 12,
        }
        if proxy:
            ydl_opts["proxy"] = proxy

        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)

        if not info:
            raise RuntimeError("未能解析该 YouTube 视频信息")

        is_live = bool(info.get("is_live") or info.get("live_status") == "is_live")
        duration = float(info.get("duration") or 0.0)
        title = str(info.get("title") or video_id)
        audio_url = info.get("url") or ""
        http_headers = dict(info.get("http_headers") or {})

        if not audio_url and isinstance(info.get("requested_formats"), list):
            for fmt in info["requested_formats"]:
                if fmt.get("acodec") not in (None, "none") and fmt.get("url"):
                    audio_url = fmt["url"]
                    http_headers.update(fmt.get("http_headers") or {})
                    break

        resolved = ResolvedMedia(
            video_id=video_id,
            title=title,
            duration=duration,
            is_live=is_live,
            audio_url=audio_url,
            http_headers=http_headers,
            resolved_at=time.time(),
        )
        self._resolved[video_id] = resolved
        return resolved

    @staticmethod
    def _find_best_split_index(audio_f32: np.ndarray, min_sec: float, target_sec: float) -> int:
        """Choose the lowest-energy 150ms valley near target_sec so sentences are never cut mid-word."""
        total = len(audio_f32)
        min_idx = min(total, int(min_sec * SAMPLE_RATE))
        max_idx = min(total, int((target_sec + 2.5) * SAMPLE_RATE))
        if max_idx <= min_idx + int(0.3 * SAMPLE_RATE):
            return min(total, int(target_sec * SAMPLE_RATE))

        win = int(0.15 * SAMPLE_RATE)  # 150ms window
        step = int(0.05 * SAMPLE_RATE)  # 50ms stride
        best_pos = min(total, int(target_sec * SAMPLE_RATE))
        best_rms = float("inf")

        for pos in range(min_idx, max_idx - win, step):
            seg = audio_f32[pos : pos + win]
            rms = float(np.sqrt(np.mean(seg * seg) + 1e-12))
            if rms < best_rms:
                best_rms = rms
                best_pos = pos + win // 2
        return best_pos

    async def _run_pipeline(
        self,
        video_id: str,
        url: str,
        start_time: float,
        source_lang: str,
        model_size: str,
        tr_config: TranslatorConfig,
        force_refresh: bool = False,
        preserve_existing_cues: bool = False,
    ) -> None:
        cache_path = self._cache_file(video_id, source_lang, model_size, tr_config.engine)

        try:
            # Step 0: Check local disk cache for instant 0.05s hit
            if not force_refresh and not preserve_existing_cues:
                disk = self._load_disk_cache(cache_path)
                if disk and disk.get("cues"):
                    self._cues = disk["cues"]
                    self._duration = float(disk.get("duration") or 0.0)
                    if disk.get("completed"):
                        self._cached_from = 0.0
                        self._cached_until = self._duration or (self._cues[-1]["end"] if self._cues else 0.0)
                        await self.emit(
                            {
                                "type": "precache_cues",
                                "videoId": video_id,
                                "cues": self._cues,
                                "replace": True,
                                "cachedFrom": 0.0,
                                "cachedUntil": self._cached_until,
                                "duration": self._duration,
                                "completed": True,
                                "fromCache": True,
                            }
                        )
                        await self.emit(
                            {
                                "type": "precache_status",
                                "videoId": video_id,
                                "state": "completed",
                                "message": f"已加载本地缓存字幕（共 {len(self._cues)} 句 · 0延迟同步）",
                                "cachedUntil": self._cached_until,
                                "duration": self._duration,
                            }
                        )
                        return
                    else:
                        # Emit partial cached cues immediately while continuing
                        await self.emit(
                            {
                                "type": "precache_cues",
                                "videoId": video_id,
                                "cues": self._cues,
                                "replace": True,
                                "cachedFrom": 0.0,
                                "cachedUntil": self._cues[-1]["end"],
                                "duration": self._duration,
                                "completed": False,
                                "fromCache": True,
                            }
                        )

            await self.emit(
                {
                    "type": "precache_status",
                    "videoId": video_id,
                    "state": "resolving",
                    "message": "正在解析视频音轨并启动超前缓存...",
                }
            )

            proxy = resolve_system_proxy(tr_config.proxy)
            # Load Whisper model & resolve YouTube audio stream IN PARALLEL
            model_task = asyncio.to_thread(self.model_pool.get_model, model_size)
            resolve_task = asyncio.to_thread(self._resolve_audio_sync, url, video_id, proxy)
            info_model, media = await asyncio.gather(model_task, resolve_task)

            if self._cancelled:
                return

            if media.is_live:
                await self.emit(
                    {
                        "type": "precache_fallback",
                        "videoId": video_id,
                        "reason": "当前视频为实时直播流，请按 Alt+T 使用实时听译模式。",
                    }
                )
                return

            if not media.audio_url:
                raise RuntimeError("未获取到可下载的音频流地址")

            self._duration = media.duration
            effective_start = max(0.0, start_time)
            if self._duration > 0 and effective_start >= self._duration - 1.0:
                effective_start = 0.0

            await self.emit(
                {
                    "type": "precache_status",
                    "videoId": video_id,
                    "state": "caching",
                    "message": f"GPU({info_model.device.upper()}) 超前缓存字幕中...",
                    "device": info_model.device,
                    "modelSize": info_model.model_size,
                    "cachedUntil": effective_start,
                    "duration": self._duration,
                }
            )

            ffmpeg_bin = find_ffmpeg()
            cmd: List[str] = [
                ffmpeg_bin,
                "-hide_banner",
                "-loglevel",
                "error",
                "-reconnect",
                "1",
                "-reconnect_streamed",
                "1",
                "-reconnect_delay_max",
                "3",
            ]
            if proxy:
                cmd += ["-http_proxy", proxy]
            if media.http_headers:
                hdr_lines = "".join(f"{k}: {v}\r\n" for k, v in media.http_headers.items())
                cmd += ["-headers", hdr_lines]
            if effective_start > 0.2:
                cmd += ["-ss", f"{effective_start:.2f}"]
            cmd += [
                "-i",
                media.audio_url,
                "-vn",
                "-ac",
                "1",
                "-ar",
                str(SAMPLE_RATE),
                "-f",
                "s16le",
                "pipe:1",
            ]

            env = os.environ.copy()
            if proxy:
                env["http_proxy"] = proxy
                env["https_proxy"] = proxy

            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
            self._ffmpeg_proc = proc
            assert proc.stdout is not None

            pcm_buffer = bytearray()
            cursor_sec = effective_start
            chunk_index = 0
            context_pairs: Deque[Tuple[str, str]] = deque(maxlen=4)
            prompt_tail = ""
            detected_lang_overall = source_lang

            # Chunk sizing: ultra-fast 10s first chunk -> 20s lookahead chunks
            bytes_per_sec = SAMPLE_RATE * 2  # Int16 mono = 32,000 bytes/sec

            while not self._cancelled:
                target_sec = 10.0 if chunk_index == 0 else 20.0
                min_sec = 7.5 if chunk_index == 0 else 17.0
                want_bytes = int((target_sec + 2.5) * bytes_per_sec)

                eof = False
                while len(pcm_buffer) < want_bytes and not self._cancelled:
                    block = await proc.stdout.read(65536)
                    if not block:
                        eof = True
                        break
                    pcm_buffer.extend(block)

                if self._cancelled:
                    break

                if len(pcm_buffer) < int(0.4 * bytes_per_sec):
                    if eof:
                        break
                    continue

                # Ensure even byte boundary for Int16
                usable_len = len(pcm_buffer) - (len(pcm_buffer) % 2)
                pcm_i16 = np.frombuffer(pcm_buffer[:usable_len], dtype=np.int16)
                audio_f32 = pcm_i16.astype(np.float32) / 32768.0

                if eof or len(audio_f32) <= int((target_sec + 0.5) * SAMPLE_RATE):
                    split_samples = len(audio_f32)
                else:
                    split_samples = self._find_best_split_index(audio_f32, min_sec=min_sec, target_sec=target_sec)

                chunk_audio = audio_f32[:split_samples]
                consumed_bytes = split_samples * 2
                del pcm_buffer[:consumed_bytes]

                chunk_start = cursor_sec
                chunk_dur = float(len(chunk_audio)) / SAMPLE_RATE
                cursor_sec += chunk_dur
                chunk_index += 1

                # GPU Whisper inference on chunk
                timed_segs, det_lang, asr_ms = await asyncio.to_thread(
                    self.model_pool.transcribe_segments,
                    chunk_audio,
                    chunk_start,
                    model_size,
                    source_lang,
                    2,
                    prompt_tail or None,
                )

                if self._cancelled:
                    break

                if det_lang:
                    detected_lang_overall = det_lang

                new_cues: List[dict] = []
                warn_msg: Optional[str] = None
                if timed_segs:
                    src_texts = [s.text for s in timed_segs]
                    zh_texts, warn_msg = await self.translator.translate_batch(
                        src_texts,
                        source_lang=det_lang,
                        config=tr_config,
                        context_pairs=list(context_pairs),
                    )
                    for s, zh in zip(timed_segs, zh_texts):
                        cue = {
                            "start": s.start,
                            "end": s.end,
                            "sourceText": s.text,
                            "translatedText": zh,
                            "lang": s.lang,
                        }
                        new_cues.append(cue)
                        if zh:
                            context_pairs.append((s.text, zh))
                    prompt_tail = timed_segs[-1].text[-60:]

                self._cues = self._merge_cues(self._cues, new_cues)
                self._cached_until = max(self._cached_until, cursor_sec)

                is_done = eof and len(pcm_buffer) < int(0.4 * bytes_per_sec)
                if is_done and self._duration > 0:
                    self._cached_until = max(self._cached_until, self._duration)

                await self.emit(
                    {
                        "type": "precache_cues",
                        "videoId": video_id,
                        "cues": new_cues,
                        "replace": False,
                        "cachedFrom": self._cached_from,
                        "cachedUntil": round(self._cached_until, 2),
                        "duration": round(self._duration, 2),
                        "lang": detected_lang_overall,
                        "asrMs": asr_ms,
                        "completed": is_done,
                        "warning": warn_msg,
                    }
                )

                if chunk_index % 3 == 0 or is_done:
                    full_completed = bool(is_done and self._cached_from <= 1.0)
                    self._save_disk_cache(cache_path, video_id, self._duration, full_completed, self._cues)

                if is_done:
                    break

            if not self._cancelled:
                stderr_bytes = b""
                if proc.stderr:
                    try:
                        stderr_bytes = await asyncio.wait_for(proc.stderr.read(), timeout=1.5)
                    except Exception:
                        pass
                await proc.wait()
                if proc.returncode not in (0, None) and not self._cues:
                    err_text = stderr_bytes.decode("utf-8", errors="ignore").strip()
                    raise RuntimeError(f"ffmpeg 音轨拉流失败: {err_text or f'exit {proc.returncode}'}")

                full_completed = bool(self._cached_from <= 1.0)
                self._save_disk_cache(cache_path, video_id, self._duration, full_completed, self._cues)
                await self.emit(
                    {
                        "type": "precache_status",
                        "videoId": video_id,
                        "state": "completed",
                        "message": f"字幕超前缓存完成（共 {len(self._cues)} 句 · 0延迟同步）",
                        "cachedUntil": round(self._cached_until, 2),
                        "duration": round(self._duration, 2),
                    }
                )

        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Pre-cache pipeline error for %s: %s", video_id, exc)
            await self.emit(
                {
                    "type": "precache_fallback",
                    "videoId": video_id,
                    "reason": f"超前缓存失败（{exc}），可按 Alt+T 切换实时听译模式。",
                }
            )
        finally:
            if self._ffmpeg_proc is not None and self._ffmpeg_proc.returncode is None:
                try:
                    self._ffmpeg_proc.kill()
                except Exception:
                    pass
            self._ffmpeg_proc = None
