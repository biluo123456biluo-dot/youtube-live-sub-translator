const DEFAULT_SETTINGS = {
  serverUrl: 'ws://127.0.0.1:8765/ws',
  workMode: 'precache', // precache (点播0延迟预缓存) | live (直播实时听译)
  autoPrecache: true, // 打开 YouTube 视频自动开始超前缓存
  sourceLang: 'auto', // auto | ja | en
  modelSize: 'small', // tiny | base | small | medium | large-v3-turbo
  layoutMode: 'overlay', // overlay (视频内下部透明字幕·默认) | below | sidebar | hidden
  overlayStyle: 'pill', // pill (轻柔半透黑底) | outline (纯黑描边全透明)
  fullscreenShrink: false, // 仅 below 外置栏模式生效
  showOriginal: true,
  fontSize: 24,
  maxLines: 2,
  syncOffsetSec: 0,
  partialIntervalMs: 550,
  pauseMs: 360,
  translator: {
    engine: 'google_free', // google_free | openai_compatible | none
    targetLang: 'zh-CN',
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    proxy: '',
    fastPartialWithGoogle: true,
  },
};

const MAX_TRANSCRIPT_ITEMS = 1200;

let runtimeState = {
  mode: 'idle', // idle | precache | live
  activeTabId: null,
  activeVideoId: '',
  status: 'idle', // idle | starting | resolving | caching | completed | connecting | loading_model | listening | error
  statusMessage: '未启动',
  paused: false,
  device: '',
  computeType: '',
  modelSize: '',
  audioLevel: 0,
  videoTime: 0,
  cachedFrom: 0,
  cachedUntil: 0,
  duration: 0,
  completed: false,
  currentSubtitle: null,
  transcript: [],
};

let creatingOffscreenPromise = null;
let precacheWs = null;
let precachePingTimer = null;
let pendingMseChunks = [];

function mergeSettings(stored) {
  const base = stored && typeof stored === 'object' ? stored : {};
  // Migrate v1 users smoothly to new v2 defaults if they haven't explicitly picked v2 options
  const merged = {
    ...DEFAULT_SETTINGS,
    ...base,
    translator: {
      ...DEFAULT_SETTINGS.translator,
      ...(base.translator && typeof base.translator === 'object' ? base.translator : {}),
    },
  };
  if (!base._schemaVersion || base._schemaVersion < 2) {
    merged.layoutMode = 'overlay';
    merged.workMode = 'precache';
    merged.autoPrecache = true;
    merged.fontSize = 24;
    merged.partialIntervalMs = 550;
    merged.pauseMs = 360;
    merged._schemaVersion = 2;
  }
  return merged;
}

async function getSettings() {
  const res = await chrome.storage.local.get('ylstSettings');
  const merged = mergeSettings(res.ylstSettings);
  if (!res.ylstSettings || (res.ylstSettings._schemaVersion || 0) < 2) {
    await chrome.storage.local.set({ ylstSettings: merged });
  }
  return merged;
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = mergeSettings({
    ...current,
    ...partial,
    _schemaVersion: 2,
    translator: {
      ...current.translator,
      ...(partial.translator || {}),
    },
  });
  await chrome.storage.local.set({ ylstSettings: next });
  return next;
}

function updateBadge(status, paused) {
  if (status === 'completed') {
    chrome.action.setBadgeText({ text: 'SYNC' });
    chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
  } else if (status === 'caching' || status === 'resolving') {
    chrome.action.setBadgeText({ text: '缓存' });
    chrome.action.setBadgeBackgroundColor({ color: '#0ea5e9' });
  } else if (status === 'listening') {
    chrome.action.setBadgeText({ text: paused ? '暂停' : 'LIVE' });
    chrome.action.setBadgeBackgroundColor({ color: paused ? '#d97706' : '#10b981' });
  } else if (status === 'connecting' || status === 'loading_model' || status === 'starting') {
    chrome.action.setBadgeText({ text: '...' });
    chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
  } else if (status === 'error') {
    chrome.action.setBadgeText({ text: 'ERR' });
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

function getPublicState() {
  return {
    mode: runtimeState.mode,
    activeTabId: runtimeState.activeTabId,
    activeVideoId: runtimeState.activeVideoId,
    status: runtimeState.status,
    statusMessage: runtimeState.statusMessage,
    paused: runtimeState.paused,
    device: runtimeState.device,
    computeType: runtimeState.computeType,
    modelSize: runtimeState.modelSize,
    audioLevel: runtimeState.audioLevel,
    cachedFrom: runtimeState.cachedFrom,
    cachedUntil: runtimeState.cachedUntil,
    duration: runtimeState.duration,
    completed: runtimeState.completed,
    currentSubtitle: runtimeState.currentSubtitle,
    transcriptCount: runtimeState.transcript.length,
  };
}

function broadcastToUI(payload, explicitTabId = null) {
  chrome.runtime.sendMessage(payload).catch(() => {});
  const tid = explicitTabId != null ? explicitTabId : runtimeState.activeTabId;
  if (tid != null) {
    chrome.tabs.sendMessage(tid, payload).catch(() => {});
  }
}

async function broadcastSettingsToAllYouTubeTabs(settings) {
  chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', settings }).catch(() => {});
  try {
    const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    for (const tab of tabs) {
      if (tab.id != null) {
        chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings }).catch(() => {});
      }
    }
  } catch (_) {}
}

function mergeTranscriptCues(existing, incoming, replace = false) {
  let base = replace ? [] : existing.slice();
  for (const cue of incoming) {
    const item = {
      start: cue.start,
      end: cue.end,
      videoTime: cue.start,
      sourceText: cue.sourceText || '',
      translatedText: cue.translatedText || '',
      lang: cue.lang || '',
      isFinal: true,
      isCue: true,
    };
    const idx = base.findIndex((b) => typeof b.start === 'number' && Math.abs(b.start - item.start) <= 0.35);
    if (idx >= 0) {
      base[idx] = item;
    } else {
      base.push(item);
    }
  }
  base.sort((a, b) => (a.start || 0) - (b.start || 0));
  if (base.length > MAX_TRANSCRIPT_ITEMS) {
    base = base.slice(-MAX_TRANSCRIPT_ITEMS);
  }
  return base;
}

// =========================================================================
// Pre-Cache Zero-Latency Sync Controller (WebSocket in Service Worker)
// =========================================================================

function closePrecacheWs(sendStop = false) {
  pendingMseChunks = [];
  if (precachePingTimer) {
    clearInterval(precachePingTimer);
    precachePingTimer = null;
  }
  if (precacheWs) {
    try {
      if (sendStop && precacheWs.readyState === WebSocket.OPEN) {
        precacheWs.send(JSON.stringify({ type: 'mse_stop' }));
        precacheWs.send(JSON.stringify({ type: 'precache_stop' }));
      }
      precacheWs.onopen = null;
      precacheWs.onmessage = null;
      precacheWs.onerror = null;
      precacheWs.onclose = null;
      precacheWs.close();
    } catch (_) {}
    precacheWs = null;
  }
}

async function stopPrecache(clearCues = false) {
  const prevTab = runtimeState.activeTabId;
  closePrecacheWs(true);
  if (runtimeState.mode === 'precache') {
    runtimeState.mode = 'idle';
    runtimeState.activeTabId = null;
    runtimeState.status = 'idle';
    runtimeState.statusMessage = '已停止预缓存';
    runtimeState.completed = false;
    if (clearCues) {
      runtimeState.transcript = [];
      runtimeState.cachedFrom = 0;
      runtimeState.cachedUntil = 0;
      runtimeState.duration = 0;
    }
    updateBadge('idle', false);
    broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, prevTab);
  }
  return { ok: true, state: getPublicState() };
}

async function startPrecacheForTab(tabId, { videoId, url, startTime = 0, duration = 0, forceRefresh = false }) {
  if (!videoId) {
    return { ok: false, error: '当前页面不是可缓存的 YouTube 视频页。' };
  }

  if (runtimeState.mode === 'live') {
    await stopLiveCapture(false);
  }
  closePrecacheWs(true);

  const settings = await getSettings();
  const isNewVideo = videoId !== runtimeState.activeVideoId || forceRefresh;
  runtimeState.mode = 'precache';
  runtimeState.activeTabId = tabId;
  runtimeState.activeVideoId = videoId;
  runtimeState.status = 'resolving';
  runtimeState.statusMessage = '正在连接本地 GPU 超前缓冲服务...';
  runtimeState.paused = false;
  runtimeState.completed = false;
  if (duration > 0) runtimeState.duration = duration;
  if (isNewVideo) {
    runtimeState.transcript = [];
    runtimeState.cachedFrom = startTime || 0;
    runtimeState.cachedUntil = startTime || 0;
    if (duration <= 0) runtimeState.duration = 0;
  }

  updateBadge('resolving', false);
  broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, tabId);

  const wsUrl = settings.serverUrl || 'ws://127.0.0.1:8765/ws';
  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    runtimeState.status = 'error';
    runtimeState.statusMessage = `后端地址无效: ${err.message || err}`;
    updateBadge('error', false);
    broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, tabId);
    return { ok: false, error: runtimeState.statusMessage };
  }

  precacheWs = ws;

  ws.onopen = () => {
    if (precacheWs !== ws) return;
    ws.send(
      JSON.stringify({
        type: 'mse_start',
        videoId,
        sourceLang: settings.sourceLang || 'auto',
        modelSize: settings.modelSize || 'small',
        duration: Number(duration) || 0,
        forceRefresh: Boolean(forceRefresh),
        translator: settings.translator || DEFAULT_SETTINGS.translator,
      })
    );
    // Flush any MSE chunks buffered while WS was opening
    while (pendingMseChunks.length > 0 && ws.readyState === WebSocket.OPEN) {
      const ch = pendingMseChunks.shift();
      if (ch.videoId === videoId) {
        ws.send(JSON.stringify({ type: 'mse_chunk', ...ch }));
      }
    }
    if (precachePingTimer) clearInterval(precachePingTimer);
    precachePingTimer = setInterval(() => {
      if (precacheWs && precacheWs.readyState === WebSocket.OPEN) {
        precacheWs.send(JSON.stringify({ type: 'ping' }));
      }
    }, 15000);
  };

  ws.onmessage = (event) => {
    if (precacheWs !== ws || typeof event.data !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    if (msg.type === 'precache_cues') {
      if (msg.videoId && msg.videoId !== runtimeState.activeVideoId) return;
      runtimeState.cachedFrom = typeof msg.cachedFrom === 'number' ? msg.cachedFrom : runtimeState.cachedFrom;
      runtimeState.cachedUntil = typeof msg.cachedUntil === 'number' ? msg.cachedUntil : runtimeState.cachedUntil;
      runtimeState.duration = typeof msg.duration === 'number' && msg.duration > 0 ? msg.duration : runtimeState.duration;
      runtimeState.completed = Boolean(msg.completed);
      runtimeState.status = msg.completed ? 'completed' : 'caching';
      if (Array.isArray(msg.cues) && msg.cues.length > 0) {
        runtimeState.transcript = mergeTranscriptCues(runtimeState.transcript, msg.cues, Boolean(msg.replace));
      }
      updateBadge(runtimeState.status, false);
      broadcastToUI({ type: 'PRECACHE_CUES', payload: msg, state: getPublicState() }, tabId);
    } else if (msg.type === 'precache_status') {
      if (msg.videoId && msg.videoId !== runtimeState.activeVideoId) return;
      runtimeState.status = msg.state || runtimeState.status;
      runtimeState.statusMessage = msg.message || runtimeState.statusMessage;
      if (msg.device) runtimeState.device = msg.device;
      if (msg.modelSize) runtimeState.modelSize = msg.modelSize;
      if (typeof msg.cachedUntil === 'number') runtimeState.cachedUntil = msg.cachedUntil;
      if (typeof msg.duration === 'number' && msg.duration > 0) runtimeState.duration = msg.duration;
      if (msg.state === 'completed') runtimeState.completed = true;
      updateBadge(runtimeState.status, false);
      broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, tabId);
    } else if (msg.type === 'precache_fallback') {
      runtimeState.status = 'error';
      runtimeState.statusMessage = msg.reason || '超前缓存不可用，请按 Alt+T 使用实时听译';
      updateBadge('error', false);
      broadcastToUI(
        { type: 'PRECACHE_FALLBACK', reason: runtimeState.statusMessage, state: getPublicState() },
        tabId
      );
    }
  };

  ws.onerror = () => {};

  ws.onclose = () => {
    if (precacheWs !== ws) return;
    if (precachePingTimer) {
      clearInterval(precachePingTimer);
      precachePingTimer = null;
    }
    precacheWs = null;
    if (runtimeState.mode === 'precache' && !runtimeState.completed && runtimeState.status !== 'error') {
      runtimeState.status = 'error';
      runtimeState.statusMessage = `未连接到本地服务 (${wsUrl})，请确认 start_server.bat 已运行`;
      updateBadge('error', false);
      broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, tabId);
    }
  };

  // Ask content script to replay any already-buffered MSE init + early audio chunks
  chrome.tabs.sendMessage(tabId, { type: 'REPLAY_MSE_BUFFERED', videoId }).catch(() => {});

  return { ok: true, state: getPublicState() };
}

async function seekPrecache(videoId, startTime) {
  if (runtimeState.mode !== 'precache' || videoId !== runtimeState.activeVideoId) {
    return { ok: false };
  }
  if (runtimeState.completed) {
    return { ok: true, alreadyComplete: true };
  }
  if (precacheWs && precacheWs.readyState === WebSocket.OPEN) {
    precacheWs.send(
      JSON.stringify({
        type: 'precache_seek',
        videoId,
        startTime: Number(startTime) || 0,
      })
    );
    return { ok: true };
  }
  // Reconnect from seek position if WS closed
  if (runtimeState.activeTabId != null) {
    const tab = await chrome.tabs.get(runtimeState.activeTabId).catch(() => null);
    if (tab && tab.url) {
      return await startPrecacheForTab(runtimeState.activeTabId, {
        videoId,
        url: tab.url,
        startTime,
        forceRefresh: false,
      });
    }
  }
  return { ok: false };
}

// =========================================================================
// Live Tab Audio Capture Controller (For Live Streams / Fallback)
// =========================================================================

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen/offscreen.html');
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (existing.length > 0) return;
  }
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }
  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Capture active YouTube tab audio for live speech translation while preserving audio playback.',
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });
  await creatingOffscreenPromise;
}

async function sendToOffscreen(payload) {
  try {
    return await chrome.runtime.sendMessage({ target: 'offscreen', ...payload });
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

async function startLiveCaptureForTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab || !tab.url || !tab.url.startsWith('https://www.youtube.com/')) {
    return { ok: false, error: '请先切换到正在播放视频的 YouTube 标签页。' };
  }

  await stopPrecache(false);
  if (runtimeState.mode === 'live') {
    await stopLiveCapture(false);
  }

  const settings = await getSettings();
  runtimeState.mode = 'live';
  runtimeState.activeTabId = tabId;
  runtimeState.status = 'starting';
  runtimeState.statusMessage = '正在获取标签页实时音频流...';
  runtimeState.paused = false;
  updateBadge('starting', false);
  broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, tabId);

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    runtimeState.mode = 'idle';
    runtimeState.activeTabId = null;
    runtimeState.status = 'idle';
    runtimeState.statusMessage = '需要按 Alt+T 或点击插件图标启动实时听译';
    updateBadge('idle', false);
    broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, tabId);
    return {
      ok: false,
      needGesture: true,
      error: '实时音频采集模式需要按 Alt+T 或点击浏览器右上角插件图标启动。',
      rawError: String(err),
    };
  }

  try {
    await ensureOffscreenDocument();
    const resp = await sendToOffscreen({
      type: 'OFFSCREEN_START',
      streamId,
      tabId,
      settings,
    });
    if (!resp || resp.ok === false) {
      throw new Error((resp && resp.error) || 'Offscreen 音频采集启动失败');
    }
    return { ok: true, state: getPublicState() };
  } catch (err) {
    runtimeState.mode = 'idle';
    runtimeState.activeTabId = null;
    runtimeState.status = 'error';
    runtimeState.statusMessage = `启动失败: ${err.message || err}`;
    updateBadge('error', false);
    broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, tabId);
    return { ok: false, error: runtimeState.statusMessage };
  }
}

async function stopLiveCapture(clearSubtitle = false) {
  const prevTab = runtimeState.activeTabId;
  await sendToOffscreen({ type: 'OFFSCREEN_STOP' });
  if (runtimeState.mode === 'live') {
    runtimeState.mode = 'idle';
    runtimeState.activeTabId = null;
    runtimeState.status = 'idle';
    runtimeState.statusMessage = '已停止';
    runtimeState.paused = false;
    runtimeState.audioLevel = 0;
    if (clearSubtitle) {
      runtimeState.currentSubtitle = null;
    }
    updateBadge('idle', false);
    broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() }, prevTab);
  }
  return { ok: true, state: getPublicState() };
}

async function stopAll(clearData = false) {
  await stopPrecache(clearData);
  await stopLiveCapture(clearData);
  return { ok: true, state: getPublicState() };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === runtimeState.activeTabId) {
    stopAll(true);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id == null) return;

  if (command === 'toggle-live-sub') {
    const settings = await getSettings();
    const isRunning = runtimeState.activeTabId === tab.id && runtimeState.mode !== 'idle';
    if (isRunning) {
      await stopAll(false);
    } else if (settings.workMode === 'precache' && tab.url && tab.url.includes('/watch')) {
      const vid = new URL(tab.url).searchParams.get('v') || '';
      if (vid) {
        await startPrecacheForTab(tab.id, { videoId: vid, url: tab.url, startTime: 0 });
      } else {
        await startLiveCaptureForTab(tab.id);
      }
    } else {
      await startLiveCaptureForTab(tab.id);
    }
  } else if (command === 'toggle-pip-window') {
    chrome.tabs.sendMessage(tab.id, { type: 'REQUEST_PIP_HINT' }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;

  (async () => {
    switch (msg.type) {
      case 'GET_STATE': {
        const settings = await getSettings();
        sendResponse({
          ok: true,
          state: getPublicState(),
          settings,
          transcript: msg.includeTranscript ? runtimeState.transcript : undefined,
        });
        return;
      }

      case 'START_PRECACHE': {
        let tabId = msg.tabId ?? (sender.tab && sender.tab.id);
        let url = msg.url || (sender.tab && sender.tab.url) || '';
        if (tabId == null) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab) {
            tabId = tab.id;
            if (!url) url = tab.url || '';
          }
        }
        let videoId = msg.videoId || '';
        if (!videoId && url) {
          try {
            const u = new URL(url);
            videoId = u.searchParams.get('v') || '';
          } catch (_) {}
        }
        const res = await startPrecacheForTab(tabId, {
          videoId,
          url,
          startTime: Number(msg.startTime) || 0,
          duration: Number(msg.duration) || 0,
          forceRefresh: Boolean(msg.forceRefresh),
        });
        sendResponse(res);
        return;
      }

      case 'MSE_AUDIO_CHUNK': {
        if (runtimeState.mode !== 'precache' || !msg.videoId || msg.videoId !== runtimeState.activeVideoId) {
          sendResponse({ ok: false });
          return;
        }
        const chunkPayload = {
          videoId: msg.videoId,
          trackId: msg.trackId,
          mimeType: msg.mimeType,
          timestampOffset: msg.timestampOffset,
          duration: msg.duration,
          dataB64: msg.dataB64,
        };
        if (precacheWs && precacheWs.readyState === WebSocket.OPEN) {
          precacheWs.send(JSON.stringify({ type: 'mse_chunk', ...chunkPayload }));
        } else if (precacheWs && precacheWs.readyState === WebSocket.CONNECTING) {
          pendingMseChunks.push(chunkPayload);
          if (pendingMseChunks.length > 60) pendingMseChunks.shift();
        }
        sendResponse({ ok: true });
        return;
      }

      case 'PRECACHE_SEEK': {
        const res = await seekPrecache(msg.videoId, msg.startTime);
        sendResponse(res);
        return;
      }

      case 'STOP_ALL':
      case 'STOP_CAPTURE': {
        const res = await stopAll(Boolean(msg.clearSubtitle));
        sendResponse(res);
        return;
      }

      case 'START_CAPTURE': {
        let tabId = msg.tabId ?? (sender.tab && sender.tab.id);
        if (tabId == null) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = tab ? tab.id : null;
        }
        if (tabId == null) {
          sendResponse({ ok: false, error: '未找到活动标签页' });
          return;
        }
        const res = await startLiveCaptureForTab(tabId);
        if (!res.ok && res.needGesture && chrome.action && chrome.action.openPopup) {
          try {
            await chrome.action.openPopup();
          } catch (_) {}
        }
        sendResponse(res);
        return;
      }

      case 'TOGGLE_PAUSE': {
        if (runtimeState.mode !== 'live' || runtimeState.activeTabId == null) {
          sendResponse({ ok: false, error: '当前未在实时听译中' });
          return;
        }
        runtimeState.paused = typeof msg.paused === 'boolean' ? msg.paused : !runtimeState.paused;
        await sendToOffscreen({ type: 'OFFSCREEN_SET_PAUSED', paused: runtimeState.paused });
        updateBadge(runtimeState.status, runtimeState.paused);
        broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() });
        sendResponse({ ok: true, paused: runtimeState.paused });
        return;
      }

      case 'UPDATE_SETTINGS': {
        const prev = await getSettings();
        const next = await saveSettings(msg.settings || {});
        if (runtimeState.mode === 'live' && runtimeState.activeTabId != null) {
          await sendToOffscreen({ type: 'OFFSCREEN_UPDATE_CONFIG', settings: next });
        }
        // If model/lang/translator changed while precaching, restart precache seamlessly
        const needsRecache =
          runtimeState.mode === 'precache' &&
          runtimeState.activeTabId != null &&
          (prev.sourceLang !== next.sourceLang ||
            prev.modelSize !== next.modelSize ||
            prev.translator.engine !== next.translator.engine ||
            prev.translator.model !== next.translator.model);
        await broadcastSettingsToAllYouTubeTabs(next);
        if (needsRecache && runtimeState.activeVideoId) {
          const tab = await chrome.tabs.get(runtimeState.activeTabId).catch(() => null);
          if (tab && tab.url) {
            startPrecacheForTab(runtimeState.activeTabId, {
              videoId: runtimeState.activeVideoId,
              url: tab.url,
              startTime: runtimeState.videoTime || 0,
              forceRefresh: false,
            });
          }
        }
        sendResponse({ ok: true, settings: next });
        return;
      }

      case 'CLEAR_TRANSCRIPT': {
        runtimeState.transcript = [];
        runtimeState.currentSubtitle = null;
        if (runtimeState.mode === 'live' && runtimeState.activeTabId != null) {
          await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
        }
        broadcastToUI({ type: 'TRANSCRIPT_CLEARED' });
        sendResponse({ ok: true });
        return;
      }

      case 'VIDEO_CHANGED': {
        if (sender.tab && sender.tab.id === runtimeState.activeTabId) {
          runtimeState.currentSubtitle = null;
          runtimeState.videoTime = 0;
          if (runtimeState.mode === 'live') {
            await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
          } else if (runtimeState.mode === 'precache' && msg.videoId !== runtimeState.activeVideoId) {
            await stopPrecache(true);
          }
          broadcastToUI({ type: 'VIDEO_RESET_NOTICE', videoId: msg.videoId || '' }, sender.tab.id);
        }
        sendResponse({ ok: true });
        return;
      }

      case 'SYNC_VIDEO_TIME': {
        if (sender.tab && sender.tab.id === runtimeState.activeTabId && typeof msg.videoTime === 'number') {
          runtimeState.videoTime = msg.videoTime;
        }
        sendResponse({ ok: true });
        return;
      }

      case 'OPEN_SIDE_PANEL': {
        let tabId = msg.tabId || (sender.tab && sender.tab.id);
        if (tabId == null) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = tab ? tab.id : null;
        }
        if (tabId != null && chrome.sidePanel && chrome.sidePanel.open) {
          try {
            await chrome.sidePanel.open({ tabId });
            sendResponse({ ok: true });
            return;
          } catch (err) {
            sendResponse({ ok: false, error: String(err) });
            return;
          }
        }
        sendResponse({ ok: false, error: '当前浏览器不支持 Side Panel API' });
        return;
      }

      case 'OFFSCREEN_STATUS': {
        runtimeState.status = msg.status || runtimeState.status;
        runtimeState.statusMessage = msg.message || runtimeState.statusMessage;
        if (msg.device) runtimeState.device = msg.device;
        if (msg.computeType) runtimeState.computeType = msg.computeType;
        if (msg.modelSize) runtimeState.modelSize = msg.modelSize;
        updateBadge(runtimeState.status, runtimeState.paused);
        broadcastToUI({ type: 'STATE_UPDATE', state: getPublicState() });
        sendResponse({ ok: true });
        return;
      }

      case 'OFFSCREEN_LEVEL': {
        runtimeState.audioLevel = msg.level || 0;
        broadcastToUI({ type: 'AUDIO_LEVEL', level: runtimeState.audioLevel });
        sendResponse({ ok: true });
        return;
      }

      case 'OFFSCREEN_HEARTBEAT': {
        sendResponse({ ok: true });
        return;
      }

      case 'OFFSCREEN_SUBTITLE': {
        const sub = {
          ...msg.subtitle,
          videoTime: runtimeState.videoTime,
        };
        runtimeState.currentSubtitle = sub;
        if (sub.isFinal) {
          runtimeState.transcript.push(sub);
          if (runtimeState.transcript.length > MAX_TRANSCRIPT_ITEMS) {
            runtimeState.transcript.shift();
          }
        }
        broadcastToUI({ type: 'SUBTITLE_EVENT', subtitle: sub });
        sendResponse({ ok: true });
        return;
      }

      default:
        sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
    }
  })();

  return true;
});
