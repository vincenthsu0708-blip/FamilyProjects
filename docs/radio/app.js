(() => {
  'use strict';

  const STORAGE_KEY = 'taigi_radio_state_v1';
  const isAndroidNative = Boolean(window.AndroidRadioBridge);

  function loadState() {
    const fallback = {
      fontSize: 'normal',
      favorites: [],
      lastStationId: null
    };
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return {
        ...fallback,
        ...parsed,
        favorites: Array.isArray(parsed.favorites) ? parsed.favorites : []
      };
    } catch {
      return fallback;
    }
  }

  const state = loadState();
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
  }

  let stations = [];
  let activeFilter = 'all';
  let currentStationId = null;
  let playbackStatus = 'idle'; // 'idle' | 'buffering' | 'playing' | 'paused' | 'error'
  let webTriedFallbackStream = false;

  let sleepEndMs = 0;
  let sleepIntervalId = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);
  const el = {
    resumeCard: $('resume-card'),
    resumeFreq: $('resume-freq'),
    resumeName: $('resume-name'),
    resumeRegion: $('resume-region'),
    btnResumePlay: $('btn-resume-play'),
    tabAll: $('tab-all'),
    tabFav: $('tab-fav'),
    modePill: $('mode-pill'),
    stationGrid: $('station-grid'),
    linkFamilyHub: $('link-family-hub'),

    audio: $('audio-player'),
    miniPlayer: $('mini-player'),
    btnOpenSheet: $('btn-open-sheet'),
    miniFreq: $('mini-freq'),
    miniTitle: $('mini-title'),
    miniStatus: $('mini-status'),
    miniPrev: $('mini-prev'),
    miniPlayPause: $('mini-play-pause'),
    miniIconPlay: $('mini-icon-play'),
    miniIconPause: $('mini-icon-pause'),
    miniNext: $('mini-next'),

    playerSheet: $('player-sheet'),
    sheetBackdrop: $('sheet-backdrop'),
    btnCloseSheet: $('btn-close-sheet'),
    btnSheetFav: $('btn-sheet-fav'),
    sheetFavLabel: $('sheet-fav-label'),
    dialLiveDot: $('dial-live-dot'),
    dialStatusText: $('dial-status-text'),
    sheetFreq: $('sheet-freq'),
    sheetRegion: $('sheet-region'),
    sheetName: $('sheet-name'),
    sheetDesc: $('sheet-desc'),
    btnPrevStation: $('btn-prev-station'),
    btnSheetPlay: $('btn-sheet-play'),
    sheetIconPlay: $('sheet-icon-play'),
    sheetIconPause: $('sheet-icon-pause'),
    btnNextStation: $('btn-next-station'),
    sleepGroup: $('sleep-group'),
    sleepCountdown: $('sleep-countdown'),
    playerErrorBox: $('player-error-box'),
    playerErrorText: $('player-error-text'),
    btnRetryStream: $('btn-retry-stream'),
    linkErrorExternal: $('link-error-external'),
    linkStationWeb: $('link-station-web'),
    toast: $('toast')
  };

  function showToast(msg, duration = 2600) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), duration);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getStation(id) {
    return stations.find((s) => s.id === id) || null;
  }

  function splitFreq(freq) {
    const m = /^([A-Za-z]+)\s*(.+)$/.exec(String(freq || '').trim());
    if (!m) return { band: 'LIVE', num: freq || '' };
    return { band: m[1].toUpperCase(), num: m[2] };
  }

  function isFavorite(id) {
    return state.favorites.includes(id);
  }

  function toggleFavorite(id) {
    const idx = state.favorites.indexOf(id);
    if (idx >= 0) {
      state.favorites.splice(idx, 1);
      showToast('已從常用電台移除');
    } else {
      state.favorites.push(id);
      showToast('已加入 ★ 常用電台並置頂');
    }
    saveState();
    renderStations();
    syncSheetFav();
  }

  function getOrderedStations() {
    const list = stations.slice().sort((a, b) => {
      const af = isFavorite(a.id) ? 0 : 1;
      const bf = isFavorite(b.id) ? 0 : 1;
      if (af !== bf) return af - bf;
      return a.order - b.order;
    });
    if (activeFilter === 'fav') {
      return list.filter((s) => isFavorite(s.id));
    }
    return list;
  }

  // ========== Font Size ==========
  function applyFontSize(size, announce = false) {
    const valid = ['normal', 'large', 'xlarge'].includes(size) ? size : 'normal';
    state.fontSize = valid;
    saveState();
    const root = document.documentElement;
    root.classList.remove('font-normal', 'font-large', 'font-xlarge');
    root.classList.add(`font-${valid}`);
    document.querySelectorAll('.font-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.size === valid);
    });
    if (announce) {
      const labels = { normal: '標準', large: '大字', xlarge: '特大' };
      showToast(`字體已切換為：${labels[valid]}`);
    }
  }

  // ========== Rendering ==========
  function renderResumeBanner() {
    const st = getStation(state.lastStationId);
    if (!st) {
      el.resumeCard.classList.add('hidden');
      return;
    }
    el.resumeFreq.textContent = st.frequency;
    el.resumeName.textContent = st.name;
    el.resumeRegion.textContent = `收聽地區：${st.region}`;
    el.resumeCard.classList.remove('hidden');
  }

  function renderStations() {
    el.tabAll.textContent = `全部電台 (${stations.length})`;
    el.tabFav.textContent = `★ 常用電台 (${state.favorites.length})`;

    const list = getOrderedStations();
    if (!list.length) {
      el.stationGrid.innerHTML = '<div class="empty-state">還沒有加入常用電台，在任一電台按「☆ 常用」就會置頂在這裡！</div>';
      return;
    }

    el.stationGrid.innerHTML = list
      .map((st) => {
        const isCurrent = currentStationId === st.id;
        const isPlaying = isCurrent && playbackStatus === 'playing';
        const isBuffering = isCurrent && playbackStatus === 'buffering';
        const fav = isFavorite(st.id);
        const { band, num } = splitFreq(st.frequency);

        let statusBadge = '';
        if (isPlaying) {
          statusBadge = '<span class="live-badge">● 直播收聽中</span>';
        } else if (isBuffering) {
          statusBadge = '<span class="live-badge is-buffering">連線中…</span>';
        }

        const btnLabel = isPlaying
          ? '❚❚ 暫停收聽'
          : isBuffering
            ? '連線中…'
            : '▶ 立即收聽';

        return `
          <article class="station-card ${isCurrent ? 'is-active' : ''}" data-station-id="${escapeHtml(st.id)}">
            <button type="button" class="card-main-btn" data-action="play" data-station-id="${escapeHtml(st.id)}">
              <div class="card-head">
                <div class="freq-box" style="background:${escapeHtml(st.accentColor || '#246349')}">
                  <span class="freq-band">${escapeHtml(band)}</span>
                  <span class="freq-num">${escapeHtml(num)}</span>
                </div>
                <div class="head-meta">
                  <div class="head-tags">
                    <span class="region-pill">${escapeHtml(st.region)}</span>
                    ${statusBadge}
                  </div>
                  <h2 class="station-name">${escapeHtml(st.name)}</h2>
                </div>
              </div>
              <p class="station-desc">${escapeHtml(st.description)}</p>
            </button>
            <div class="card-footer">
              <button type="button" class="card-play-pill" data-action="play" data-station-id="${escapeHtml(st.id)}">
                ${btnLabel}
              </button>
              <div class="card-side-actions">
                <button type="button" class="fav-btn ${fav ? 'is-fav' : ''}" data-action="fav" data-station-id="${escapeHtml(st.id)}">
                  ${fav ? '★ 常用' : '☆ 常用'}
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function syncSheetFav() {
    if (!currentStationId) return;
    const fav = isFavorite(currentStationId);
    el.btnSheetFav.classList.toggle('is-fav', fav);
    el.sheetFavLabel.textContent = fav ? '★ 已設為常用' : '☆ 加入常用';
  }

  function syncPlayerUI() {
    const st = getStation(currentStationId);
    if (!st) return;

    const isPlaying = playbackStatus === 'playing';
    const isBuffering = playbackStatus === 'buffering';
    const isError = playbackStatus === 'error';

    document.body.classList.add('has-player');
    el.miniPlayer.classList.remove('hidden');

    el.miniFreq.textContent = st.frequency;
    el.miniTitle.textContent = st.name;
    el.miniStatus.textContent = isPlaying
      ? `● 直播播放中 · ${st.region}`
      : isBuffering
        ? '正在連線電台串流…'
        : isError
          ? '暫時無法連線，點此查看備援'
          : `已暫停 · ${st.region}`;

    el.miniIconPlay.classList.toggle('hidden', isPlaying || isBuffering);
    el.miniIconPause.classList.toggle('hidden', !(isPlaying || isBuffering));
    el.sheetIconPlay.classList.toggle('hidden', isPlaying || isBuffering);
    el.sheetIconPause.classList.toggle('hidden', !(isPlaying || isBuffering));

    el.sheetFreq.textContent = st.frequency;
    el.sheetRegion.textContent = `收聽地區：${st.region}`;
    el.sheetName.textContent = st.name;
    el.sheetDesc.textContent = st.description;
    el.linkStationWeb.href = st.web_url || st.fallback_url || '#';
    el.linkErrorExternal.href = st.web_url || st.fallback_url || '#';

    el.dialLiveDot.classList.toggle('is-live', isPlaying);
    el.dialLiveDot.classList.toggle('is-buffering', isBuffering);
    el.dialStatusText.textContent = isPlaying
      ? '現場直播收聽中'
      : isBuffering
        ? '正在連線電台…'
        : isError
          ? '目前無法直接連線'
          : '已暫停收聽';

    el.playerErrorBox.classList.toggle('hidden', !isError);
    syncSheetFav();
    renderStations();
  }

  // ========== Playback Engine (Android Native ExoPlayer vs Web Audio) ==========
  function playStation(stationId, openSheet = false) {
    const st = getStation(stationId);
    if (!st) return;

    // Tapping same station toggles play/pause
    if (currentStationId === stationId) {
      if (playbackStatus === 'playing' || playbackStatus === 'buffering') {
        pausePlayback();
      } else {
        resumePlayback();
      }
      if (openSheet) openPlayerSheet();
      return;
    }

    currentStationId = stationId;
    state.lastStationId = stationId;
    saveState();
    renderResumeBanner();

    playbackStatus = 'buffering';
    webTriedFallbackStream = false;
    el.playerErrorBox.classList.add('hidden');
    syncPlayerUI();

    if (isAndroidNative) {
      try {
        window.AndroidRadioBridge.playStation(
          st.id,
          st.name,
          st.frequency,
          st.region,
          st.stream_url || '',
          st.fallback_stream_url || ''
        );
      } catch {
        playbackStatus = 'error';
        syncPlayerUI();
      }
    } else {
      // Browser HTTPS cannot directly play plain http:// streams due to Mixed Content security
      const isHttpsPage = window.location.protocol === 'https:';
      const primaryIsHttp = (st.stream_url || '').startsWith('http://');
      if (isHttpsPage && primaryIsHttp) {
        playbackStatus = 'error';
        el.playerErrorText.textContent = `「${st.name}」原電台串流為 HTTP 協定，瀏覽器安全限制無法直接內嵌播放。建議點下方開啟原網頁收聽，或下載 Android APK 即可 8 台全數一鍵秒播！`;
        syncPlayerUI();
        openPlayerSheet();
        return;
      }

      el.audio.src = st.stream_url;
      el.audio.load();
      el.audio.play().catch(() => {
        // Error handler will manage fallback
      });
      updateWebMediaSession(st);
    }

    if (openSheet) openPlayerSheet();
  }

  function pausePlayback() {
    if (isAndroidNative) {
      try { window.AndroidRadioBridge.pause(); } catch {}
    } else {
      el.audio.pause();
    }
    playbackStatus = 'paused';
    syncPlayerUI();
  }

  function resumePlayback() {
    const st = getStation(currentStationId);
    if (!st) return;
    if (isAndroidNative) {
      playbackStatus = 'buffering';
      syncPlayerUI();
      try {
        window.AndroidRadioBridge.playStation(
          st.id,
          st.name,
          st.frequency,
          st.region,
          st.stream_url || '',
          st.fallback_stream_url || ''
        );
      } catch {}
    } else {
      playbackStatus = 'buffering';
      syncPlayerUI();
      el.audio.src = st.stream_url;
      el.audio.load();
      el.audio.play().catch(() => {});
    }
  }

  function switchStation(step) {
    const list = getOrderedStations();
    const source = list.length ? list : stations;
    if (!source.length) return;
    const idx = source.findIndex((s) => s.id === currentStationId);
    const nextIdx = idx < 0 ? 0 : (idx + step + source.length) % source.length;
    playStation(source[nextIdx].id, false);
  }

  function updateWebMediaSession(st) {
    if (!('mediaSession' in navigator) || !st) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${st.name} (${st.frequency})`,
        artist: `${st.region} · 台語直播收音機`,
        album: '台語直播收音機',
        artwork: [{ src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' }]
      });
      navigator.mediaSession.setActionHandler('play', () => resumePlayback());
      navigator.mediaSession.setActionHandler('pause', () => pausePlayback());
      navigator.mediaSession.setActionHandler('previoustrack', () => switchStation(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => switchStation(1));
    } catch {}
  }

  // ========== Android Native Callbacks ==========
  window.__onRadioStateChanged = (stationId, status, errorMsg) => {
    if (stationId) currentStationId = stationId;
    playbackStatus = status || 'idle';
    if (status === 'error') {
      el.playerErrorText.textContent = errorMsg || '這台目前暫時無法連線，請按「重新連線」或改開電台原網頁收聽。';
    }
    syncPlayerUI();
  };

  window.__onRadioMediaAction = (action) => {
    if (action === 'prev') switchStation(-1);
    else if (action === 'next') switchStation(1);
    else if (action === 'pause') pausePlayback();
    else if (action === 'play') resumePlayback();
    else if (action === 'toggle') {
      if (playbackStatus === 'playing' || playbackStatus === 'buffering') pausePlayback();
      else resumePlayback();
    }
  };

  window.__onRadioSleepTimerExpired = () => {
    clearInterval(sleepIntervalId);
    sleepIntervalId = null;
    sleepEndMs = 0;
    el.sleepCountdown.textContent = '';
    Array.from(el.sleepGroup.querySelectorAll('.pill-opt')).forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sleep === 'off');
    });
    showToast('定時時間到，已為您關閉收音機，晚安！', 4000);
  };

  // ========== Player Sheet ==========
  function openPlayerSheet() {
    if (!currentStationId) return;
    el.playerSheet.classList.remove('hidden');
    document.body.classList.add('sheet-open');
    syncPlayerUI();
  }

  function closePlayerSheet() {
    el.playerSheet.classList.add('hidden');
    document.body.classList.remove('sheet-open');
  }

  // ========== Sleep Timer ==========
  function setSleepTimer(mode) {
    clearInterval(sleepIntervalId);
    sleepIntervalId = null;
    sleepEndMs = 0;

    Array.from(el.sleepGroup.querySelectorAll('.pill-opt')).forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sleep === String(mode));
    });

    if (mode === 'off') {
      el.sleepCountdown.textContent = '';
      if (isAndroidNative && typeof window.AndroidRadioBridge.setSleepTimer === 'function') {
        try { window.AndroidRadioBridge.setSleepTimer(0); } catch {}
      }
      return;
    }

    const mins = parseInt(mode, 10);
    if (!mins) return;
    sleepEndMs = Date.now() + mins * 60 * 1000;

    // Schedule native Android service timer so playback stops on time even when screen is off
    if (isAndroidNative && typeof window.AndroidRadioBridge.setSleepTimer === 'function') {
      try { window.AndroidRadioBridge.setSleepTimer(mins); } catch {}
    }

    const tick = () => {
      const remMs = sleepEndMs - Date.now();
      if (remMs <= 0) {
        clearInterval(sleepIntervalId);
        sleepIntervalId = null;
        sleepEndMs = 0;
        el.sleepCountdown.textContent = '';
        Array.from(el.sleepGroup.querySelectorAll('.pill-opt')).forEach((btn) => {
          btn.classList.toggle('active', btn.dataset.sleep === 'off');
        });
        if (!isAndroidNative) {
          pausePlayback();
          showToast('定時時間到，已為您關閉收音機，晚安！', 4000);
        }
        return;
      }
      el.sleepCountdown.textContent = `（剩約 ${Math.ceil(remMs / 60000)} 分鐘）`;
    };
    tick();
    sleepIntervalId = setInterval(tick, 10000);
    showToast(`已設定 ${mins} 分鐘後自動關閉收音機`);
  }

  // ========== Bind Events ==========
  function bindEvents() {
    document.querySelectorAll('.font-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyFontSize(btn.dataset.size, true));
    });

    [el.tabAll, el.tabFav].forEach((tab) => {
      tab.addEventListener('click', () => {
        activeFilter = tab.dataset.filter;
        el.tabAll.classList.toggle('active', activeFilter === 'all');
        el.tabFav.classList.toggle('active', activeFilter === 'fav');
        renderStations();
      });
    });

    el.btnResumePlay.addEventListener('click', () => {
      if (state.lastStationId) playStation(state.lastStationId, true);
    });

    el.stationGrid.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;
      const sid = target.dataset.stationId;
      if (action === 'fav') toggleFavorite(sid);
      else if (action === 'play') playStation(sid, false);
    });

    el.btnOpenSheet.addEventListener('click', openPlayerSheet);
    el.miniPrev.addEventListener('click', () => switchStation(-1));
    el.miniNext.addEventListener('click', () => switchStation(1));
    el.miniPlayPause.addEventListener('click', () => {
      if (!currentStationId) return;
      if (playbackStatus === 'playing' || playbackStatus === 'buffering') pausePlayback();
      else resumePlayback();
    });

    el.btnCloseSheet.addEventListener('click', closePlayerSheet);
    el.sheetBackdrop.addEventListener('click', closePlayerSheet);
    el.btnSheetFav.addEventListener('click', () => {
      if (currentStationId) toggleFavorite(currentStationId);
    });
    el.btnPrevStation.addEventListener('click', () => switchStation(-1));
    el.btnNextStation.addEventListener('click', () => switchStation(1));
    el.btnSheetPlay.addEventListener('click', () => {
      if (!currentStationId) return;
      if (playbackStatus === 'playing' || playbackStatus === 'buffering') pausePlayback();
      else resumePlayback();
    });

    el.sleepGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-opt');
      if (btn) setSleepTimer(btn.dataset.sleep);
    });

    el.btnRetryStream.addEventListener('click', () => {
      if (currentStationId) resumePlayback();
    });

    const handleExternalLink = (e) => {
      if (isAndroidNative && typeof window.AndroidRadioBridge.openExternalUrl === 'function') {
        const href = e.currentTarget.href;
        if (href && href.startsWith('http')) {
          e.preventDefault();
          window.AndroidRadioBridge.openExternalUrl(href);
        }
      }
    };
    el.linkErrorExternal.addEventListener('click', handleExternalLink);
    el.linkStationWeb.addEventListener('click', handleExternalLink);

    // Web <audio> events (when running in browser PWA)
    if (!isAndroidNative) {
      el.audio.addEventListener('playing', () => {
        playbackStatus = 'playing';
        syncPlayerUI();
      });
      el.audio.addEventListener('waiting', () => {
        if (playbackStatus !== 'paused') {
          playbackStatus = 'buffering';
          syncPlayerUI();
        }
      });
      el.audio.addEventListener('pause', () => {
        if (playbackStatus !== 'error') {
          playbackStatus = 'paused';
          syncPlayerUI();
        }
      });
      el.audio.addEventListener('error', () => {
        const st = getStation(currentStationId);
        if (st && st.fallback_stream_url && !webTriedFallbackStream) {
          webTriedFallbackStream = true;
          el.audio.src = st.fallback_stream_url;
          el.audio.load();
          el.audio.play().catch(() => {});
          return;
        }
        playbackStatus = 'error';
        el.playerErrorText.textContent = '瀏覽器無法直接載入此電台串流，請點「開原網站收聽」或安裝 Android APK 即可 8 台全數一鍵秒播！';
        syncPlayerUI();
      });
    }

    window.onAndroidBack = () => {
      if (!el.playerSheet.classList.contains('hidden')) {
        closePlayerSheet();
        return 'handled';
      }
      return 'exit';
    };
  }

  // ========== Boot ==========
  async function init() {
    applyFontSize(state.fontSize);
    if (isAndroidNative) {
      el.modePill.textContent = '原生音訊引擎・8 台全數一鍵秒播';
      if (el.linkFamilyHub) {
        el.linkFamilyHub.parentElement.innerHTML = '台語直播收音機 Android 版 v1.0.1';
      }
    } else {
      el.modePill.textContent = '網頁版收聽（安裝 APK 可全數背景直連）';
    }
    bindEvents();

    try {
      const res = await fetch('./data/stations.json');
      stations = await res.json();
      renderResumeBanner();
      renderStations();
    } catch {
      el.stationGrid.innerHTML = '<div class="empty-state">無法載入電台清單，請重新整理。</div>';
    }

    if (!isAndroidNative && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  init();
})();
