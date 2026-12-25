(() => {
  'use strict';

  const OVERLAY_ID = 'ylst-overlay';
  const PILL_ID = 'ylst-mini-pill';
  const DOCK_ID = 'ylst-root';
  const FS_SHRINK_CLASS = 'ylst-fs-shrink';

  let settings = {
    workMode: 'precache', // precache | live
    autoPrecache: true,
    sourceLang: 'auto',
    layoutMode: 'overlay', // overlay | below | sidebar | hidden
    overlayStyle: 'pill', // pill | outline
    fullscreenShrink: false,
    showOriginal: true,
    fontSize: 24,
    maxLines: 2,
    syncOffsetSec: 0,
  };

  let state = {
    mode: 'idle',
    status: 'idle',
    statusMessage: '就绪',
    paused: false,
    cachedFrom: 0,
    cachedUntil: 0,
    duration: 0,
    completed: false,
  };

  // Timeline-synced cues for precache mode
  let timelineCues = [];
  // Live streaming fallback lines
  let liveLines = [];
  let livePartial = null;
  let lastFinalSegmentId = 0;

  let lastVideoId = '';
  let lastRenderedKey = '';
  let lastWarning = '';
  let seekDebounceTimer = null;
  let autoStartTimer = null;
  let receivedMseCount = 0;
  let mseStartTimestamp = 0;

  let overlayEl = null;
  let pillEl = null;
  let pillRefs = {};
  let dockEl = null;
  let dockRefs = {};
  let pipWindow = null;
  let pipRefs = null;

  let playerClassObserver = null;
  let flexyObserver = null;
  let observedVideo = null;
  let fsElementMarked = null;

  function isWatchPage() {
    const p = location.pathname;
    return p === '/watch' || p.startsWith('/live/');
  }

  function getVideoId() {
    if (location.pathname === '/watch') {
      return new URLSearchParams(location.search).get('v') || '';
    }
    if (location.pathname.startsWith('/live/')) {
      return location.pathname.split('/')[2] || '';
    }
    return '';
  }

  function getPlayer() {
    return document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
  }

  function getVideo() {
    return document.querySelector('video.html5-main-video') || document.querySelector('#movie_player video');
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const t = Math.floor(sec);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function makeBtn(label, cls, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      fn();
    });
    return b;
  }

  // =========================================================================
  // 1. Video-Lower Transparent Cinema Overlay + Mini Top-Right Status Pill
  // =========================================================================

  function ensureOverlayElements() {
    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.id = OVERLAY_ID;
      overlayEl.setAttribute('data-ylst', 'true');
    }

    if (!pillEl) {
      pillEl = document.createElement('div');
      pillEl.id = PILL_ID;
      pillEl.setAttribute('data-ylst', 'true');

      const dot = document.createElement('span');
      dot.className = 'ylst-dot';
      dot.dataset.state = 'idle';

      const text = document.createElement('span');
      text.textContent = '字幕未启动';

      const tools = document.createElement('div');
      tools.className = 'ylst-mini-tools';

      const btnStart = makeBtn('预缓存', 'ylst-mini-btn', onQuickStartOrRestart);
      const btnOrig = makeBtn('双语', 'ylst-mini-btn', onToggleOriginal);
      const btnStyle = makeBtn('透明底', 'ylst-mini-btn', onToggleOverlayStyle);
      const btnFontM = makeBtn('A-', 'ylst-mini-btn', () => adjustFont(-2));
      const btnFontP = makeBtn('A+', 'ylst-mini-btn', () => adjustFont(2));
      const btnOffsetM = makeBtn('-0.2s', 'ylst-mini-btn', () => adjustSyncOffset(-0.2));
      const btnOffsetP = makeBtn('+0.2s', 'ylst-mini-btn', () => adjustSyncOffset(0.2));
      const btnPip = makeBtn('独立窗', 'ylst-mini-btn', openPipWindow);
      const btnStop = makeBtn('停止', 'ylst-mini-btn ylst-mini-stop', onStopAll);

      tools.append(btnStart, btnOrig, btnStyle, btnFontM, btnFontP, btnOffsetM, btnOffsetP, btnPip, btnStop);
      pillEl.append(dot, text, tools);

      pillRefs = { dot, text, btnStart, btnOrig, btnStyle, btnStop };
    }
  }

  function syncPlayerControlsDodge() {
    const player = getPlayer();
    if (!player || !overlayEl) return;
    const isHidden = player.classList.contains('ytp-autohide');
    overlayEl.classList.toggle('ylst-controls-visible', !isHidden);
  }

  function observePlayerClasses() {
    if (playerClassObserver) {
      playerClassObserver.disconnect();
      playerClassObserver = null;
    }
    const player = getPlayer();
    if (!player) return;
    playerClassObserver = new MutationObserver(syncPlayerControlsDodge);
    playerClassObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
    syncPlayerControlsDodge();
  }

  // =========================================================================
  // 2. Optional External Dock (below / sidebar) when selected in Popup
  // =========================================================================

  function ensureDockElement() {
    if (dockEl) return;
    dockEl = document.createElement('div');
    dockEl.id = DOCK_ID;
    dockEl.setAttribute('data-ylst', 'true');

    const toolbar = document.createElement('div');
    toolbar.className = 'ylst-toolbar';

    const statusGroup = document.createElement('div');
    statusGroup.className = 'ylst-status-group';
    const dot = document.createElement('span');
    dot.className = 'ylst-dot';
    dot.dataset.state = 'idle';
    const statusText = document.createElement('span');
    statusText.className = 'ylst-status-text';
    statusText.textContent = '字幕未启动';
    statusGroup.append(dot, statusText);

    const actions = document.createElement('div');
    actions.className = 'ylst-actions';
    const btnStart = makeBtn('启动预缓存', 'ylst-btn ylst-btn-primary', onQuickStartOrRestart);
    const btnToOverlay = makeBtn('切视频内字幕', 'ylst-btn', () => updateSettings({ layoutMode: 'overlay' }));
    const btnOrig = makeBtn('双语', 'ylst-btn ylst-btn-active', onToggleOriginal);
    const btnPip = makeBtn('独立窗', 'ylst-btn', openPipWindow);
    const btnStop = makeBtn('停止', 'ylst-btn ylst-btn-danger', onStopAll);
    actions.append(btnStart, btnToOverlay, btnOrig, btnPip, btnStop);

    toolbar.append(statusGroup, actions);

    const stage = document.createElement('div');
    stage.className = 'ylst-stage';
    const warningEl = document.createElement('div');
    warningEl.className = 'ylst-warning';
    warningEl.style.display = 'none';
    const historyEl = document.createElement('div');
    historyEl.className = 'ylst-sidebar-history';

    dockEl.append(toolbar, stage, warningEl, historyEl);
    dockRefs = { dot, statusText, btnStart, btnOrig, stage, warningEl, historyEl };
  }

  function clearFullscreenShrink() {
    if (fsElementMarked) {
      fsElementMarked.classList.remove(FS_SHRINK_CLASS);
      fsElementMarked.style.removeProperty('--ylst-fs-height');
      fsElementMarked = null;
    }
  }

  function mountUI() {
    if (!isWatchPage()) {
      clearFullscreenShrink();
      if (overlayEl && overlayEl.parentElement) overlayEl.remove();
      if (pillEl && pillEl.parentElement) pillEl.remove();
      if (dockEl && dockEl.parentElement) dockEl.remove();
      return;
    }

    ensureOverlayElements();
    const player = getPlayer();

    // Default: Video-lower transparent cinema overlay inside #movie_player
    if (settings.layoutMode === 'overlay') {
      clearFullscreenShrink();
      if (dockEl) dockEl.classList.add('ylst-hidden');

      if (player) {
        if (overlayEl.parentElement !== player) player.appendChild(overlayEl);
        if (pillEl.parentElement !== player) player.appendChild(pillEl);
        overlayEl.classList.remove('ylst-hidden');
        pillEl.classList.remove('ylst-hidden');
        overlayEl.style.setProperty('--ylst-font-size', `${settings.fontSize || 24}px`);
        overlayEl.classList.toggle('ylst-style-outline', settings.overlayStyle === 'outline');
        observePlayerClasses();
      }
      return;
    }

    // Hidden mode (for Side Panel / PiP only)
    if (settings.layoutMode === 'hidden') {
      clearFullscreenShrink();
      if (overlayEl) overlayEl.classList.add('ylst-hidden');
      if (pillEl) pillEl.classList.add('ylst-hidden');
      if (dockEl) dockEl.classList.add('ylst-hidden');
      return;
    }

    // External dock modes (below / sidebar)
    if (overlayEl) overlayEl.classList.add('ylst-hidden');
    if (pillEl) pillEl.classList.add('ylst-hidden');
    ensureDockElement();
    dockEl.classList.remove('ylst-hidden');
    dockEl.style.setProperty('--ylst-font-size', `${settings.fontSize || 20}px`);

    const fsEl = document.fullscreenElement;
    if (fsEl) {
      dockEl.classList.remove('ylst-theater', 'ylst-sidebar');
      dockEl.classList.add('ylst-fullscreen');
      if (dockEl.parentElement !== fsEl) fsEl.appendChild(dockEl);
      if (settings.fullscreenShrink) {
        fsEl.classList.add(FS_SHRINK_CLASS);
        fsElementMarked = fsEl;
        requestAnimationFrame(() => {
          if (dockEl && fsElementMarked) {
            const h = Math.max(72, Math.min(200, Math.ceil(dockEl.getBoundingClientRect().height)));
            fsElementMarked.style.setProperty('--ylst-fs-height', `${h}px`);
          }
        });
      } else {
        clearFullscreenShrink();
      }
      return;
    }

    clearFullscreenShrink();
    dockEl.classList.remove('ylst-fullscreen');

    if (settings.layoutMode === 'sidebar') {
      const sec = document.querySelector('#secondary-inner') || document.querySelector('#secondary');
      if (sec) {
        dockEl.classList.remove('ylst-theater');
        dockEl.classList.add('ylst-sidebar');
        if (dockEl.parentElement !== sec || sec.firstElementChild !== dockEl) {
          sec.insertBefore(dockEl, sec.firstElementChild);
        }
        return;
      }
    }

    dockEl.classList.remove('ylst-sidebar');
    const flexy = document.querySelector('ytd-watch-flexy, ytd-watch-grid');
    if (flexy && flexy.hasAttribute('theater')) {
      const cols = flexy.querySelector('#columns');
      if (cols && cols.parentElement) {
        dockEl.classList.add('ylst-theater');
        if (dockEl.nextElementSibling !== cols) cols.parentElement.insertBefore(dockEl, cols);
        return;
      }
    }

    dockEl.classList.remove('ylst-theater');
    const below = document.querySelector('#primary-inner #below') || document.querySelector('#below');
    if (below && below.parentElement && dockEl.nextElementSibling !== below) {
      below.parentElement.insertBefore(dockEl, below);
    }
  }

  // =========================================================================
  // 3. Zero-Latency Timeline Matching Engine
  // =========================================================================

  function mergeTimelineCues(incoming, replace = false) {
    if (replace) {
      timelineCues = [];
    }
    for (const c of incoming) {
      const idx = timelineCues.findIndex((ex) => Math.abs(ex.start - c.start) <= 0.35);
      if (idx >= 0) {
        timelineCues[idx] = c;
      } else {
        timelineCues.push(c);
      }
    }
    timelineCues.sort((a, b) => a.start - b.start);
  }

  function getActiveTimelineCues(currentTime) {
    if (timelineCues.length === 0) return [];
    const t = currentTime + (Number(settings.syncOffsetSec) || 0);
    const active = [];

    for (let i = 0; i < timelineCues.length; i++) {
      const c = timelineCues[i];
      if (c.start > t + 0.08) break;
      const next = timelineCues[i + 1];
      // Hold subtitle gently for up to 0.35s past cue.end if next sentence hasn't started yet
      const softEnd = next ? Math.min(c.end + 0.35, next.start - 0.04) : c.end + 0.45;
      if (t >= c.start - 0.08 && t <= Math.max(c.end, softEnd)) {
        active.push({ item: c, isPartial: false });
      }
    }
    const maxLines = Math.max(1, Math.min(2, Number(settings.maxLines) || 2));
    return active.slice(-maxLines);
  }

  function getCurrentDisplayItems() {
    // Prefer zero-latency precache timeline cues whenever available for this video
    if (timelineCues.length > 0 && state.mode !== 'live') {
      const video = getVideo();
      const t = video ? video.currentTime : 0;
      return getActiveTimelineCues(t);
    }

    // Live audio listening fallback
    const items = [];
    if (livePartial) {
      items.push({ item: livePartial, isPartial: true });
    } else if (liveLines.length > 0) {
      items.push({ item: liveLines[liveLines.length - 1], isPartial: false });
    }
    return items;
  }

  function buildStatusLabel() {
    const offsetStr =
      settings.syncOffsetSec && Math.abs(settings.syncOffsetSec) >= 0.05
        ? ` (${settings.syncOffsetSec > 0 ? '+' : ''}${settings.syncOffsetSec.toFixed(1)}s)`
        : '';

    if (state.mode === 'precache') {
      if (state.status === 'completed') {
        return `已同步 · 全片 ${timelineCues.length} 句${offsetStr}`;
      }
      if (state.status === 'caching') {
        const until = formatTime(state.cachedUntil);
        const dur = state.duration > 0 ? `/${formatTime(state.duration)}` : '';
        return `超前缓存 ${until}${dur}${offsetStr}`;
      }
      if (state.status === 'resolving') {
        return '正在解析音轨...';
      }
    }
    if (state.mode === 'live') {
      return state.paused ? '实时听译已暂停' : state.statusMessage || '实时听译中';
    }
    if (state.status === 'error') {
      return state.statusMessage || '连接后端失败';
    }
    return '未启动（悬停或按 Alt+T）';
  }

  function renderStatusUI() {
    const label = buildStatusLabel();
    const dotState = state.paused ? 'paused' : state.status || 'idle';

    if (pillRefs.dot) {
      pillRefs.dot.dataset.state = dotState;
      pillRefs.text.textContent = label;
      pillEl.classList.toggle(
        'ylst-pill-prominent',
        state.status === 'resolving' || state.status === 'error'
      );
      pillRefs.btnStart.textContent = state.mode === 'precache' ? '重缓存' : '预缓存';
      pillRefs.btnOrig.textContent = settings.showOriginal ? '双语' : '仅中文';
      pillRefs.btnStyle.textContent = settings.overlayStyle === 'outline' ? '半透底' : '全透明';
    }

    if (dockRefs.dot) {
      dockRefs.dot.dataset.state = dotState;
      dockRefs.statusText.textContent = label;
      dockRefs.btnOrig.textContent = settings.showOriginal ? '双语' : '仅中文';
    }

    if (pipRefs) {
      pipRefs.dot.dataset.state = dotState;
      pipRefs.status.textContent = label;
    }
  }

  function renderSubtitles(force = false) {
    const display = getCurrentDisplayItems();
    const key =
      `${settings.layoutMode}|${settings.showOriginal}|${settings.overlayStyle}|${settings.fontSize}|${lastWarning}|` +
      display.map((d) => `${d.item.start ?? ''}:${d.item.translatedText}:${d.item.sourceText}:${d.isPartial}`).join('||');

    if (!force && key === lastRenderedKey) return;
    lastRenderedKey = key;

    // 1) Render into video-lower transparent overlay (#ylst-overlay)
    if (overlayEl && settings.layoutMode === 'overlay') {
      overlayEl.textContent = '';
      if (!pipWindow || pipWindow.closed) {
        for (const d of display) {
          const cueBox = document.createElement('div');
          cueBox.className = `ylst-ov-cue${d.isPartial ? ' ylst-ov-partial' : ''}`;

          const zh = document.createElement('div');
          zh.className = 'ylst-ov-zh';
          const mainText = d.item.translatedText || d.item.sourceText || '';
          zh.textContent = d.isPartial && d.item.translatedText ? `${mainText} ...` : mainText;
          cueBox.appendChild(zh);

          if (settings.showOriginal && d.item.sourceText && d.item.translatedText) {
            const src = document.createElement('div');
            src.className = 'ylst-ov-src';
            src.textContent = d.item.sourceText;
            cueBox.appendChild(src);
          }
          overlayEl.appendChild(cueBox);
        }
      }
    }

    // 2) Render into optional external dock (#ylst-root)
    if (dockRefs.stage && (settings.layoutMode === 'below' || settings.layoutMode === 'sidebar')) {
      dockRefs.stage.textContent = '';
      if (display.length === 0) {
        const ph = document.createElement('div');
        ph.className = 'ylst-placeholder';
        ph.textContent =
          state.status === 'caching' || state.status === 'completed'
            ? '字幕已按时间轴就绪，播放到人声段落时将零延迟同步显示...'
            : '按 Alt+T 或点击「启动预缓存」开始同步中文字幕';
        dockRefs.stage.appendChild(ph);
      } else {
        for (const d of display) {
          const line = document.createElement('div');
          line.className = `ylst-line${d.isPartial ? ' ylst-line-partial' : ''}`;
          const zh = document.createElement('div');
          zh.className = 'ylst-zh';
          zh.textContent = d.item.translatedText || d.item.sourceText || '';
          line.appendChild(zh);
          if (settings.showOriginal && d.item.sourceText && d.item.translatedText) {
            const src = document.createElement('div');
            src.className = 'ylst-src';
            src.textContent = d.item.sourceText;
            line.appendChild(src);
          }
          dockRefs.stage.appendChild(line);
        }
      }

      if (dockRefs.warningEl) {
        dockRefs.warningEl.style.display = lastWarning ? '' : 'none';
        dockRefs.warningEl.textContent = lastWarning || '';
      }

      if (dockRefs.historyEl && settings.layoutMode === 'sidebar') {
        dockRefs.historyEl.textContent = '';
        const list = timelineCues.length > 0 ? timelineCues.slice(-60) : liveLines.slice(-40).reverse();
        for (const it of list) {
          const card = document.createElement('div');
          card.className = 'ylst-hist-item';
          const meta = document.createElement('div');
          meta.className = 'ylst-hist-meta';
          meta.textContent = formatTime(typeof it.start === 'number' ? it.start : it.videoTime);
          const zh = document.createElement('div');
          zh.className = 'ylst-hist-zh';
          zh.textContent = it.translatedText || it.sourceText || '';
          card.append(meta, zh);
          if (settings.showOriginal && it.sourceText && it.translatedText) {
            const src = document.createElement('div');
            src.className = 'ylst-hist-src';
            src.textContent = it.sourceText;
            card.appendChild(src);
          }
          dockRefs.historyEl.appendChild(card);
        }
      }
    }

    // 3) Render into independent floating PiP window if open
    if (pipWindow && !pipWindow.closed && pipRefs) {
      pipRefs.root.style.setProperty('--ylst-font-size', `${settings.fontSize || 24}px`);
      pipRefs.stage.textContent = '';
      if (display.length === 0) {
        const ph = pipWindow.document.createElement('div');
        ph.className = 'pip-placeholder';
        ph.textContent = '独立悬浮字幕窗已同步，等待对话段落...';
        pipRefs.stage.appendChild(ph);
      } else {
        for (const d of display) {
          const line = pipWindow.document.createElement('div');
          line.className = `pip-line${d.isPartial ? ' partial' : ''}`;
          const zh = pipWindow.document.createElement('div');
          zh.className = 'pip-zh';
          zh.textContent = d.item.translatedText || d.item.sourceText || '';
          line.appendChild(zh);
          if (settings.showOriginal && d.item.sourceText && d.item.translatedText) {
            const src = pipWindow.document.createElement('div');
            src.className = 'pip-src';
            src.textContent = d.item.sourceText;
            line.appendChild(src);
          }
          pipRefs.stage.appendChild(line);
        }
      }
    }
  }

  // =========================================================================
  // 4. Video Event Hooks (Seek Priority + Auto-Precache + 80ms Sync Loop)
  // =========================================================================

  function bindVideoListeners() {
    const video = getVideo();
    if (!video || video === observedVideo) return;
    observedVideo = video;

    video.addEventListener('timeupdate', () => renderSubtitles(false));
    video.addEventListener('play', () => renderSubtitles(true));
    video.addEventListener('seeked', () => {
      renderSubtitles(true);
      if (state.mode !== 'precache' || state.completed) return;
      const vid = getVideoId();
      if (!vid) return;
      const t = video.currentTime || 0;
      const covered = t >= (state.cachedFrom || 0) - 2 && t <= (state.cachedUntil || 0) - 1;
      if (!covered) {
        if (seekDebounceTimer) clearTimeout(seekDebounceTimer);
        seekDebounceTimer = setTimeout(() => {
          chrome.runtime
            .sendMessage({ type: 'PRECACHE_SEEK', videoId: vid, startTime: t })
            .catch(() => {});
        }, 350);
      }
    });
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    const step = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  // Receive passive MSE lookahead audio chunks from MAIN-world audio_tap.js
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || !event.data.__ylstMseAudio) return;
    const d = event.data;
    if (!d.buffer || d.buffer.byteLength === 0) return;
    const curVid = getVideoId();
    if (!curVid || d.videoId !== curVid) return;

    receivedMseCount += 1;
    if (state.mode !== 'precache' && settings.workMode === 'precache' && settings.autoPrecache) {
      scheduleAutoPrecache();
    }
    if (state.mode === 'precache') {
      const dataB64 = arrayBufferToBase64(d.buffer);
      chrome.runtime
        .sendMessage({
          type: 'MSE_AUDIO_CHUNK',
          videoId: d.videoId,
          trackId: d.trackId,
          mimeType: d.mimeType,
          timestampOffset: d.timestampOffset || 0,
          duration: d.duration || 0,
          dataB64,
        })
        .catch(() => {});
    }
  });

  async function triggerPrecache(forceRefresh = false) {
    if (!isWatchPage()) return;
    const vid = getVideoId();
    if (!vid) return;
    const video = getVideo();
    const startTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const duration = video && Number.isFinite(video.duration) ? video.duration : 0;
    lastWarning = '';
    mseStartTimestamp = Date.now();
    const resp = await chrome.runtime.sendMessage({
      type: 'START_PRECACHE',
      videoId: vid,
      url: location.href,
      startTime,
      duration,
      forceRefresh,
    });
    if (resp && !resp.ok && resp.error) {
      lastWarning = resp.error;
      renderStatusUI();
    }
  }

  function scheduleAutoPrecache() {
    if (autoStartTimer) clearTimeout(autoStartTimer);
    if (!isWatchPage() || settings.workMode !== 'precache' || !settings.autoPrecache) return;
    autoStartTimer = setTimeout(() => {
      if (!isWatchPage()) return;
      const vid = getVideoId();
      if (!vid) return;
      if (state.mode === 'precache' && state.activeVideoId === vid && state.status !== 'error') {
        return;
      }
      triggerPrecache(false);
    }, 900);
  }

  // =========================================================================
  // 5. Actions & PiP Window
  // =========================================================================

  async function onQuickStartOrRestart() {
    if (settings.workMode === 'live') {
      const resp = await chrome.runtime.sendMessage({ type: 'START_CAPTURE' });
      if (resp && !resp.ok && resp.error) {
        lastWarning = resp.error;
        renderStatusUI();
      }
      return;
    }
    const force = state.mode === 'precache';
    await triggerPrecache(force);
  }

  async function onStopAll() {
    await chrome.runtime.sendMessage({ type: 'STOP_ALL', clearSubtitle: false });
    livePartial = null;
    renderStatusUI();
    renderSubtitles(true);
  }

  async function onToggleOriginal() {
    await updateSettings({ showOriginal: !settings.showOriginal });
  }

  async function onToggleOverlayStyle() {
    const next = settings.overlayStyle === 'outline' ? 'pill' : 'outline';
    await updateSettings({ overlayStyle: next });
  }

  async function adjustFont(delta) {
    const next = Math.max(16, Math.min(38, (Number(settings.fontSize) || 24) + delta));
    await updateSettings({ fontSize: next });
  }

  async function adjustSyncOffset(delta) {
    const next = Math.round(((Number(settings.syncOffsetSec) || 0) + delta) * 10) / 10;
    await updateSettings({ syncOffsetSec: Math.max(-5, Math.min(5, next)) });
  }

  async function updateSettings(partial) {
    settings = { ...settings, ...partial };
    mountUI();
    renderStatusUI();
    renderSubtitles(true);
    await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: partial });
  }

  async function openPipWindow() {
    if (!('documentPictureInPicture' in window)) {
      lastWarning = '当前浏览器不支持独立悬浮窗';
      renderStatusUI();
      return;
    }
    if (pipWindow && !pipWindow.closed) {
      pipWindow.focus();
      return;
    }
    try {
      pipWindow = await window.documentPictureInPicture.requestWindow({ width: 780, height: 150 });
    } catch (_) {
      return;
    }
    const doc = pipWindow.document;
    doc.title = 'YouTube 零延迟字幕';
    const style = doc.createElement('style');
    style.textContent = `
      html,body{margin:0;padding:0;width:100%;height:100%;background:#0b0d12;color:#f8fafc;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;overflow:hidden}
      .pip-wrap{--ylst-font-size:${settings.fontSize || 24}px;box-sizing:border-box;display:flex;flex-direction:column;height:100%;padding:8px 14px}
      .pip-bar{display:flex;align-items:center;justify-content:space-between;font-size:11.5px;color:#94a3b8;margin-bottom:6px;padding-bottom:4px;border-bottom:1px solid rgba(255,255,255,.08)}
      .pip-left{display:flex;align-items:center;gap:6px}
      .pip-dot{width:8px;height:8px;border-radius:50%;background:#10b981}
      .pip-stage{flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:4px}
      .pip-zh{font-size:var(--ylst-font-size);font-weight:700;line-height:1.35}
      .pip-src{font-size:max(12px,calc(var(--ylst-font-size) * 0.64));color:#94a3b8}
      .pip-placeholder{font-size:13px;color:#94a3b8}
    `;
    doc.head.appendChild(style);
    const wrap = doc.createElement('div');
    wrap.className = 'pip-wrap';
    const bar = doc.createElement('div');
    bar.className = 'pip-bar';
    const left = doc.createElement('div');
    left.className = 'pip-left';
    const dot = doc.createElement('span');
    dot.className = 'pip-dot';
    const status = doc.createElement('span');
    status.textContent = buildStatusLabel();
    left.append(dot, status);
    bar.append(left);
    const stage = doc.createElement('div');
    stage.className = 'pip-stage';
    wrap.append(bar, stage);
    doc.body.appendChild(wrap);
    pipRefs = { root: wrap, dot, status, stage };

    pipWindow.addEventListener('pagehide', () => {
      pipWindow = null;
      pipRefs = null;
      renderSubtitles(true);
    });
    renderStatusUI();
    renderSubtitles(true);
  }

  // =========================================================================
  // 6. Message Handling & YouTube SPA Navigation
  // =========================================================================

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;

    if (msg.type === 'STATE_UPDATE' && msg.state) {
      state = { ...state, ...msg.state };
      renderStatusUI();
      renderSubtitles(false);
    } else if (msg.type === 'SETTINGS_UPDATED' && msg.settings) {
      const prevAuto = settings.autoPrecache;
      const prevMode = settings.workMode;
      settings = { ...settings, ...msg.settings };
      mountUI();
      renderStatusUI();
      renderSubtitles(true);
      if (settings.workMode === 'precache' && settings.autoPrecache && (!prevAuto || prevMode !== 'precache')) {
        scheduleAutoPrecache();
      }
    } else if (msg.type === 'PRECACHE_CUES' && msg.payload) {
      const p = msg.payload;
      if (p.videoId && p.videoId !== getVideoId()) return;
      if (msg.state) state = { ...state, ...msg.state };
      if (Array.isArray(p.cues)) {
        mergeTimelineCues(p.cues, Boolean(p.replace));
      }
      if (p.warning) lastWarning = p.warning;
      renderStatusUI();
      renderSubtitles(true);
    } else if (msg.type === 'PRECACHE_FALLBACK') {
      if (msg.state) state = { ...state, ...msg.state };
      lastWarning = msg.reason || '超前缓存失败，请按 Alt+T 切换实时听译';
      renderStatusUI();
      renderSubtitles(true);
    } else if (msg.type === 'SUBTITLE_EVENT' && msg.subtitle) {
      const sub = msg.subtitle;
      if (sub.isFinal) {
        if (typeof sub.segmentId === 'number') {
          lastFinalSegmentId = Math.max(lastFinalSegmentId, sub.segmentId);
        }
        livePartial = null;
        liveLines.push(sub);
        if (liveLines.length > 200) liveLines.shift();
      } else {
        if (typeof sub.segmentId === 'number' && sub.segmentId <= lastFinalSegmentId) return;
        livePartial = sub;
      }
      renderSubtitles(true);
    } else if (msg.type === 'TRANSCRIPT_CLEARED' || msg.type === 'VIDEO_RESET_NOTICE') {
      timelineCues = [];
      liveLines = [];
      livePartial = null;
      lastFinalSegmentId = 0;
      renderSubtitles(true);
    } else if (msg.type === 'REPLAY_MSE_BUFFERED') {
      window.postMessage(
        { __ylstReplayBuffered: true, videoId: msg.videoId || getVideoId() },
        '*'
      );
    } else if (msg.type === 'REQUEST_PIP_HINT') {
      lastWarning = '请将鼠标移到视频右上角状态胶囊，点击「独立窗」打开悬浮字幕窗';
      renderStatusUI();
    }
  });

  function observeFlexy() {
    if (flexyObserver) {
      flexyObserver.disconnect();
      flexyObserver = null;
    }
    const flexy = document.querySelector('ytd-watch-flexy, ytd-watch-grid');
    if (flexy) {
      flexyObserver = new MutationObserver(() => mountUI());
      flexyObserver.observe(flexy, { attributes: true, attributeFilter: ['theater', 'fullscreen'] });
    }
  }

  function onNavigate() {
    const vid = getVideoId();
    if (vid !== lastVideoId) {
      lastVideoId = vid;
      timelineCues = [];
      liveLines = [];
      livePartial = null;
      lastFinalSegmentId = 0;
      lastWarning = '';
      receivedMseCount = 0;
      window.postMessage({ __ylstResetTap: true, videoId: vid }, '*');
      chrome.runtime.sendMessage({ type: 'VIDEO_CHANGED', videoId: vid }).catch(() => {});
      if (vid) {
        scheduleAutoPrecache();
      }
    }
    observeFlexy();
    mountUI();
    bindVideoListeners();
    renderStatusUI();
    renderSubtitles(true);
  }

  async function init() {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE', includeTranscript: true });
      if (resp && resp.ok) {
        if (resp.settings) settings = { ...settings, ...resp.settings };
        if (resp.state) state = { ...state, ...resp.state };
        const vid = getVideoId();
        if (Array.isArray(resp.transcript) && resp.state && resp.state.activeVideoId === vid) {
          const cues = resp.transcript.filter((x) => typeof x.start === 'number');
          if (cues.length > 0) mergeTimelineCues(cues, true);
        }
      }
    } catch (_) {}

    lastVideoId = getVideoId();
    observeFlexy();
    mountUI();
    bindVideoListeners();
    renderStatusUI();
    renderSubtitles(true);
    scheduleAutoPrecache();
    // Signal MAIN-world audio_tap.js to flush any early buffered init + audio segments
    setTimeout(() => {
      window.postMessage({ __ylstContentReady: true, videoId: getVideoId() }, '*');
    }, 150);

    document.addEventListener('fullscreenchange', () => {
      mountUI();
      renderSubtitles(true);
    });

    window.addEventListener('yt-navigate-finish', () => setTimeout(onNavigate, 280));

    // Smooth 80ms timeline sync loop for zero-latency subtitle updates
    setInterval(() => {
      if (!isWatchPage()) return;
      bindVideoListeners();
      if (timelineCues.length > 0 && state.mode !== 'live') {
        renderSubtitles(false);
      }
    }, 80);

    // Guard DOM attachment on YouTube hydration
    setInterval(() => {
      if (!isWatchPage()) return;
      if (settings.layoutMode === 'overlay' && (!overlayEl || !overlayEl.isConnected)) {
        mountUI();
      } else if ((settings.layoutMode === 'below' || settings.layoutMode === 'sidebar') && (!dockEl || !dockEl.isConnected)) {
        mountUI();
      }
      const video = getVideo();
      if (video && Number.isFinite(video.currentTime) && state.mode !== 'idle') {
        chrome.runtime.sendMessage({ type: 'SYNC_VIDEO_TIME', videoTime: video.currentTime }).catch(() => {});
      }
      // If tab was opened before extension loaded, prompt one F5 refresh so document_start tap hooks MSE
      if (
        state.mode === 'precache' &&
        receivedMseCount === 0 &&
        timelineCues.length === 0 &&
        mseStartTimestamp > 0 &&
        Date.now() - mseStartTimestamp > 4500 &&
        video &&
        video.readyState >= 2
      ) {
        if (pillRefs.text) {
          pillRefs.text.textContent = '请按 F5 刷新页面启用超前缓冲';
          pillEl.classList.add('ylst-pill-prominent');
        }
      }
    }, 1500);
  }

  init();
})();
