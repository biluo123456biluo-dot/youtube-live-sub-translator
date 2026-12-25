"""Local WebSocket + HTTP health server supporting BOTH zero-latency Pre-Cache Sync and Live Audio ASR."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import signal
import time
from collections import deque
from http import HTTPStatus
from typing import Deque, Optional, Tuple

from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.http11 import Request, Response

from asr_engine import (
    StreamingAudioSegmenter,
    UtteranceJob,
    VADConfig,
    WhisperModelPool,
)
from mse_engine import MseLookaheadRunner
from precache_engine import VideoPrecacheRunner
from translator import TranslationService, TranslatorConfig

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("ylst.server")

SERVER_VERSION = "2.0.0"


class ClientSession:
    """Handles one client WebSocket: either Pre-Cache Timeline Sync or Live Tab Audio streaming."""

    def __init__(
        self,
        ws: ServerConnection,
        model_pool: WhisperModelPool,
        translator: TranslationService,
        default_model: str,
    ) -> None:
        self.ws = ws
        self.model_pool = model_pool
        self.translator = translator
        self.source_lang: str = "auto"
        self.model_size: str = default_model
        self.translator_config = TranslatorConfig()
        self.segmenter = StreamingAudioSegmenter()
        self.context_pairs: Deque[Tuple[str, str]] = deque(maxlen=4)
        self.last_source_prompt: str = ""
        self.last_detected_lang: str = ""
        self._partial_task: Optional[asyncio.Task] = None
        self._final_queue: asyncio.Queue[Optional[UtteranceJob]] = asyncio.Queue()
        self._final_worker = asyncio.create_task(self._run_final_worker())
        self._finalized_segment_id: int = 0
        self._closed = False
        self._send_lock = asyncio.Lock()
        self.precache = VideoPrecacheRunner(model_pool, translator, self.send_json)
        self.mse = MseLookaheadRunner(model_pool, translator, self.send_json)

    async def send_json(self, payload: dict) -> None:
        if self._closed:
            return
        try:
            async with self._send_lock:
                await self.ws.send(json.dumps(payload, ensure_ascii=False))
        except Exception:
            self._closed = True

    async def apply_config(self, msg: dict) -> None:
        self.source_lang = str(msg.get("sourceLang") or "auto")
        if self.source_lang not in ("auto", "ja", "en"):
            self.source_lang = "auto"

        requested_model = str(msg.get("modelSize") or self.model_size)
        if requested_model in WhisperModelPool.SUPPORTED_MODELS:
            self.model_size = requested_model

        self.translator_config = TranslatorConfig.from_dict(msg.get("translator"))

        vad_cfg = VADConfig(
            partial_interval_ms=int(msg.get("partialIntervalMs") or 550),
            pause_ms=int(msg.get("pauseMs") or 360),
            max_utterance_ms=int(msg.get("maxUtteranceMs") or 5200),
        )
        self.segmenter.config = vad_cfg

        await self.send_json(
            {
                "type": "status",
                "state": "loading_model",
                "message": f"正在加载 Whisper ({self.model_size})...",
            }
        )
        try:
            info = await asyncio.to_thread(self.model_pool.get_model, self.model_size)
            await self.send_json(
                {
                    "type": "ready",
                    "device": info.device,
                    "computeType": info.compute_type,
                    "modelSize": info.model_size,
                    "sourceLang": self.source_lang,
                    "translatorEngine": self.translator_config.engine,
                }
            )
        except Exception as exc:
            await self.send_json(
                {
                    "type": "status",
                    "state": "error",
                    "message": f"模型加载失败: {exc}",
                }
            )

    async def handle_precache_start(self, msg: dict) -> None:
        video_id = str(msg.get("videoId") or "").strip()
        url = str(msg.get("url") or "").strip()
        if not video_id or not url:
            await self.send_json(
                {
                    "type": "precache_fallback",
                    "videoId": video_id,
                    "reason": "缺少有效的 YouTube 视频地址",
                }
            )
            return

        source_lang = str(msg.get("sourceLang") or self.source_lang or "auto")
        if source_lang not in ("auto", "ja", "en"):
            source_lang = "auto"

        model_size = str(msg.get("modelSize") or self.model_size or "small")
        if model_size not in WhisperModelPool.SUPPORTED_MODELS:
            model_size = "small"

        tr_cfg = TranslatorConfig.from_dict(msg.get("translator"))
        start_time = float(msg.get("startTime") or 0.0)
        force_refresh = bool(msg.get("forceRefresh", False))

        await self.precache.start(
            video_id=video_id,
            url=url,
            start_time=start_time,
            source_lang=source_lang,
            model_size=model_size,
            tr_config=tr_cfg,
            force_refresh=force_refresh,
        )

    async def handle_precache_seek(self, msg: dict) -> None:
        video_id = str(msg.get("videoId") or "").strip()
        start_time = float(msg.get("startTime") or 0.0)
        await self.precache.seek(video_id, start_time)

    async def handle_mse_start(self, msg: dict) -> None:
        video_id = str(msg.get("videoId") or "").strip()
        if not video_id:
            return
        source_lang = str(msg.get("sourceLang") or self.source_lang or "auto")
        model_size = str(msg.get("modelSize") or self.model_size or "small")
        tr_cfg = TranslatorConfig.from_dict(msg.get("translator"))
        duration = float(msg.get("duration") or 0.0)
        force_refresh = bool(msg.get("forceRefresh", False))
        await self.mse.start(
            video_id=video_id,
            source_lang=source_lang,
            model_size=model_size,
            tr_config=tr_cfg,
            duration=duration,
            force_refresh=force_refresh,
        )

    async def handle_mse_chunk(self, msg: dict) -> None:
        await self.mse.feed_chunk(msg)

    async def handle_pcm(self, data: bytes) -> None:
        jobs = self.segmenter.feed_pcm16(data)
        for job in jobs:
            if job.is_final:
                await self._final_queue.put(job)
            else:
                if self._partial_task is None or self._partial_task.done():
                    self._partial_task = asyncio.create_task(self._process_job(job))

    async def handle_flush(self) -> None:
        job = self.segmenter.flush()
        if job is not None:
            await self._final_queue.put(job)

    async def _run_final_worker(self) -> None:
        while True:
            job = await self._final_queue.get()
            if job is None:
                break
            try:
                await self._process_job(job)
            except Exception as exc:
                logger.exception("Error processing final utterance #%d: %s", job.segment_id, exc)
            finally:
                self._final_queue.task_done()

    async def _process_job(self, job: UtteranceJob) -> None:
        if self._closed:
            return
        t0 = time.perf_counter()

        prompt = self.last_source_prompt if job.is_final else None
        beam_size = 3 if job.is_final else 1
        use_vad = job.is_final  # skip redundant neural VAD on live partial for lower latency
        rec = await asyncio.to_thread(
            self.model_pool.transcribe,
            job.audio_f32,
            self.model_size,
            self.source_lang,
            beam_size,
            prompt,
            use_vad,
        )

        if not rec.text:
            return

        lang = rec.lang
        if self.last_detected_lang and self.last_detected_lang != lang:
            self.last_source_prompt = ""

        tr = await self.translator.translate(
            rec.text,
            source_lang=lang,
            config=self.translator_config,
            context_pairs=self.context_pairs if job.is_final else None,
            is_partial=not job.is_final,
        )

        total_ms = int((time.perf_counter() - t0) * 1000)

        if not job.is_final and job.segment_id <= self._finalized_segment_id:
            return

        if job.is_final:
            self._finalized_segment_id = max(self._finalized_segment_id, job.segment_id)
            self.last_detected_lang = lang
            self.last_source_prompt = rec.text[-60:]
            if tr.text:
                self.context_pairs.append((rec.text, tr.text))

        await self.send_json(
            {
                "type": "subtitle",
                "isFinal": job.is_final,
                "segmentId": job.segment_id,
                "sourceText": rec.text,
                "translatedText": tr.text,
                "lang": lang,
                "engine": tr.engine_used,
                "asrMs": rec.inference_ms,
                "latencyMs": total_ms,
                "warning": tr.warning,
                "ts": int(time.time() * 1000),
            }
        )

    async def close(self) -> None:
        self._closed = True
        await self.precache.stop()
        await self.mse.stop()
        if self._partial_task and not self._partial_task.done():
            self._partial_task.cancel()
        await self._final_queue.put(None)
        try:
            await asyncio.wait_for(self._final_worker, timeout=2.0)
        except Exception:
            self._final_worker.cancel()


class LiveSubServer:
    def __init__(self, host: str, port: int, default_model: str, device: str) -> None:
        self.host = host
        self.port = port
        self.default_model = default_model
        self.model_pool = WhisperModelPool(preferred_device=device)
        self.translator = TranslationService()

    def _http_handler(self, connection: ServerConnection, request: Request) -> Optional[Response]:
        upgrade = request.headers.get("Upgrade", "").lower()
        if upgrade == "websocket":
            return None

        cors_headers = Headers(
            [
                ("Access-Control-Allow-Origin", "*"),
                ("Access-Control-Allow-Methods", "GET, OPTIONS"),
                ("Access-Control-Allow-Headers", "Content-Type"),
                ("Content-Type", "application/json; charset=utf-8"),
            ]
        )

        if request.path.startswith("/health"):
            body = json.dumps(
                {
                    "ok": True,
                    "version": SERVER_VERSION,
                    "device": self.model_pool.active_device,
                    "computeType": self.model_pool.active_compute_type,
                    "defaultModel": self.default_model,
                    "loadedModels": self.model_pool.loaded_models(),
                    "features": ["mse_lookahead", "precache_sync", "live_asr"],
                },
                ensure_ascii=False,
            ).encode("utf-8")
            cors_headers["Content-Length"] = str(len(body))
            return Response(HTTPStatus.OK, "OK", cors_headers, body)

        body = json.dumps(
            {"service": "youtube-live-sub-server", "version": SERVER_VERSION, "ws": "/ws", "health": "/health"}
        ).encode("utf-8")
        cors_headers["Content-Length"] = str(len(body))
        return Response(HTTPStatus.OK, "OK", cors_headers, body)

    async def _ws_handler(self, ws: ServerConnection) -> None:
        peer = ws.remote_address
        logger.info("Client connected: %s", peer)
        session = ClientSession(ws, self.model_pool, self.translator, self.default_model)
        try:
            async for message in ws:
                if isinstance(message, (bytes, bytearray)):
                    await session.handle_pcm(bytes(message))
                elif isinstance(message, str):
                    try:
                        data = json.loads(message)
                    except json.JSONDecodeError:
                        continue
                    msg_type = data.get("type")
                    if msg_type == "config":
                        await session.apply_config(data)
                    elif msg_type == "precache_start":
                        await session.handle_precache_start(data)
                    elif msg_type == "precache_seek":
                        await session.handle_precache_seek(data)
                    elif msg_type == "precache_stop":
                        await session.precache.stop()
                    elif msg_type == "mse_start":
                        await session.handle_mse_start(data)
                    elif msg_type == "mse_chunk":
                        await session.handle_mse_chunk(data)
                    elif msg_type == "mse_stop":
                        await session.mse.stop()
                    elif msg_type == "flush":
                        await session.handle_flush()
                    elif msg_type == "reset":
                        session.segmenter.reset()
                        session.context_pairs.clear()
                        session.last_source_prompt = ""
                    elif msg_type == "ping":
                        await session.send_json({"type": "pong", "ts": int(time.time() * 1000)})
        except Exception as exc:
            logger.info("Client %s disconnected: %s", peer, exc)
        finally:
            await session.close()
            logger.info("Client session closed: %s", peer)

    async def run(self, preload: bool = True) -> None:
        if preload:
            logger.info("Preloading default Whisper model '%s'...", self.default_model)
            info = await asyncio.to_thread(self.model_pool.get_model, self.default_model)
            logger.info(
                "Preload ready: model=%s device=%s compute_type=%s",
                info.model_size,
                info.device,
                info.compute_type,
            )

        stop_event = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop_event.set)
            except NotImplementedError:
                pass

        async with serve(
            self._ws_handler,
            self.host,
            self.port,
            process_request=self._http_handler,
            max_size=4 * 1024 * 1024,
            ping_interval=20,
            ping_timeout=20,
        ):
            logger.info(
                "Server v%s listening on ws://%s:%d/ws (health: http://%s:%d/health)",
                SERVER_VERSION,
                self.host,
                self.port,
                self.host,
                self.port,
            )
            try:
                await stop_event.wait()
            except asyncio.CancelledError:
                pass
        await self.translator.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="YouTube Pre-Cache & Live Speech Translation Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    parser.add_argument(
        "--model",
        default="small",
        choices=["tiny", "base", "small", "medium", "large-v3-turbo"],
        help="Default Whisper model size (default: small)",
    )
    parser.add_argument(
        "--device",
        default="auto",
        choices=["auto", "cuda", "cpu"],
        help="Inference device (default: auto)",
    )
    parser.add_argument("--no-preload", action="store_true", help="Skip model preload at startup")
    args = parser.parse_args()

    srv = LiveSubServer(args.host, args.port, args.model, args.device)
    try:
        asyncio.run(srv.run(preload=not args.no_preload))
    except KeyboardInterrupt:
        logger.info("Server stopped by user.")


if __name__ == "__main__":
    main()
