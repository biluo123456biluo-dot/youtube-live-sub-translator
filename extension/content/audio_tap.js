/**
 * MAIN-world passive audio MSE tap: observes YouTube's native ahead-of-playhead
 * audio SourceBuffer.appendBuffer() calls (30-90s ahead of playback).
 * Buffers init + early chunks until content.js signals readiness so 00:00 is never missed,
 * and supports replaying recent buffered chunks when the user changes language/model.
 */
(() => {
  'use strict';

  if (window.__ylstMseTapInstalled) return;
  window.__ylstMseTapInstalled = true;

  let nextTrackId = 1;
  let contentReady = false;
  let currentVideoId = '';
  const initByTrack = new Map(); // trackId -> { videoId, trackId, mimeType, timestampOffset, duration, bytes }
  let recentChunks = []; // rolling buffer for replay & pre-ready catchup
  const MAX_RECENT_CHUNKS = 50;

  function getCurrentVideoId() {
    if (location.pathname === '/watch') {
      return new URLSearchParams(location.search).get('v') || '';
    }
    if (location.pathname.startsWith('/live/')) {
      return location.pathname.split('/')[2] || '';
    }
    return '';
  }

  function isAdPlaying() {
    const player = document.querySelector('#movie_player');
    return Boolean(player && player.classList.contains('ad-showing'));
  }

  function getVideoDuration() {
    const v = document.querySelector('video.html5-main-video');
    return v && Number.isFinite(v.duration) ? v.duration : 0;
  }

  function toUint8Copy(data) {
    if (data instanceof ArrayBuffer) {
      return new Uint8Array(data.slice(0));
    }
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    }
    return null;
  }

  function looksLikeInit(bytes, mime) {
    if (!bytes || bytes.length < 12) return false;
    // WebM EBML header: 1A 45 DF A3
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return true;
    }
    if (mime.includes('mp4')) {
      // Check first 48 bytes for 'ftyp' or 'moov'
      const limit = Math.min(bytes.length - 4, 48);
      for (let i = 0; i <= limit; i++) {
        if (
          (bytes[i] === 0x66 && bytes[i + 1] === 0x74 && bytes[i + 2] === 0x79 && bytes[i + 3] === 0x70) ||
          (bytes[i] === 0x6d && bytes[i + 1] === 0x6f && bytes[i + 2] === 0x6f && bytes[i + 3] === 0x76)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  function postChunk(entry) {
    const copy = entry.bytes.buffer.slice(
      entry.bytes.byteOffset,
      entry.bytes.byteOffset + entry.bytes.byteLength
    );
    window.postMessage(
      {
        __ylstMseAudio: true,
        videoId: entry.videoId,
        trackId: entry.trackId,
        mimeType: entry.mimeType,
        timestampOffset: entry.timestampOffset,
        duration: entry.duration || getVideoDuration(),
        buffer: copy,
      },
      '*',
      [copy]
    );
  }

  function flushForVideo(vid) {
    const sentInitTracks = new Set();
    for (const [tid, initEntry] of initByTrack.entries()) {
      if (!vid || initEntry.videoId === vid) {
        postChunk(initEntry);
        sentInitTracks.add(tid);
      }
    }
    for (const item of recentChunks) {
      if (!vid || item.videoId === vid) {
        if (item.isInit && sentInitTracks.has(item.trackId)) continue;
        postChunk(item);
      }
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.__ylstContentReady) {
      contentReady = true;
      const vid = event.data.videoId || getCurrentVideoId();
      flushForVideo(vid);
    } else if (event.data.__ylstReplayBuffered) {
      const vid = event.data.videoId || getCurrentVideoId();
      flushForVideo(vid);
    } else if (event.data.__ylstResetTap) {
      const vid = event.data.videoId || '';
      if (vid && vid !== currentVideoId) {
        currentVideoId = vid;
        initByTrack.clear();
        recentChunks = [];
      }
    }
  });

  function patchMediaSourceCtor(Ctor) {
    if (!Ctor || !Ctor.prototype || !Ctor.prototype.addSourceBuffer) return;
    const origAdd = Ctor.prototype.addSourceBuffer;

    Ctor.prototype.addSourceBuffer = function patchedAddSourceBuffer(mimeType) {
      const sb = origAdd.call(this, mimeType);
      try {
        const mime = String(mimeType || '').toLowerCase();
        if (mime.startsWith('audio/') && sb && typeof sb.appendBuffer === 'function') {
          const trackId = nextTrackId++;
          const origAppend = sb.appendBuffer;

          sb.appendBuffer = function patchedAppendBuffer(data) {
            try {
              const vid = getCurrentVideoId();
              if (vid && !isAdPlaying()) {
                if (vid !== currentVideoId) {
                  currentVideoId = vid;
                  initByTrack.clear();
                  recentChunks = [];
                }
                const bytes = toUint8Copy(data);
                if (bytes && bytes.byteLength > 0) {
                  const isInit = looksLikeInit(bytes, mime);
                  const entry = {
                    videoId: vid,
                    trackId,
                    mimeType: mime,
                    timestampOffset: Number(this.timestampOffset) || 0,
                    duration: getVideoDuration(),
                    isInit,
                    bytes,
                  };
                  if (isInit) {
                    initByTrack.set(trackId, entry);
                  }
                  recentChunks.push(entry);
                  if (recentChunks.length > MAX_RECENT_CHUNKS) {
                    recentChunks.shift();
                  }
                  if (contentReady) {
                    postChunk(entry);
                  }
                }
              }
            } catch (_) {}
            return origAppend.call(this, data);
          };
        }
      } catch (_) {}
      return sb;
    };
  }

  patchMediaSourceCtor(window.MediaSource);
  patchMediaSourceCtor(window.ManagedMediaSource);
})();
