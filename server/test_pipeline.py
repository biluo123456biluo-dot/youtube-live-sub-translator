"""End-to-end verification test for GPU Whisper ASR, translation, and live WebSocket server."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import httpx
import numpy as np
import websockets

from asr_engine import SAMPLE_RATE, StreamingAudioSegmenter, WhisperModelPool
from translator import TranslationService, TranslatorConfig


def synthesize_tts_wav_windows(text: str, lang_hint: str, out_wav: Path) -> bool:
    """Synthesize a short spoken English/Japanese clip using Windows SAPI for offline ASR verification."""
    ps_script = f"""
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = $synth.GetInstalledVoices() | ForEach-Object {{ $_.VoiceInfo }}
$target = $voices | Where-Object {{ $_.Culture.Name -like '{lang_hint}*' }} | Select-Object -First 1
if ($target) {{ $synth.SelectVoice($target.Name) }}
$synth.SetOutputToWaveFile('{str(out_wav)}')
$synth.Speak('{text.replace("'", "''")}')
$synth.Dispose()
"""
    res = subprocess.run(
        ["powershell", "-NoProfile", "-Command", ps_script],
        capture_output=True,
        text=True,
    )
    return res.returncode == 0 and out_wav.exists() and out_wav.stat().st_size > 1000


def load_wav_as_16k_int16(wav_path: Path) -> bytes:
    with wave.open(str(wav_path), "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    if sw != 2:
        raise ValueError(f"Expected 16-bit WAV, got {sw * 8}-bit")
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32)
    if ch > 1:
        data = data.reshape(-1, ch).mean(axis=1)
    if sr != SAMPLE_RATE:
        ratio = SAMPLE_RATE / sr
        new_len = int(len(data) * ratio)
        x_old = np.linspace(0, 1, len(data), endpoint=False)
        x_new = np.linspace(0, 1, new_len, endpoint=False)
        data = np.interp(x_new, x_old, data)
    return np.clip(data, -32768, 32767).astype(np.int16).tobytes()


async def run_tests() -> None:
    print("[1/4] Testing WhisperModelPool (CUDA auto-detection + DLL loading)...")
    pool = WhisperModelPool(preferred_device="auto")
    info = pool.get_model("small")
    print(f"      Loaded model={info.model_size}, device={info.device}, compute_type={info.compute_type}")

    print("[2/4] Testing TranslationService (JA -> ZH and EN -> ZH)...")
    translator = TranslationService()
    cfg = TranslatorConfig(engine="google_free", target_lang="zh-CN")
    r_ja = await translator.translate("おはようございます、今日はYouTubeの動画を翻訳します。", "ja", cfg)
    r_en = await translator.translate("Real-time subtitles below the video will never block the picture.", "en", cfg)
    print(f"      JA->ZH ({r_ja.engine_used}): {r_ja.text}")
    print(f"      EN->ZH ({r_en.engine_used}): {r_en.text}")
    assert r_ja.text, "JA translation returned empty"
    assert r_en.text, "EN translation returned empty"
    await translator.close()

    print("[3/4] Testing StreamingAudioSegmenter + Whisper ASR on synthesized speech...")
    with tempfile.TemporaryDirectory() as td:
        wav_path = Path(td) / "sample_en.wav"
        ok = synthesize_tts_wav_windows(
            "Hello everyone, welcome to this live translation test for YouTube videos.",
            "en",
            wav_path,
        )
        assert ok, "Windows SAPI speech synthesis failed"
        pcm_bytes = load_wav_as_16k_int16(wav_path)
        # Add 0.8s trailing silence so VAD finalizes naturally
        pcm_bytes += np.zeros(int(SAMPLE_RATE * 0.8), dtype=np.int16).tobytes()

        seg = StreamingAudioSegmenter()
        chunk_bytes = 3200  # 100ms @ 16kHz Int16
        finals = []
        partials = []
        for i in range(0, len(pcm_bytes), chunk_bytes):
            jobs = seg.feed_pcm16(pcm_bytes[i : i + chunk_bytes])
            for j in jobs:
                if j.is_final:
                    finals.append(j)
                else:
                    partials.append(j)
        flushed = seg.flush()
        if flushed:
            finals.append(flushed)

        print(f"      Segmenter produced {len(partials)} partial(s) and {len(finals)} final(s).")
        assert len(finals) >= 1, "Expected at least one final utterance from VAD"
        rec = pool.transcribe(finals[0].audio_f32, model_size="small", source_lang="en", beam_size=3)
        print(f"      ASR recognized ({rec.lang}, {rec.inference_ms}ms): {rec.text}")
        assert "welcome" in rec.text.lower() or "youtube" in rec.text.lower() or "translation" in rec.text.lower()

        print("[4/4] Testing live WebSocket + HTTP /health end-to-end...")
        from server import LiveSubServer

        port = 18765
        srv = LiveSubServer("127.0.0.1", port, default_model="small", device="auto")
        srv.model_pool = pool  # reuse already-loaded model
        server_task = asyncio.create_task(srv.run(preload=False))
        await asyncio.sleep(0.5)

        try:
            async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
                resp = await client.get(f"http://127.0.0.1:{port}/health")
                resp.raise_for_status()
                health = resp.json()
                print(f"      /health -> {health}")
                assert health["ok"] is True

            async with websockets.connect(f"ws://127.0.0.1:{port}/ws", proxy=None) as ws:
                await ws.send(
                    json.dumps(
                        {
                            "type": "config",
                            "sourceLang": "auto",
                            "modelSize": "small",
                            "translator": {"engine": "google_free", "targetLang": "zh-CN"},
                        }
                    )
                )
                # Wait for ready
                got_ready = False
                for _ in range(5):
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                    if msg.get("type") == "ready":
                        got_ready = True
                        print(f"      WS ready -> device={msg['device']} model={msg['modelSize']}")
                        break
                assert got_ready, "Did not receive WS ready message"

                # Stream audio chunks
                for i in range(0, len(pcm_bytes), chunk_bytes):
                    await ws.send(pcm_bytes[i : i + chunk_bytes])
                await ws.send(json.dumps({"type": "flush"}))

                got_final = None
                for _ in range(15):
                    raw_msg = await asyncio.wait_for(ws.recv(), timeout=15)
                    msg = json.loads(raw_msg)
                    if msg.get("type") == "subtitle":
                        tag = "FINAL" if msg["isFinal"] else "PARTIAL"
                        print(
                            f"      WS [{tag}] ({msg['lang']}, {msg['latencyMs']}ms) "
                            f"{msg['sourceText']} => {msg['translatedText']}"
                        )
                        if msg["isFinal"]:
                            got_final = msg
                            break
                assert got_final is not None, "Did not receive final subtitle over WS"
                assert got_final["translatedText"], "Final translatedText was empty"
        finally:
            server_task.cancel()
            try:
                await server_task
            except asyncio.CancelledError:
                pass

    print("ALL END-TO-END TESTS PASSED!")


if __name__ == "__main__":
    asyncio.run(run_tests())
