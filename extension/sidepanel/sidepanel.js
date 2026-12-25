(() => {
  'use strict';

  const els = {
    status: document.getElementById('sp-status'),
    search: document.getElementById('sp-search'),
    list: document.getElementById('sp-list'),
    autoscroll: document.getElementById('sp-autoscroll'),
    liveBox: document.getElementById('sp-live-box'),
    liveZh: document.getElementById('sp-live-zh'),
    liveSrc: document.getElementById('sp-live-src'),
    btnSrt: document.getElementById('btn-export-srt'),
    btnTxt: document.getElementById('btn-export-txt'),
    btnClear: document.getElementById('btn-clear'),
  };

  let items = [];
  let lastFinalSegmentId = 0;

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const t = Math.floor(sec);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function fmtSrtTime(sec) {
    const safe = Math.max(0, Number(sec) || 0);
    const msTotal = Math.round(safe * 1000);
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    const ms = msTotal % 1000;
    return (
      String(h).padStart(2, '0') +
      ':' +
      String(m).padStart(2, '0') +
      ':' +
      String(s).padStart(2, '0') +
      ',' +
      String(ms).padStart(3, '0')
    );
  }

  function mergeCues(incoming, replace = false) {
    if (replace) items = [];
    for (const c of incoming) {
      const entry = {
        start: c.start,
        end: c.end,
        videoTime: c.start,
        sourceText: c.sourceText || '',
        translatedText: c.translatedText || '',
        lang: c.lang || '',
      };
      const idx = items.findIndex((ex) => typeof ex.start === 'number' && Math.abs(ex.start - entry.start) <= 0.35);
      if (idx >= 0) items[idx] = entry;
      else items.push(entry);
    }
    items.sort((a, b) => (a.start ?? a.videoTime ?? 0) - (b.start ?? b.videoTime ?? 0));
  }

  function renderList() {
    const query = (els.search.value || '').trim().toLowerCase();
    const filtered = query
      ? items.filter(
          (it) =>
            (it.translatedText || '').toLowerCase().includes(query) ||
            (it.sourceText || '').toLowerCase().includes(query)
        )
      : items;

    els.list.textContent = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'sp-empty';
      empty.textContent = query
        ? '未找到匹配的字幕条目。'
        : '暂无字幕记录。打开 YouTube 视频后会自动提前缓存双语字幕并同步至此。';
      els.list.appendChild(empty);
      return;
    }

    for (const it of filtered) {
      const card = document.createElement('div');
      card.className = 'sp-card';
      card.title = '点击复制本条双语字幕';

      const meta = document.createElement('div');
      meta.className = 'sp-meta';
      const left = document.createElement('span');
      const ts = typeof it.start === 'number' ? it.start : it.videoTime;
      const range =
        typeof it.start === 'number' && typeof it.end === 'number'
          ? `[${fmtTime(it.start)} - ${fmtTime(it.end)}]`
          : `[${fmtTime(ts)}]`;
      left.textContent = `${range} ${(it.lang || '').toUpperCase()}`;
      const right = document.createElement('span');
      right.textContent = typeof it.latencyMs === 'number' ? `${it.latencyMs}ms` : '同步';
      meta.append(left, right);

      const zh = document.createElement('div');
      zh.className = 'sp-zh';
      zh.textContent = it.translatedText || it.sourceText || '';
      card.append(meta, zh);

      if (it.sourceText && it.translatedText) {
        const src = document.createElement('div');
        src.className = 'sp-src';
        src.textContent = it.sourceText;
        card.appendChild(src);
      }

      card.addEventListener('click', () => {
        const text =
          it.translatedText && it.sourceText
            ? `${it.translatedText}\n${it.sourceText}`
            : it.translatedText || it.sourceText || '';
        navigator.clipboard.writeText(text).catch(() => {});
        right.textContent = '已复制';
        setTimeout(() => {
          right.textContent = typeof it.latencyMs === 'number' ? `${it.latencyMs}ms` : '同步';
        }, 1200);
      });

      els.list.appendChild(card);
    }

    if (els.autoscroll.checked) {
      els.list.scrollTop = els.list.scrollHeight;
    }
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportSrt() {
    if (items.length === 0) return;
    const blocks = items.map((it, idx) => {
      const start =
        typeof it.start === 'number'
          ? it.start
          : Math.max(0, (Number(it.videoTime) || idx * 3) - 2.0);
      const nextItem = items[idx + 1];
      const end =
        typeof it.end === 'number'
          ? it.end
          : nextItem && Number(nextItem.videoTime) > start + 0.8
            ? Math.min(start + 5.5, Number(nextItem.videoTime) - 0.1)
            : start + 3.5;
      const lines = [];
      if (it.translatedText) lines.push(it.translatedText);
      if (it.sourceText) lines.push(it.sourceText);
      return `${idx + 1}\n${fmtSrtTime(start)} --> ${fmtSrtTime(end)}\n${lines.join('\n')}`;
    });
    downloadFile('youtube-synced-subtitles.srt', blocks.join('\n\n') + '\n', 'text/plain;charset=utf-8');
  }

  function exportTxt() {
    if (items.length === 0) return;
    const lines = items.map((it) => {
      const ts = fmtTime(typeof it.start === 'number' ? it.start : it.videoTime);
      if (it.translatedText && it.sourceText) {
        return `[${ts}] ${it.translatedText}\n       ${it.sourceText}`;
      }
      return `[${ts}] ${it.translatedText || it.sourceText || ''}`;
    });
    downloadFile('youtube-synced-subtitles.txt', lines.join('\n\n') + '\n', 'text/plain;charset=utf-8');
  }

  function renderStatus(state) {
    if (!state) return;
    els.status.dataset.state = state.status === 'completed' ? 'listening' : state.status || 'idle';
    if (state.mode === 'precache' && state.status === 'completed') {
      els.status.textContent = `全片已缓存 (${items.length} 句)`;
    } else if (state.mode === 'precache' && state.status === 'caching') {
      els.status.textContent = `超前缓存 ${fmtTime(state.cachedUntil)}`;
    } else {
      els.status.textContent = state.paused ? '已暂停' : state.statusMessage || '未启动';
    }
  }

  els.search.addEventListener('input', renderList);
  els.btnSrt.addEventListener('click', exportSrt);
  els.btnTxt.addEventListener('click', exportTxt);
  els.btnClear.addEventListener('click', async () => {
    items = [];
    lastFinalSegmentId = 0;
    els.liveBox.hidden = true;
    await chrome.runtime.sendMessage({ type: 'CLEAR_TRANSCRIPT' });
    renderList();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'STATE_UPDATE' && msg.state) {
      renderStatus(msg.state);
    } else if (msg.type === 'PRECACHE_CUES' && msg.payload) {
      if (Array.isArray(msg.payload.cues)) {
        mergeCues(msg.payload.cues, Boolean(msg.payload.replace));
        renderList();
      }
      if (msg.state) renderStatus(msg.state);
    } else if (msg.type === 'SUBTITLE_EVENT' && msg.subtitle) {
      const sub = msg.subtitle;
      if (sub.isFinal) {
        if (typeof sub.segmentId === 'number') {
          lastFinalSegmentId = Math.max(lastFinalSegmentId, sub.segmentId);
        }
        els.liveBox.hidden = true;
        items.push(sub);
        renderList();
      } else {
        if (typeof sub.segmentId === 'number' && sub.segmentId <= lastFinalSegmentId) return;
        els.liveBox.hidden = false;
        els.liveZh.textContent = sub.translatedText || sub.sourceText || '';
        els.liveSrc.textContent = sub.translatedText ? sub.sourceText || '' : '';
      }
    } else if (msg.type === 'TRANSCRIPT_CLEARED' || msg.type === 'VIDEO_RESET_NOTICE') {
      items = [];
      lastFinalSegmentId = 0;
      els.liveBox.hidden = true;
      renderList();
    }
  });

  async function init() {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE', includeTranscript: true });
    if (resp && resp.ok) {
      items = Array.isArray(resp.transcript) ? resp.transcript : [];
      renderStatus(resp.state);
      renderList();
    }
  }

  init();
})();
