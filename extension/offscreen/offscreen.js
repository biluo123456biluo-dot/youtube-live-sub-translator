let mediaStream = null;
let audioCtx = null;
let sourceNode = null;
let workletNode = null;
let silentGainNode = null;
let ws = null;
let currentSettings = null;
let isRunning = false;
let isPaused = false;
let reconnectTimer = null;
let reconnectDelayMs = 1000;
let pingTimer = null;
let lastLevelEmit = 0;

function notifyStatus(status, message, extra = {}) {
  chrome.runtime
    .sendMessage({
      type: 'OFFSCREEN_STATUS',
      status,
      message,
      ...extra,
    })
    .catch(() => {});
}

function buildConfigMessage(settings) {
  return {
    type: 'config',
    sourceLang: settings.sourceLang || 'auto',
    modelSize: settings.modelSize || 'small',
    partialIntervalMs: settings.partialIntervalMs || 850,
    pauseMs: settings.pauseMs || 480,
    translator: {
      engine: (settings.translator && settings.translator.engine) || 'google_free',
      targetLang: (settings.translator && settings.translator.targetLang) || 'zh-CN',
      apiBaseUrl: (settings.translator && settings.translator.apiBaseUrl) || 'https://api.openai.com/v1',
      apiKey: (settings.translator && settings.translator.apiKey) || '',
      model: (settings.translator && settings.translator.model) || 'gpt-4o-mini',
      proxy: (settings.translator && settings.translator.proxy) || '',
      fastPartialWithGoogle:
        settings.translator && typeof settings.translator.fastPartialWithGoogle === 'boolean'
          ? settings.translator.fastPartialWithGoogle
          : true,
    },
  };
}

function connectWebSocket() {
  if (!isRunning || !currentSettings) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const url = currentSettings.serverUrl || 'ws://127.0.0.1:8765/ws';
  notifyStatus('connecting', `正在连接本地服务 ${url} ...`);

  try {
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
  } catch (err) {
    notifyStatus('error', `WebSocket 地址无效: ${err.message || err}`);
    return;
  }

  ws.onopen = () => {
    reconnectDelayMs = 1000;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(buildConfigMessage(currentSettings)));
    }
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
      if (isRunning) {
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_HEARTBEAT' }).catch(() => {});
      }
    }, 15000);
  };

  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    if (msg.type === 'ready') {
      const devLabel = msg.device === 'cuda' ? 'GPU(CUDA)' : (msg.device || 'CPU').toUpperCase();
      notifyStatus('listening', `实时听译中 · ${devLabel} · ${msg.modelSize}`, {
        device: msg.device,
        computeType: msg.computeType,
        modelSize: msg.modelSize,
      });
    } else if (msg.type === 'status') {
      notifyStatus(msg.state || 'connecting', msg.message || '');
    } else if (msg.type === 'subtitle') {
      chrome.runtime
        .sendMessage({
          type: 'OFFSCREEN_SUBTITLE',
          subtitle: msg,
        })
        .catch(() => {});
    }
  };

  ws.onerror = () => {
    // onclose will trigger reconnection with clear message
  };

  ws.onclose = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    ws = null;
    if (!isRunning) return;
    notifyStatus(
      'error',
      `未连接到本地服务 (${url})，请先运行 start_server.bat，${Math.round(reconnectDelayMs / 1000)}s 后重试...`
    );
    reconnectTimer = setTimeout(() => {
      reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 4500);
      connectWebSocket();
    }, reconnectDelayMs);
  };
}

async function startCapture(streamId, settings) {
  await stopCapture();

  currentSettings = settings;
  isRunning = true;
  isPaused = false;

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });
  } catch (err) {
    isRunning = false;
    notifyStatus('error', `无法捕获标签页音频: ${err.message || err}`);
    throw err;
  }

  audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }

  sourceNode = audioCtx.createMediaStreamSource(mediaStream);
  // CRITICAL: pass original tab audio straight to speakers so YouTube is NOT muted!
  sourceNode.connect(audioCtx.destination);

  await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-processor.js'));
  workletNode = new AudioWorkletNode(audioCtx, 'pcm-downsampler');
  silentGainNode = audioCtx.createGain();
  silentGainNode.gain.value = 0;

  sourceNode.connect(workletNode);
  workletNode.connect(silentGainNode);
  silentGainNode.connect(audioCtx.destination);

  workletNode.port.onmessage = (event) => {
    if (!isRunning || isPaused) return;
    const { pcm, rms } = event.data || {};
    if (ws && ws.readyState === WebSocket.OPEN && pcm) {
      ws.send(pcm);
    }
    const now = performance.now();
    if (now - lastLevelEmit > 140) {
      lastLevelEmit = now;
      const level = Math.min(1, Math.round((rms || 0) * 600) / 100);
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_LEVEL', level }).catch(() => {});
    }
  };

  connectWebSocket();
}

async function stopCapture() {
  isRunning = false;
  isPaused = false;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }

  if (ws) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'flush' }));
      }
      ws.onclose = null;
      ws.close();
    } catch (_) {}
    ws = null;
  }

  if (workletNode) {
    try {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    } catch (_) {}
    workletNode = null;
  }
  if (silentGainNode) {
    try {
      silentGainNode.disconnect();
    } catch (_) {}
    silentGainNode = null;
  }
  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch (_) {}
    sourceNode = null;
  }
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      try {
        track.stop();
      } catch (_) {}
    }
    mediaStream = null;
  }
  if (audioCtx) {
    try {
      await audioCtx.close();
    } catch (_) {}
    audioCtx = null;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  (async () => {
    try {
      if (msg.type === 'OFFSCREEN_START') {
        await startCapture(msg.streamId, msg.settings);
        sendResponse({ ok: true });
      } else if (msg.type === 'OFFSCREEN_STOP') {
        await stopCapture();
        sendResponse({ ok: true });
      } else if (msg.type === 'OFFSCREEN_SET_PAUSED') {
        isPaused = Boolean(msg.paused);
        if (isPaused && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'flush' }));
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'OFFSCREEN_UPDATE_CONFIG') {
        const prevUrl = currentSettings ? currentSettings.serverUrl : '';
        currentSettings = msg.settings;
        if (prevUrl !== currentSettings.serverUrl) {
          if (ws) {
            ws.onclose = null;
            ws.close();
            ws = null;
          }
          connectWebSocket();
        } else if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(buildConfigMessage(currentSettings)));
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'OFFSCREEN_RESET') {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'reset' }));
        }
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: `Unknown offscreen msg: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err.message || err) });
    }
  })();

  return true;
});
