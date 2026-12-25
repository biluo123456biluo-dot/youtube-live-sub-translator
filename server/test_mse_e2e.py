"""End-to-end verification of YouTube MSE Lookahead Tap (WebM Opus + fMP4 AAC) -> PyAV -> GPU Whisper -> Batch ZH."""

from __future__ import annotations

import asyncio
import base64
import json
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
import websockets


def synthesize_speech_wav(text: str, out_wav: Path) -> None:
    ps = f"""
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$v = $s.GetInstalledVoices() | ForEach-Object {{ $_.VoiceInfo }} | Where-Object {{ $_.Culture.Name -like 'en*' }} | Select-Object -First 1
if ($v) {{ $s.SelectVoice($v.Name) }}
$s.SetOutputToWaveFile('{str(out_wav)}')
$s.Speak('{text.replace("'", "''")}')
$s.Dispose()
"""
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=True)


async def test_format(label: str, video_id: str, mime: str, file_bytes: bytes, split_size: int) -> None:
    t0 = time.perf_counter()
    cues = []
    async with websockets.connect("ws://127.0.0.1:8765/ws", proxy=None) as ws:
        await ws.send(
            json.dumps(
                {
                    "type": "mse_start",
                    "videoId": video_id,
                    "sourceLang": "auto",
                    "modelSize": "small",
                    "duration": 10.0,
                    "forceRefresh": True,
                    "translator": {"engine": "google_free", "targetLang": "zh-CN"},
                }
            )
        )
        # Wait for ready status
        status_msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
        assert status_msg.get("type") == "precache_status", f"Unexpected: {status_msg}"

        # Feed raw file in arbitrary small chunks simulating YouTube SourceBuffer.appendBuffer()
        for off in range(0, len(file_bytes), split_size):
            chunk = file_bytes[off : off + split_size]
            await ws.send(
                json.dumps(
                    {
                        "type": "mse_chunk",
                        "videoId": video_id,
                        "trackId": 1,
                        "mimeType": mime,
                        "timestampOffset": 0.0,
                        "duration": 10.0,
                        "dataB64": base64.b64encode(chunk).decode("ascii"),
                    }
                )
            )
            await asyncio.sleep(0.02)

        # Wait for emitted synced cues (including idle flush)
        deadline = time.perf_counter() + 15.0
        while time.perf_counter() < deadline:
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=2.5)
            except asyncio.TimeoutError:
                if cues:
                    break
                continue
            msg = json.loads(raw)
            if msg.get("type") == "precache_cues":
                for c in msg.get("cues") or []:
                    cues.append(c)
                    print(
                        f"  [{label}] [{c['start']:.2f}s - {c['end']:.2f}s] "
                        f"({c['lang']}) {c['sourceText']} => {c['translatedText']}"
                    )

    elapsed = time.perf_counter() - t0
    print(f"PASS {label}: {len(cues)} synced cue(s) in {elapsed:.2f}s")
    assert len(cues) >= 1, f"{label} produced no cues"
    assert all(c["translatedText"] for c in cues), f"{label} missing translation"


async def main() -> None:
    async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
        h = (await client.get("http://127.0.0.1:8765/health")).json()
        print("HEALTH:", h)
        assert h["ok"] and "mse_lookahead" in h.get("features", [])

    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        wav = td / "speech.wav"
        webm = td / "speech.webm"
        mp4 = td / "speech.m4a"
        synthesize_speech_wav(
            "Good evening everyone. Today we are testing zero latency subtitles placed at the bottom of the YouTube video. Every sentence is pre cached ahead of playback.",
            wav,
        )
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(wav), "-c:a", "libopus", "-b:a", "96k", str(webm)],
            check=True,
        )
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(wav),
                "-c:a",
                "aac",
                "-movflags",
                "frag_keyframe+empty_moov+default_base_moof",
                "-frag_duration",
                "3000000",
                str(mp4),
            ],
            check=True,
        )

        print("[1/3] Testing YouTube WebM Opus MSE Lookahead pipeline (chunked 24KB)...")
        await test_format("WEBM_OPUS", "test_webm_vid", 'audio/webm; codecs="opus"', webm.read_bytes(), 24576)

        print("[2/3] Testing YouTube fMP4 AAC MSE Lookahead pipeline (chunked 24KB)...")
        await test_format("FMP4_AAC", "test_mp4_vid", 'audio/mp4; codecs="mp4a.40.2"', mp4.read_bytes(), 24576)

        print("[3/3] Testing instant local disk cache hit on re-watch...")
        t1 = time.perf_counter()
        async with websockets.connect("ws://127.0.0.1:8765/ws", proxy=None) as ws:
            await ws.send(
                json.dumps(
                    {
                        "type": "mse_start",
                        "videoId": "test_webm_vid",
                        "sourceLang": "auto",
                        "modelSize": "small",
                        "duration": 10.0,
                        "forceRefresh": False,
                        "translator": {"engine": "google_free", "targetLang": "zh-CN"},
                    }
                )
            )
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
            hit_ms = (time.perf_counter() - t1) * 1000
            print(f"  CACHE_HIT in {hit_ms:.1f}ms fromCache={msg.get('fromCache')} cues={len(msg.get('cues') or [])}")
            assert msg.get("fromCache") is True and len(msg.get("cues") or []) >= 1

    print("ALL MSE LOOKAHEAD E2E TESTS PASSED!")


if __name__ == "__main__":
    asyncio.run(main())
