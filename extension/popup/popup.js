(() => {
  'use strict';

  const LLM_PRESETS = {
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
    qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo' },
  };

  const els = {
    serverPill: document.getElementById('server-pill'),
    statusDot: document.getElementById('status-dot'),
    statusText: document.getElementById('status-text'),
    btnToggle: document.getElementById('btn-toggle'),
    btnSidePanel: document.getElementById('btn-sidepanel'),
    errorBox: document.getElementById('error-box'),
    workMode: document.getElementById('work-mode'),
    autoPrecache: document.getElementById('auto-precache'),
    sourceLang: document.getElementById('source-lang'),
    modelSize: document.getElementById('model-size'),
    layoutMode: document.getElementById('layout-mode'),
    overlayStyle: document.getElementById('overlay-style'),
    showOriginal: document.getElementById('show-original'),
    fontSize: document.getElementById('font-size'),
    fontSizeVal: document.getElementById('font-size-val'),
    syncOffset: document.getElementById('sync-offset'),
    syncOffsetVal: document.getElementById('sync-offset-val'),
    translatorEngine: document.getElementById('translator-engine'),
    llmFields: document.getElementById('llm-fields'),
    apiBaseUrl: document.getElementById('api-base-url'),
    apiKey: document.getElementById('api-key'),
    apiModel: document.getElementById('api-model'),
    proxyUrl: document.getElementById('proxy-url'),
    serverUrl: document.getElementById('server-url'),
    btnSaveAdvanced: document.getElementById('btn-save-advanced'),
    btnCheckServer: document.getElementById('btn-check-server'),
    saveToast: document.getElementById('save-toast'),
  };

  let currentState = { mode: 'idle', status: 'idle', paused: false };
  let currentSettings = null;

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '00:00';
    const t = Math.floor(sec);
    const m = Math.floor(t / 60);
    const s = t % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function showError(msg) {
    els.errorBox.hidden = !msg;
    els.errorBox.textContent = msg || '';
  }

  function wsToHealthUrl(wsUrl) {
    try {
      const u = new URL(wsUrl || 'ws://127.0.0.1:8765/ws');
      u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
      u.pathname = '/health';
      u.search = '';
      return u.toString();
    } catch (_) {
      return 'http://127.0.0.1:8765/health';
    }
  }

  async function checkServerHealth(wsUrl) {
    els.serverPill.className = 'pill pill-checking';
    els.serverPill.textContent = '检测后端...';
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2500);
      const resp = await fetch(wsToHealthUrl(wsUrl), { signal: ctrl.signal });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const dev = data.device === 'cuda' ? 'GPU' : (data.device || 'CPU').toUpperCase();
      els.serverPill.className = 'pill pill-ok';
      els.serverPill.textContent = `后端在线 · ${dev} v${data.version || ''}`;
    } catch (_) {
      els.serverPill.className = 'pill pill-err';
      els.serverPill.textContent = '后端未启动';
    }
  }

  function renderState(state) {
    currentState = state || currentState;
    const isRunning = currentState.mode && currentState.mode !== 'idle' && currentState.status !== 'error';
    const dotState = currentState.paused ? 'paused' : currentState.status || 'idle';
    els.statusDot.dataset.state = dotState;

    if (currentState.mode === 'precache') {
      if (currentState.status === 'completed') {
        els.statusText.textContent = `全片已缓存（${currentState.transcriptCount || 0} 句 · 0延迟同步）`;
      } else if (currentState.status === 'caching') {
        const dur = currentState.duration > 0 ? ` / ${fmtTime(currentState.duration)}` : '';
        els.statusText.textContent = `超前缓存至 ${fmtTime(currentState.cachedUntil)}${dur}`;
      } else {
        els.statusText.textContent = currentState.statusMessage || '正在解析音轨...';
      }
    } else {
      els.statusText.textContent = currentState.paused
        ? '实时听译已暂停'
        : currentState.statusMessage || '未启动';
    }

    const workMode = (currentSettings && currentSettings.workMode) || els.workMode.value || 'precache';
    if (isRunning) {
      els.btnToggle.textContent = currentState.mode === 'precache' ? '停止预缓存' : '停止实时听译';
      els.btnToggle.classList.add('is-stop');
    } else {
      els.btnToggle.textContent =
        workMode === 'precache' ? '立即提前缓存字幕' : '开始实时听译 (Alt+T)';
      els.btnToggle.classList.remove('is-stop');
    }
  }

  function renderSettings(s) {
    if (!s) return;
    currentSettings = s;
    els.workMode.value = s.workMode || 'precache';
    els.autoPrecache.checked = s.autoPrecache !== false;
    els.sourceLang.value = s.sourceLang || 'auto';
    els.modelSize.value = s.modelSize || 'small';
    els.layoutMode.value = s.layoutMode || 'overlay';
    els.overlayStyle.value = s.overlayStyle || 'pill';
    els.showOriginal.checked = s.showOriginal !== false;
    els.fontSize.value = String(s.fontSize || 24);
    els.fontSizeVal.textContent = `${s.fontSize || 24}px`;
    const off = Number(s.syncOffsetSec) || 0;
    els.syncOffset.value = String(off);
    els.syncOffsetVal.textContent = `${off > 0 ? '+' : ''}${off.toFixed(1)}s`;

    const tr = s.translator || {};
    els.translatorEngine.value = tr.engine || 'google_free';
    els.llmFields.hidden = els.translatorEngine.value !== 'openai_compatible';
    els.apiBaseUrl.value = tr.apiBaseUrl || 'https://api.openai.com/v1';
    els.apiKey.value = tr.apiKey || '';
    els.apiModel.value = tr.model || 'gpt-4o-mini';
    els.proxyUrl.value = tr.proxy || '';
    els.serverUrl.value = s.serverUrl || 'ws://127.0.0.1:8765/ws';
    renderState(currentState);
  }

  async function savePartial(partial, showToast = false) {
    const resp = await chrome.runtime.sendMessage({
      type: 'UPDATE_SETTINGS',
      settings: partial,
    });
    if (resp && resp.settings) {
      currentSettings = resp.settings;
    }
    if (showToast) {
      els.saveToast.textContent = '已保存并生效';
      setTimeout(() => {
        els.saveToast.textContent = '';
      }, 1800);
    }
  }

  async function onToggle() {
    showError('');
    const isRunning = currentState.mode && currentState.mode !== 'idle' && currentState.status !== 'error';
    if (isRunning) {
      const res = await chrome.runtime.sendMessage({ type: 'STOP_ALL' });
      if (res && res.state) renderState(res.state);
      return;
    }

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !tab.url.startsWith('https://www.youtube.com/')) {
      showError('请先切换到正在播放视频的 YouTube 标签页。');
      return;
    }

    const mode = els.workMode.value || 'precache';
    if (mode === 'precache') {
      const u = new URL(tab.url);
      const vid = u.searchParams.get('v') || '';
      if (!vid) {
        showError('当前页面不是标准 YouTube 视频页（直播请切换为「实时听译」模式）。');
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'START_PRECACHE',
        tabId: tab.id,
        videoId: vid,
        url: tab.url,
        startTime: 0,
      });
      if (res && !res.ok && /Unknown message type/i.test(res.error || '')) {
        showError('检测到浏览器仍缓存旧版后台，正在自动重载扩展至 v2.0，请稍候重新打开弹窗并刷新 YouTube 页面...');
        setTimeout(() => chrome.runtime.reload(), 250);
        return;
      }
      if (!res || !res.ok) {
        showError((res && res.error) || '预缓存启动失败');
      } else if (res.state) {
        renderState(res.state);
      }
    } else {
      const res = await chrome.runtime.sendMessage({ type: 'START_CAPTURE', tabId: tab.id });
      if (!res || !res.ok) {
        showError((res && res.error) || '实时听译启动失败');
      } else if (res.state) {
        renderState(res.state);
      }
    }
  }

  async function onOpenSidePanel() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id != null && chrome.sidePanel && chrome.sidePanel.open) {
      try {
        await chrome.sidePanel.open({ tabId: tab.id });
        window.close();
      } catch (err) {
        showError(`打开侧边栏失败: ${err.message || err}`);
      }
    }
  }

  function bindEvents() {
    els.btnToggle.addEventListener('click', onToggle);
    els.btnSidePanel.addEventListener('click', onOpenSidePanel);

    els.workMode.addEventListener('change', async () => {
      await savePartial({ workMode: els.workMode.value });
      renderState(currentState);
    });
    els.autoPrecache.addEventListener('change', () =>
      savePartial({ autoPrecache: els.autoPrecache.checked })
    );
    els.sourceLang.addEventListener('change', () => savePartial({ sourceLang: els.sourceLang.value }));
    els.modelSize.addEventListener('change', () => savePartial({ modelSize: els.modelSize.value }));
    els.layoutMode.addEventListener('change', () => savePartial({ layoutMode: els.layoutMode.value }));
    els.overlayStyle.addEventListener('change', () => savePartial({ overlayStyle: els.overlayStyle.value }));
    els.showOriginal.addEventListener('change', () =>
      savePartial({ showOriginal: els.showOriginal.checked })
    );
    els.fontSize.addEventListener('input', () => {
      const size = Number(els.fontSize.value);
      els.fontSizeVal.textContent = `${size}px`;
      savePartial({ fontSize: size });
    });
    els.syncOffset.addEventListener('input', () => {
      const off = Number(els.syncOffset.value);
      els.syncOffsetVal.textContent = `${off > 0 ? '+' : ''}${off.toFixed(1)}s`;
      savePartial({ syncOffsetSec: off });
    });

    els.translatorEngine.addEventListener('change', () => {
      els.llmFields.hidden = els.translatorEngine.value !== 'openai_compatible';
      savePartial({ translator: { engine: els.translatorEngine.value } });
    });

    document.querySelectorAll('.chip[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = LLM_PRESETS[btn.dataset.preset];
        if (!preset) return;
        els.apiBaseUrl.value = preset.baseUrl;
        els.apiModel.value = preset.model;
      });
    });

    els.btnSaveAdvanced.addEventListener('click', async () => {
      const serverUrl = els.serverUrl.value.trim() || 'ws://127.0.0.1:8765/ws';
      await savePartial(
        {
          serverUrl,
          translator: {
            engine: els.translatorEngine.value,
            apiBaseUrl: els.apiBaseUrl.value.trim(),
            apiKey: els.apiKey.value.trim(),
            model: els.apiModel.value.trim(),
            proxy: els.proxyUrl.value.trim(),
          },
        },
        true
      );
      checkServerHealth(serverUrl);
    });

    els.btnCheckServer.addEventListener('click', () => checkServerHealth(els.serverUrl.value.trim()));

    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg) return;
      if ((msg.type === 'STATE_UPDATE' || msg.type === 'PRECACHE_CUES' || msg.type === 'PRECACHE_FALLBACK') && msg.state) {
        renderState(msg.state);
      } else if (msg.type === 'SETTINGS_UPDATED' && msg.settings) {
        renderSettings(msg.settings);
      }
    });
  }

  async function init() {
    bindEvents();
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (resp && resp.ok) {
      if (!resp.settings || (resp.settings._schemaVersion || 0) < 2) {
        showError('检测到旧版后台进程，正在自动重载扩展至 v2.0...');
        setTimeout(() => chrome.runtime.reload(), 200);
        return;
      }
      renderSettings(resp.settings);
      renderState(resp.state);
      checkServerHealth(resp.settings && resp.settings.serverUrl);
    } else {
      checkServerHealth('ws://127.0.0.1:8765/ws');
    }
  }

  init();
})();
