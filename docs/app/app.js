(() => {
  'use strict';

  const STORAGE_KEY = 'taigi_podcast_state_v1';
  const REMOTE_DATA_BASE = 'https://vincenthsu0708-blip.github.io/FamilyProjects/app/data';
  const RECENT_DAYS_WINDOW = 14;
  const PAGE_SIZE = 40;

  const isAndroidApp = Boolean(window.AndroidBridge);

  // ========== Pure JS SHA-1 (matches Python hashlib.sha1 exactly) ==========
  function sha1Hex(str) {
    const bytes = new TextEncoder().encode(str);
    const bitLen = bytes.length * 8;
    const withOne = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
    withOne.set(bytes);
    withOne[bytes.length] = 0x80;
    const dv = new DataView(withOne.buffer);
    dv.setUint32(withOne.length - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(withOne.length - 4, bitLen >>> 0, false);

    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;
    let h4 = 0xc3d2e1f0;
    const w = new Int32Array(80);

    for (let i = 0; i < withOne.length; i += 64) {
      for (let j = 0; j < 16; j++) w[j] = dv.getInt32(i + j * 4, false);
      for (let j = 16; j < 80; j++) {
        const v = w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16];
        w[j] = (v << 1) | (v >>> 31);
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let j = 0; j < 80; j++) {
        let f, k;
        if (j < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
        else if (j < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (j < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = b ^ c ^ d; k = 0xca62c1d6; }
        const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[j]) | 0;
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = temp;
      }
      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
    }

    const toHex = (n) => (n >>> 0).toString(16).padStart(8, '0');
    return toHex(h0) + toHex(h1) + toHex(h2) + toHex(h3) + toHex(h4);
  }

  function makeEpisodeId(podcastId, guid, audioUrl, title) {
    const seed = (guid || audioUrl || title || '').trim();
    return `${podcastId}_${sha1Hex(`${podcastId}::${seed}`).slice(0, 12)}`;
  }

  // ========== App State ==========
  function loadPersistedState() {
    const fallback = {
      fontSize: 'normal',
      fontDefaultV2: true,
      playbackRate: 1,
      played: {},        // { [epId]: { done: bool, pos: sec, dur: sec, updatedAt: ms, podcastId: string } }
      seen: {},          // { [podcastId]: unixSec }
      sortByPodcast: {}, // { [podcastId]: 'newest' | 'oldest' }
      lastPlayed: null   // { podcastId, episodeId, title, podcastName, artworkUrl, audioUrl, pubDate, durationSec }
    };
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      const merged = {
        ...fallback,
        ...parsed,
        played: parsed.played || {},
        seen: parsed.seen || {},
        sortByPodcast: parsed.sortByPodcast || {}
      };
      // Reset old v1.0.0 default ('large') to new default ('normal') once on upgrade
      if (!parsed.fontDefaultV2) {
        merged.fontSize = 'normal';
        merged.fontDefaultV2 = true;
      }
      return merged;
    } catch {
      return fallback;
    }
  }

  const state = loadPersistedState();
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota errors
    }
  }

  // Runtime memory
  let catalog = null;             // index.json data
  const episodesCache = new Map(); // podcastId -> Episode[]
  let currentView = 'home';
  let activePodcastId = null;
  let activeFilter = 'all';
  let activeSearch = '';
  let activeLimit = PAGE_SIZE;
  let detailVisitBaselineTs = 0;  // Snapshot of seen[pid] upon opening detail view

  // Audio playback runtime
  let currentTrack = null;        // { podcastId, episode }
  let pendingSeekSec = 0;
  let isSeeking = false;
  let lastProgressSaveTs = 0;
  let sleepMode = 'off';          // 'off' | 'episode' | number(minutes)
  let sleepEndMs = 0;
  let sleepIntervalId = null;
  let toastTimer = null;

  // Android async fetch bridge callbacks
  let bridgeReqCounter = 0;
  const bridgeCallbacks = new Map();
  window.__onAndroidFetchResult = (reqId, ok, bodyOrError) => {
    const cb = bridgeCallbacks.get(reqId);
    if (!cb) return;
    bridgeCallbacks.delete(reqId);
    if (ok) cb.resolve(bodyOrError);
    else cb.reject(new Error(bodyOrError || 'Fetch failed'));
  };

  function androidFetchText(url) {
    return new Promise((resolve, reject) => {
      if (!window.AndroidBridge || typeof window.AndroidBridge.fetchUrlAsync !== 'function') {
        reject(new Error('No AndroidBridge fetch'));
        return;
      }
      const reqId = `req_${++bridgeReqCounter}_${Date.now()}`;
      bridgeCallbacks.set(reqId, { resolve, reject });
      window.AndroidBridge.fetchUrlAsync(url, reqId);
    });
  }

  // ========== DOM References ==========
  const $ = (id) => document.getElementById(id);
  const el = {
    viewHome: $('view-home'),
    viewDetail: $('view-detail'),
    brandHome: $('brand-home'),
    btnRefreshAll: $('btn-refresh-all'),
    continueCard: $('continue-card'),
    continueArt: $('continue-art'),
    continueShow: $('continue-show'),
    continueTitle: $('continue-title'),
    continueProgressText: $('continue-progress-text'),
    continueProgressFill: $('continue-progress-fill'),
    btnContinuePlay: $('btn-continue-play'),
    homeUpdateSummary: $('home-update-summary'),
    homeSyncTime: $('home-sync-time'),
    podcastGrid: $('podcast-grid'),
    linkFamilyHub: $('link-family-hub'),

    btnBackHome: $('btn-back-home'),
    btnRefreshShow: $('btn-refresh-show'),
    linkExternalShow: $('link-external-show'),
    detailArt: $('detail-art'),
    detailCategory: $('detail-category'),
    detailCountPill: $('detail-count-pill'),
    detailPlayedPill: $('detail-played-pill'),
    detailName: $('detail-name'),
    detailDesc: $('detail-desc'),
    btnPlayPrimary: $('btn-play-primary'),
    btnPlayPrimaryLabel: $('btn-play-primary-label'),
    tabAll: $('tab-all'),
    tabUnplayed: $('tab-unplayed'),
    tabPlayed: $('tab-played'),
    btnSortToggle: $('btn-sort-toggle'),
    sortLabel: $('sort-label'),
    episodeSearch: $('episode-search'),
    btnClearSearch: $('btn-clear-search'),
    episodeList: $('episode-list'),
    loadMoreWrap: $('load-more-wrap'),
    btnLoadMore: $('btn-load-more'),

    audio: $('audio-player'),
    miniPlayer: $('mini-player'),
    miniProgressFill: $('mini-progress-fill'),
    btnOpenSheet: $('btn-open-sheet'),
    miniArt: $('mini-art'),
    miniTitle: $('mini-title'),
    miniSub: $('mini-sub'),
    miniBack15: $('mini-back15'),
    miniPlayPause: $('mini-play-pause'),
    miniIconPlay: $('mini-icon-play'),
    miniIconPause: $('mini-icon-pause'),
    miniExpandBtn: $('mini-expand-btn'),

    playerSheet: $('player-sheet'),
    sheetBackdrop: $('sheet-backdrop'),
    btnCloseSheet: $('btn-close-sheet'),
    btnSheetMarkPlayed: $('btn-sheet-mark-played'),
    sheetMarkLabel: $('sheet-mark-label'),
    sheetArt: $('sheet-art'),
    sheetStatusPill: $('sheet-status-pill'),
    sheetShowName: $('sheet-show-name'),
    sheetEpTitle: $('sheet-ep-title'),
    sheetEpDate: $('sheet-ep-date'),
    seekSlider: $('seek-slider'),
    timeCurrent: $('time-current'),
    timeTotal: $('time-total'),
    btnPrevEp: $('btn-prev-ep'),
    btnRewind15: $('btn-rewind-15'),
    btnSheetPlay: $('btn-sheet-play'),
    sheetIconPlay: $('sheet-icon-play'),
    sheetIconPause: $('sheet-icon-pause'),
    btnForward30: $('btn-forward-30'),
    btnNextEp: $('btn-next-ep'),
    speedGroup: $('speed-group'),
    sleepGroup: $('sleep-group'),
    sleepCountdown: $('sleep-countdown'),
    playerErrorBox: $('player-error-box'),
    playerErrorText: $('player-error-text'),
    btnRetryAudio: $('btn-retry-audio'),
    linkErrorExternal: $('link-error-external'),

    toast: $('toast')
  };

  // ========== Utilities ==========
  function showToast(msg, duration = 2800) {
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

  function formatDateZh(isoOrYmd) {
    if (!isoOrYmd) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoOrYmd);
    if (!m) return isoOrYmd;
    return `${m[1]}年${parseInt(m[2], 10)}月${parseInt(m[3], 10)}日`;
  }

  function formatShortDate(isoOrYmd) {
    if (!isoOrYmd) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoOrYmd);
    if (!m) return isoOrYmd;
    return `${m[1]}/${m[2]}/${m[3]}`;
  }

  function formatDurationLabel(sec, fallbackText) {
    if (!sec || sec <= 0) return fallbackText || '';
    const mins = Math.round(sec / 60);
    if (mins >= 60) {
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      return m > 0 ? `${h}小時${m}分` : `${h}小時`;
    }
    return mins > 0 ? `${mins} 分鐘` : `${sec} 秒`;
  }

  function formatClock(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function makeFallbackCover(name, color = '#B84726') {
    const ch = (name || '台').replace(/^【/, '').trim().charAt(0) || '台';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" rx="28" fill="${color}"/><text x="100" y="122" text-anchor="middle" fill="#FFFDF9" font-size="88" font-family="serif" font-weight="700">${ch}</text></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
  }

  function setImageWithFallback(imgEl, url, name, color) {
    const fallback = makeFallbackCover(name, color);
    imgEl.onerror = () => {
      imgEl.onerror = null;
      imgEl.src = fallback;
    };
    imgEl.src = url || fallback;
  }

  function formatSyncTime(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      const mm = d.getMonth() + 1;
      const dd = d.getDate();
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      return `清單更新：${mm}/${dd} ${hh}:${mi}`;
    } catch {
      return '';
    }
  }

  function getPodcastById(pid) {
    return catalog?.podcasts?.find((p) => p.id === pid) || null;
  }

  // ========== Update Status Calculation ==========
  function getUpdateStatus(podcast) {
    const seenTs = state.seen[podcast.id] || 0;
    const latestTs = podcast.latestPubTs || 0;
    const latestEpPlayed = podcast.latestEpisodeId ? Boolean(state.played[podcast.latestEpisodeId]?.done) : false;

    // If user visited this show before and newer episodes arrived since then
    if (seenTs > 0 && latestTs > seenTs) {
      let newCount = 0;
      const cachedEps = episodesCache.get(podcast.id);
      if (cachedEps) {
        newCount = cachedEps.filter((ep) => ep.pubTs > seenTs && !state.played[ep.id]?.done).length;
      } else {
        const timestamps = podcast.recentPubTimestamps || [];
        newCount = timestamps.filter((ts) => ts > seenTs).length;
      }
      if (newCount > 0) {
        return {
          type: 'new',
          count: newCount,
          label: newCount >= 10 ? '有 10+ 集新更新' : `有 ${newCount} 集新更新`
        };
      }
    }

    // First-time visit highlight: show updated within last 14 days and latest not yet played
    const nowSec = Math.floor(Date.now() / 1000);
    if (seenTs === 0 && latestTs > 0 && !latestEpPlayed) {
      const ageDays = (nowSec - latestTs) / 86400;
      if (ageDays <= RECENT_DAYS_WINDOW) {
        return {
          type: 'recent',
          count: 1,
          label: ageDays <= 3 ? '剛更新新集數' : '近期有新集'
        };
      }
    }

    return { type: 'none', count: 0, label: '' };
  }

  function countPlayedForPodcast(podcastId) {
    const cachedEps = episodesCache.get(podcastId);
    if (cachedEps) {
      return cachedEps.reduce((acc, ep) => acc + (state.played[ep.id]?.done ? 1 : 0), 0);
    }
    const prefix = `${podcastId}_`;
    let count = 0;
    for (const [epId, rec] of Object.entries(state.played)) {
      if (rec?.done && (rec.podcastId === podcastId || epId.startsWith(prefix))) {
        count++;
      }
    }
    return count;
  }

  // ========== RSS XML Parsing (for live refresh on Android APK) ==========
  function parseDurationStr(raw) {
    if (!raw) return { sec: 0, text: '' };
    const val = raw.trim();
    let secs = 0;
    if (val.includes(':')) {
      const parts = val.split(':').map((x) => parseInt(x, 10) || 0);
      if (parts.length === 3) secs = parts[0] * 3600 + parts[1] * 60 + parts[2];
      else if (parts.length === 2) secs = parts[0] * 60 + parts[1];
      else if (parts.length === 1) secs = parts[0];
    } else {
      secs = Math.floor(parseFloat(val) || 0);
    }
    if (secs <= 0) return { sec: 0, text: '' };
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return {
      sec: secs,
      text: h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
    };
  }

  function stripHtml(raw, maxLen = 200) {
    if (!raw) return '';
    const tmp = document.createElement('div');
    tmp.innerHTML = raw;
    const text = (tmp.textContent || tmp.innerText || '').replace(/\s+/g, ' ').trim();
    return text.length > maxLen ? `${text.slice(0, maxLen - 1).trim()}…` : text;
  }

  function parseRssXmlForPodcast(podcast, xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');
    if (doc.querySelector('parsererror')) {
      throw new Error('XML parse error');
    }
    const items = Array.from(doc.querySelectorAll('channel > item'));
    const episodes = [];
    const seen = new Set();

    for (const item of items) {
      const enc = item.querySelector('enclosure');
      const audioUrl = enc?.getAttribute('url')?.trim() || '';
      if (!audioUrl) continue;

      const title = stripHtml(item.querySelector('title')?.textContent || '', 160) || '未命名單集';
      const guid = (item.querySelector('guid')?.textContent || '').trim();
      const pubRaw = item.querySelector('pubDate')?.textContent || '';
      const pubDateObj = pubRaw ? new Date(pubRaw) : null;
      const validDate = pubDateObj && !Number.isNaN(pubDateObj.getTime());
      const pubTs = validDate ? Math.floor(pubDateObj.getTime() / 1000) : 0;
      const pubDate = validDate ? pubDateObj.toISOString().slice(0, 10) : '';

      const durNode = item.getElementsByTagNameNS('http://www.itunes.com/dtds/podcast-1.0.dtd', 'duration')[0]
        || item.querySelector('duration');
      const dur = parseDurationStr(durNode?.textContent || '');

      const sumNode = item.getElementsByTagNameNS('http://www.itunes.com/dtds/podcast-1.0.dtd', 'summary')[0]
        || item.querySelector('description');
      const summary = stripHtml(sumNode?.textContent || '', 200);

      const id = makeEpisodeId(podcast.id, guid, audioUrl, title);
      if (seen.has(id)) continue;
      seen.add(id);

      episodes.push({
        id,
        title,
        audioUrl,
        pubTs,
        pubDate,
        durationSec: dur.sec,
        durationText: dur.text,
        summary
      });
    }

    episodes.sort((a, b) => b.pubTs - a.pubTs);
    const total = episodes.length;
    episodes.forEach((ep, i) => { ep.seq = total - i; });

    const latest = episodes[0] || null;
    const updatedMeta = {
      ...podcast,
      episodeCount: total,
      latestEpisodeId: latest ? latest.id : podcast.latestEpisodeId,
      latestEpisodeTitle: latest ? latest.title : podcast.latestEpisodeTitle,
      latestPubTs: latest ? latest.pubTs : podcast.latestPubTs,
      latestPubDate: latest ? latest.pubDate : podcast.latestPubDate,
      recentPubTimestamps: episodes.slice(0, 10).map((e) => e.pubTs).filter((t) => t > 0)
    };
    return { meta: updatedMeta, episodes };
  }

  // ========== Data Loading & Refreshing ==========
  async function fetchJson(url, noStore = false) {
    const sep = url.includes('?') ? '&' : '?';
    const finalUrl = noStore ? `${url}${sep}t=${Date.now()}` : url;
    const res = await fetch(finalUrl, noStore ? { cache: 'no-store' } : {});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function loadInitialCatalog() {
    try {
      // Load local/same-origin index.json first for instant paint
      catalog = await fetchJson('./data/index.json', !isAndroidApp);
      renderHome();

      // If running inside Android APK, silently check GitHub Pages index.json for newer builds
      if (isAndroidApp) {
        try {
          const remoteText = await androidFetchText(`${REMOTE_DATA_BASE}/index.json?t=${Date.now()}`);
          const remoteCatalog = JSON.parse(remoteText);
          if (remoteCatalog?.podcasts?.length && (remoteCatalog.fetchedTs || 0) > (catalog.fetchedTs || 0)) {
            catalog = remoteCatalog;
            renderHome();
          }
        } catch {
          // Offline or unreachable: stay on bundled catalog smoothly
        }
      }
    } catch (err) {
      el.homeUpdateSummary.textContent = '無法載入節目清單，請檢查網路後重試。';
      console.error(err);
    }
  }

  async function loadEpisodesForPodcast(podcastId, forceNetwork = false) {
    if (!forceNetwork && episodesCache.has(podcastId)) {
      return episodesCache.get(podcastId);
    }
    const podcast = getPodcastById(podcastId);
    if (!podcast) return [];

    // If Android APK and forceNetwork, fetch official RSS directly (100% real-time, no CORS!)
    if (isAndroidApp && forceNetwork && podcast.rssUrl) {
      const rssCandidates = [podcast.rssUrl, podcast.fallbackRssUrl].filter(Boolean);
      for (const rss of rssCandidates) {
        try {
          const xmlText = await androidFetchText(rss);
          const { meta, episodes } = parseRssXmlForPodcast(podcast, xmlText);
          if (episodes.length > 0) {
            episodesCache.set(podcastId, episodes);
            const idx = catalog.podcasts.findIndex((p) => p.id === podcastId);
            if (idx >= 0) catalog.podcasts[idx] = meta;
            catalog.fetchedAt = new Date().toISOString();
            return episodes;
          }
        } catch {
          // Fallback below
        }
      }
    }

    // Try remote GitHub Pages JSON on Android if forceNetwork, else local/same-origin JSON
    if (isAndroidApp) {
      try {
        const remoteText = await androidFetchText(`${REMOTE_DATA_BASE}/episodes/${podcastId}.json?t=${Date.now()}`);
        const remoteData = JSON.parse(remoteText);
        if (Array.isArray(remoteData.episodes) && remoteData.episodes.length) {
          episodesCache.set(podcastId, remoteData.episodes);
          return remoteData.episodes;
        }
      } catch {
        // Fallback to local bundled JSON
      }
    }

    const data = await fetchJson(`./data/episodes/${podcastId}.json`, forceNetwork);
    const eps = Array.isArray(data.episodes) ? data.episodes : [];
    episodesCache.set(podcastId, eps);
    return eps;
  }

  async function refreshAllPodcasts() {
    el.btnRefreshAll.classList.add('spinning');
    el.btnRefreshAll.disabled = true;
    showToast('正在檢查 8 檔節目有沒有新集數…', 4000);

    let newlyDiscoveredShows = 0;
    const prevLatestById = {};
    (catalog?.podcasts || []).forEach((p) => { prevLatestById[p.id] = p.latestPubTs || 0; });

    try {
      if (isAndroidApp && catalog?.podcasts?.length) {
        // Real-time direct RSS check for all 8 shows via Android native HTTP!
        let okCount = 0;
        await Promise.all(
          catalog.podcasts.map(async (podcast) => {
            const urls = [podcast.rssUrl, podcast.fallbackRssUrl].filter(Boolean);
            for (const rss of urls) {
              try {
                const xmlText = await androidFetchText(rss);
                const { meta, episodes } = parseRssXmlForPodcast(podcast, xmlText);
                if (episodes.length > 0) {
                  episodesCache.set(podcast.id, episodes);
                  const idx = catalog.podcasts.findIndex((p) => p.id === podcast.id);
                  if (idx >= 0) catalog.podcasts[idx] = meta;
                  if (meta.latestPubTs > (prevLatestById[podcast.id] || 0)) newlyDiscoveredShows++;
                  okCount++;
                  break;
                }
              } catch {
                // try next url
              }
            }
          })
        );
        catalog.fetchedAt = new Date().toISOString();
        catalog.fetchedTs = Math.floor(Date.now() / 1000);
        if (okCount === 0) throw new Error('無法連線取得最新集數');
      } else {
        // Web PWA: re-fetch latest GitHub Pages catalog (updated every 6 hours by GitHub Actions)
        const fresh = await fetchJson('./data/index.json', true);
        if (fresh?.podcasts?.length) {
          fresh.podcasts.forEach((p) => {
            if ((p.latestPubTs || 0) > (prevLatestById[p.id] || 0)) newlyDiscoveredShows++;
          });
          catalog = fresh;
          episodesCache.clear();
        }
      }

      renderHome();
      if (currentView === 'detail' && activePodcastId) {
        await openPodcastDetail(activePodcastId, { keepScroll: true, forceReload: false });
      }

      const showsWithUpdates = (catalog?.podcasts || []).filter((p) => getUpdateStatus(p).type !== 'none').length;
      if (newlyDiscoveredShows > 0) {
        showToast(`太好了！發現 ${newlyDiscoveredShows} 檔節目剛上架新集數`);
      } else if (showsWithUpdates > 0) {
        showToast(`已完成更新，目前有 ${showsWithUpdates} 檔節目有未看新集數`);
      } else {
        showToast('已經是最新集數囉！');
      }
    } catch {
      showToast('目前無法連線更新，已顯示現有節目清單');
    } finally {
      el.btnRefreshAll.classList.remove('spinning');
      el.btnRefreshAll.disabled = false;
    }
  }

  // ========== Rendering: Home View ==========
  function renderContinueBanner() {
    const lp = state.lastPlayed;
    if (!lp || !lp.audioUrl) {
      el.continueCard.classList.add('hidden');
      return;
    }
    const rec = state.played[lp.episodeId] || {};
    const podcast = getPodcastById(lp.podcastId);
    const artUrl = podcast?.artworkUrl || lp.artworkUrl;

    setImageWithFallback(el.continueArt, artUrl, lp.podcastName, podcast?.accentColor);
    el.continueShow.textContent = lp.podcastName || podcast?.name || '';
    el.continueTitle.textContent = lp.title || '';

    const dur = rec.dur || lp.durationSec || 0;
    const pos = rec.pos || 0;
    if (rec.done) {
      el.continueProgressText.textContent = '✓ 這集已聽完，可點此重聽或進節目選下一集';
      el.continueProgressFill.style.width = '100%';
    } else if (dur > 0 && pos > 5) {
      const pct = Math.min(100, Math.round((pos / dur) * 100));
      el.continueProgressText.textContent = `已聽到 ${formatClock(pos)} / ${formatClock(dur)}`;
      el.continueProgressFill.style.width = `${pct}%`;
    } else {
      el.continueProgressText.textContent = lp.pubDate ? `發佈日期：${formatDateZh(lp.pubDate)}` : '點擊立即收聽';
      el.continueProgressFill.style.width = '0%';
    }

    el.continueCard.classList.remove('hidden');
  }

  function renderHome() {
    renderContinueBanner();
    if (!catalog || !Array.isArray(catalog.podcasts)) return;

    let updatedShowCount = 0;
    let totalNewEps = 0;

    const cardsHtml = catalog.podcasts
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((p) => {
        const upd = getUpdateStatus(p);
        if (upd.type !== 'none') {
          updatedShowCount++;
          totalNewEps += upd.count;
        }
        const playedCount = countPlayedForPodcast(p.id);
        const totalCount = p.episodeCount || 0;
        const fallbackCover = makeFallbackCover(p.name, p.accentColor);

        let badgeHtml = '';
        if (upd.type === 'new') {
          badgeHtml = `<span class="update-badge is-new">● ${escapeHtml(upd.label)}</span>`;
        } else if (upd.type === 'recent') {
          badgeHtml = `<span class="update-badge is-recent">★ ${escapeHtml(upd.label)}</span>`;
        }

        const playedText = playedCount > 0
          ? `<span class="stat-played">✓ 已播 ${playedCount} 集</span>`
          : `<span>尚未收聽</span>`;

        const latestDateStr = p.latestPubDate ? `最新 ${formatShortDate(p.latestPubDate)}` : '';

        return `
          <button type="button" class="podcast-card ${upd.type === 'new' ? 'has-new' : ''}" data-podcast-id="${escapeHtml(p.id)}">
            <div class="card-top">
              <div class="card-cover-wrap">
                <img class="card-cover" src="${escapeHtml(p.artworkUrl || fallbackCover)}" alt="${escapeHtml(p.name)}" loading="lazy" onerror="this.onerror=null;this.src='${fallbackCover}'">
                <span class="card-order-num">${p.order}</span>
              </div>
              <div class="card-head">
                <div class="card-tags">
                  <span class="cat-pill">${escapeHtml(p.category)}</span>
                  ${badgeHtml}
                </div>
                <h2 class="card-title">${escapeHtml(p.name)}</h2>
              </div>
            </div>

            <p class="card-desc">${escapeHtml(p.description)}</p>

            ${p.latestEpisodeTitle ? `
              <div class="card-latest-box">
                <div class="card-latest-label">最新一集・${escapeHtml(formatDateZh(p.latestPubDate))}</div>
                <div class="card-latest-title">${escapeHtml(p.latestEpisodeTitle)}</div>
              </div>
            ` : ''}

            <div class="card-footer">
              <div class="card-stats">
                <span>共 ${totalCount} 集</span>
                <span>·</span>
                ${playedText}
                ${latestDateStr && !p.latestEpisodeTitle ? `<span>· ${escapeHtml(latestDateStr)}</span>` : ''}
              </div>
              <span class="card-enter-hint">選集聽 ›</span>
            </div>
          </button>
        `;
      })
      .join('');

    el.podcastGrid.innerHTML = cardsHtml;

    if (updatedShowCount > 0) {
      el.homeUpdateSummary.innerHTML = `共 ${catalog.podcasts.length} 檔精選節目・<strong>${updatedShowCount} 檔有新集數更新</strong>`;
    } else {
      el.homeUpdateSummary.textContent = `共 ${catalog.podcasts.length} 檔精選台語節目・皆已查看最新集數`;
    }
    el.homeSyncTime.textContent = formatSyncTime(catalog.fetchedAt);
  }

  // ========== Rendering: Podcast Detail & Episodes ==========
  function getFilteredSortedEpisodes(podcastId) {
    const all = episodesCache.get(podcastId) || [];
    const sortDir = state.sortByPodcast[podcastId] || 'newest';
    const q = activeSearch.trim().toLowerCase();

    let list = all.filter((ep) => {
      const done = Boolean(state.played[ep.id]?.done);
      if (activeFilter === 'played' && !done) return false;
      if (activeFilter === 'unplayed' && done) return false;
      if (q) {
        const hay = `${ep.title} ${ep.summary || ''} ${ep.pubDate || ''} 第${ep.seq}集`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sortDir === 'oldest') {
      list = list.slice().reverse();
    }
    return list;
  }

  function renderDetailHeader(podcast) {
    setImageWithFallback(el.detailArt, podcast.artworkUrl, podcast.name, podcast.accentColor);
    el.detailCategory.textContent = podcast.category;
    const allEps = episodesCache.get(podcast.id) || [];
    const total = allEps.length || podcast.episodeCount || 0;
    const playedCount = countPlayedForPodcast(podcast.id);

    el.detailCountPill.textContent = `共 ${total} 集`;
    el.detailPlayedPill.textContent = `已播 ${playedCount} 集`;
    el.detailName.textContent = podcast.name;
    el.detailDesc.textContent = podcast.description;
    el.linkExternalShow.href = podcast.webUrl || '#';

    // Tab counts
    el.tabAll.textContent = `全部 (${total})`;
    el.tabUnplayed.textContent = `未聽過 (${Math.max(0, total - playedCount)})`;
    el.tabPlayed.textContent = `已播過 (${playedCount})`;

    // Sort label
    const sortDir = state.sortByPodcast[podcast.id] || 'newest';
    el.sortLabel.textContent = sortDir === 'newest' ? '最新優先 ↓' : '從第1集聽 ↑';

    // Primary play button: resume last unfinished episode in this show, or play newest unplayed
    const inProgress = allEps.find((ep) => {
      const r = state.played[ep.id];
      return r && !r.done && r.pos > 10;
    });
    if (inProgress) {
      el.btnPlayPrimaryLabel.textContent = `繼續聽上次進度（第 ${inProgress.seq} 集）`;
    } else {
      const firstUnplayed = allEps.find((ep) => !state.played[ep.id]?.done) || allEps[0];
      if (firstUnplayed) {
        el.btnPlayPrimaryLabel.textContent = sortDir === 'oldest'
          ? `開始聽第 ${firstUnplayed.seq} 集`
          : `播放最新未聽集數`;
      } else {
        el.btnPlayPrimaryLabel.textContent = '播放最新一集';
      }
    }
  }

  function renderEpisodeList(podcast) {
    const filtered = getFilteredSortedEpisodes(podcast.id);
    renderDetailHeader(podcast);

    if (filtered.length === 0) {
      el.episodeList.innerHTML = `<div class="empty-state">${
        activeSearch.trim()
          ? '找不到符合關鍵字的集數，試試看換個字詞搜尋。'
          : activeFilter === 'played'
            ? '這個節目還沒有已播過的紀錄，點選任一集開始收聽吧！'
            : '這個節目的集數都聽完囉！'
      }</div>`;
      el.loadMoreWrap.classList.add('hidden');
      return;
    }

    const visible = filtered.slice(0, activeLimit);
    const nowSec = Math.floor(Date.now() / 1000);
    const isPlayingId = currentTrack?.episode?.id || null;
    const audioIsPlaying = !el.audio.paused && !el.audio.ended;

    const html = visible
      .map((ep) => {
        const rec = state.played[ep.id] || {};
        const isDone = Boolean(rec.done);
        const isCurrent = isPlayingId === ep.id;
        const hasResume = !isDone && rec.pos > 10 && (rec.dur || ep.durationSec) > 0;
        const pct = hasResume ? Math.min(99, Math.round((rec.pos / (rec.dur || ep.durationSec)) * 100)) : 0;

        // Is episode newly added since last visit (or recent on first visit)?
        let isNewEp = false;
        if (!isDone && ep.pubTs > 0) {
          if (detailVisitBaselineTs > 0 && ep.pubTs > detailVisitBaselineTs) {
            isNewEp = true;
          } else if (detailVisitBaselineTs === 0 && (nowSec - ep.pubTs) / 86400 <= RECENT_DAYS_WINDOW) {
            isNewEp = true;
          }
        }

        const playIconSvg = isCurrent && audioIsPlaying
          ? `<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4.5" height="14" rx="1.5" fill="currentColor"/><rect x="13.5" y="5" width="4.5" height="14" rx="1.5" fill="currentColor"/></svg>`
          : `<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5.5v13l11-6.5z" fill="currentColor"/></svg>`;

        const badges = [];
        if (isCurrent) badges.push(`<span class="ep-badge-playing">${audioIsPlaying ? '正在播放' : '已暫停'}</span>`);
        if (isNewEp && !isCurrent) badges.push(`<span class="ep-badge-new">NEW 新上架</span>`);
        if (isDone) badges.push(`<span class="ep-badge-played">✓ 已播過</span>`);
        else if (hasResume) badges.push(`<span class="ep-badge-resume">聽到 ${formatClock(rec.pos)}</span>`);

        const durLabel = formatDurationLabel(ep.durationSec, ep.durationText);

        return `
          <article class="episode-card ${isCurrent ? 'is-playing' : ''} ${isDone ? 'is-played' : ''}" data-ep-id="${escapeHtml(ep.id)}">
            <button type="button" class="ep-play-btn" data-action="play" data-ep-id="${escapeHtml(ep.id)}" aria-label="${isCurrent && audioIsPlaying ? '暫停播放' : '播放此集'}">
              ${playIconSvg}
            </button>
            <div class="ep-content">
              <div class="ep-meta-row">
                <span class="ep-seq">第 ${ep.seq} 集</span>
                ${ep.pubDate ? `<span>${escapeHtml(formatDateZh(ep.pubDate))}</span>` : ''}
                ${durLabel ? `<span>· ${escapeHtml(durLabel)}</span>` : ''}
                ${badges.join('')}
              </div>
              <button type="button" class="ep-title-btn" data-action="play" data-ep-id="${escapeHtml(ep.id)}">
                ${escapeHtml(ep.title)}
              </button>
              ${ep.summary ? `<p class="ep-summary">${escapeHtml(ep.summary)}</p>` : ''}
              ${hasResume ? `<div class="ep-resume-bar"><div class="ep-resume-fill" style="width:${pct}%"></div></div>` : ''}
              <div class="ep-actions-row">
                <button type="button" class="ep-toggle-played-btn ${isDone ? 'is-done' : ''}" data-action="toggle-played" data-ep-id="${escapeHtml(ep.id)}">
                  ${isDone ? '✓ 已播過（點此重設）' : '標記為已播過'}
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    el.episodeList.innerHTML = html;

    if (filtered.length > activeLimit) {
      const remain = filtered.length - activeLimit;
      el.btnLoadMore.textContent = `顯示更多集數（還有 ${remain} 集）`;
      el.loadMoreWrap.classList.remove('hidden');
    } else {
      el.loadMoreWrap.classList.add('hidden');
    }
  }

  async function openPodcastDetail(podcastId, opts = {}) {
    const podcast = getPodcastById(podcastId);
    if (!podcast) return;

    activePodcastId = podcastId;
    currentView = 'detail';
    if (!opts.keepScroll) {
      activeFilter = 'all';
      activeSearch = '';
      activeLimit = PAGE_SIZE;
      el.episodeSearch.value = '';
      el.btnClearSearch.classList.add('hidden');
      detailVisitBaselineTs = state.seen[podcastId] || 0;
      updateFilterTabUI();
    }

    el.viewHome.classList.remove('active');
    el.viewDetail.classList.add('active');
    if (!opts.keepScroll) window.scrollTo({ top: 0, behavior: 'instant' });

    renderDetailHeader(podcast);
    el.episodeList.innerHTML = '<div class="empty-state">正在載入集數清單，請稍候…</div>';
    el.loadMoreWrap.classList.add('hidden');

    try {
      await loadEpisodesForPodcast(podcastId, Boolean(opts.forceReload));
      if (activePodcastId === podcastId && currentView === 'detail') {
        const refreshed = getPodcastById(podcastId) || podcast;
        renderEpisodeList(refreshed);
      }
    } catch {
      el.episodeList.innerHTML = '<div class="empty-state">暫時無法載入集數，請點右上角「更新集數」再試一次。</div>';
    }
  }

  function markPodcastSeen(podcastId) {
    const podcast = getPodcastById(podcastId);
    if (!podcast || !podcast.latestPubTs) return;
    if ((state.seen[podcastId] || 0) < podcast.latestPubTs) {
      state.seen[podcastId] = podcast.latestPubTs;
      saveState();
    }
  }

  function goHome() {
    if (activePodcastId) {
      markPodcastSeen(activePodcastId);
    }
    currentView = 'home';
    activePodcastId = null;
    el.viewDetail.classList.remove('active');
    el.viewHome.classList.add('active');
    renderHome();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function updateFilterTabUI() {
    [el.tabAll, el.tabUnplayed, el.tabPlayed].forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.filter === activeFilter);
    });
  }

  // ========== Audio Playback & State Sync ==========
  function notifyAndroidPlayback(isPlaying) {
    if (!window.AndroidBridge) return;
    const podcast = getPodcastById(currentTrack?.podcastId);
    const title = currentTrack?.episode?.title || '台語好聲電台';
    const show = podcast?.name || '台語好聲電台';
    const artwork = podcast?.artworkUrl || '';
    const posMs = Math.max(0, Math.floor((el.audio.currentTime || 0) * 1000));
    const durSec = Number.isFinite(el.audio.duration) && el.audio.duration > 0
      ? el.audio.duration
      : (currentTrack?.episode?.durationSec || 0);
    const durMs = Math.max(0, Math.floor(durSec * 1000));
    const rate = Number(el.audio.playbackRate || state.playbackRate || 1);

    try {
      if (typeof window.AndroidBridge.updateMediaState === 'function') {
        window.AndroidBridge.updateMediaState(
          Boolean(isPlaying),
          title,
          show,
          artwork,
          posMs,
          durMs,
          rate
        );
      } else if (typeof window.AndroidBridge.onPlaybackStateChanged === 'function') {
        window.AndroidBridge.onPlaybackStateChanged(Boolean(isPlaying), title, show);
      }
    } catch {
      // ignore
    }
  }

  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !currentTrack) return;
    const podcast = getPodcastById(currentTrack.podcastId);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.episode.title,
        artist: podcast?.name || '台語好聲電台',
        album: podcast?.category || '台語 Podcast',
        artwork: podcast?.artworkUrl ? [{ src: podcast.artworkUrl, sizes: '512x512', type: 'image/jpeg' }] : []
      });
      navigator.mediaSession.setActionHandler('play', () => el.audio.play());
      navigator.mediaSession.setActionHandler('pause', () => el.audio.pause());
      navigator.mediaSession.setActionHandler('seekbackward', () => seekBy(-15));
      navigator.mediaSession.setActionHandler('seekforward', () => seekBy(30));
      navigator.mediaSession.setActionHandler('previoustrack', () => playAdjacentEpisode(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => playAdjacentEpisode(1));
    } catch {
      // Some browsers restrict certain handlers
    }
  }

  function syncPlayerIcons() {
    const playing = !el.audio.paused && !el.audio.ended;
    el.miniIconPlay.classList.toggle('hidden', playing);
    el.miniIconPause.classList.toggle('hidden', !playing);
    el.sheetIconPlay.classList.toggle('hidden', playing);
    el.sheetIconPause.classList.toggle('hidden', !playing);

    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
      } catch {}
    }

    if (currentView === 'detail' && activePodcastId) {
      const p = getPodcastById(activePodcastId);
      if (p) renderEpisodeList(p);
    }
  }

  function syncSheetPlayedButton() {
    if (!currentTrack) return;
    const done = Boolean(state.played[currentTrack.episode.id]?.done);
    el.sheetMarkLabel.textContent = done ? '✓ 已播過' : '標記已播過';
  }

  function updateTimeDisplay() {
    const cur = el.audio.currentTime || 0;
    const dur = Number.isFinite(el.audio.duration) && el.audio.duration > 0
      ? el.audio.duration
      : (currentTrack?.episode?.durationSec || 0);

    el.timeCurrent.textContent = formatClock(cur);
    el.timeTotal.textContent = dur > 0 ? formatClock(dur) : '--:--';

    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    el.miniProgressFill.style.width = `${pct}%`;
    if (!isSeeking) {
      el.seekSlider.value = String(Math.round(pct * 10));
    }
  }

  function savePlaybackProgress(forceDone = false) {
    if (!currentTrack) return;
    const ep = currentTrack.episode;
    const cur = el.audio.currentTime || 0;
    const dur = Number.isFinite(el.audio.duration) && el.audio.duration > 0
      ? el.audio.duration
      : (ep.durationSec || 0);

    const prev = state.played[ep.id] || {};
    let isDone = Boolean(prev.done) || forceDone;

    // Auto-mark as played when >= 92% listened or <= 25s remaining on a 2+ min episode
    if (!isDone && dur > 30) {
      if (cur / dur >= 0.92 || (dur > 120 && dur - cur <= 25)) {
        isDone = true;
        showToast('已自動幫您記錄「已播過」✓');
      }
    }

    state.played[ep.id] = {
      done: isDone,
      pos: isDone ? 0 : Math.floor(cur),
      dur: Math.floor(dur),
      podcastId: currentTrack.podcastId,
      updatedAt: Date.now()
    };

    const podcast = getPodcastById(currentTrack.podcastId);
    state.lastPlayed = {
      podcastId: currentTrack.podcastId,
      episodeId: ep.id,
      title: ep.title,
      podcastName: podcast?.name || '',
      artworkUrl: podcast?.artworkUrl || '',
      audioUrl: ep.audioUrl,
      pubDate: ep.pubDate || '',
      durationSec: Math.floor(dur || ep.durationSec || 0)
    };

    saveState();
    syncSheetPlayedButton();
    if (currentView === 'home') renderContinueBanner();
  }

  function playEpisode(podcastId, episode, openSheet = false) {
    if (!episode || !episode.audioUrl) {
      showToast('這集沒有可播放的聲音網址');
      return;
    }

    // If tapping the exact same episode that is currently loaded, toggle play/pause
    if (currentTrack && currentTrack.episode.id === episode.id) {
      if (el.audio.paused) {
        el.audio.play().catch(() => {});
      } else {
        el.audio.pause();
      }
      if (openSheet) openPlayerSheet();
      return;
    }

    // Save previous track's progress before switching
    if (currentTrack) savePlaybackProgress(false);

    const podcast = getPodcastById(podcastId);
    currentTrack = { podcastId, episode };

    // Mark show as seen when user starts listening
    markPodcastSeen(podcastId);

    // Prepare resume position if previously paused mid-way
    const prevRec = state.played[episode.id];
    pendingSeekSec = prevRec && !prevRec.done && prevRec.pos > 5 ? prevRec.pos : 0;

    // Update UI immediately
    document.body.classList.add('has-player');
    el.miniPlayer.classList.remove('hidden');
    el.playerErrorBox.classList.add('hidden');
    el.sheetStatusPill.textContent = '正在載入聲音…';
    el.sheetStatusPill.classList.remove('hidden');

    setImageWithFallback(el.miniArt, podcast?.artworkUrl, podcast?.name, podcast?.accentColor);
    el.miniTitle.textContent = episode.title;
    el.miniSub.textContent = podcast?.name || '台語好聲電台';

    setImageWithFallback(el.sheetArt, podcast?.artworkUrl, podcast?.name, podcast?.accentColor);
    el.sheetShowName.textContent = podcast?.name || '';
    el.sheetEpTitle.textContent = episode.title;
    el.sheetEpDate.textContent = [
      episode.pubDate ? formatDateZh(episode.pubDate) : '',
      formatDurationLabel(episode.durationSec, episode.durationText)
    ].filter(Boolean).join(' · ');
    el.linkErrorExternal.href = podcast?.webUrl || '#';

    syncSheetPlayedButton();

    el.audio.src = episode.audioUrl;
    el.audio.playbackRate = state.playbackRate || 1;
    el.audio.load();
    el.audio.play().then(() => {
      el.sheetStatusPill.classList.add('hidden');
      savePlaybackProgress(false);
      updateMediaSession();
      notifyAndroidPlayback(true);
      syncPlayerIcons();
    }).catch(() => {
      el.sheetStatusPill.textContent = '請點播放按鈕開始收聽';
      syncPlayerIcons();
    });

    if (openSheet) openPlayerSheet();
  }

  function seekBy(deltaSec) {
    if (!currentTrack || !Number.isFinite(el.audio.currentTime)) return;
    const dur = Number.isFinite(el.audio.duration) ? el.audio.duration : (el.audio.currentTime + 60);
    el.audio.currentTime = Math.max(0, Math.min(dur, el.audio.currentTime + deltaSec));
    updateTimeDisplay();
    savePlaybackProgress(false);
    notifyAndroidPlayback(!el.audio.paused && !el.audio.ended);
  }

  async function playAdjacentEpisode(step) {
    if (!currentTrack) return;
    if (!episodesCache.has(currentTrack.podcastId)) {
      try {
        await loadEpisodesForPodcast(currentTrack.podcastId, false);
      } catch {
        return;
      }
    }
    const list = getFilteredSortedEpisodes(currentTrack.podcastId);
    const all = list.length ? list : (episodesCache.get(currentTrack.podcastId) || []);
    if (!all.length) return;
    const idx = all.findIndex((e) => e.id === currentTrack.episode.id);
    if (idx < 0) return;
    const target = all[idx + step];
    if (!target) {
      showToast(step > 0 ? '已經是最後一集囉' : '已經是第一集囉');
      return;
    }
    playEpisode(currentTrack.podcastId, target, false);
  }

  function toggleEpisodePlayed(podcastId, episodeId) {
    const prev = state.played[episodeId] || {};
    const nextDone = !prev.done;
    state.played[episodeId] = {
      ...prev,
      done: nextDone,
      pos: nextDone ? 0 : (prev.pos || 0),
      podcastId,
      updatedAt: Date.now()
    };
    saveState();
    syncSheetPlayedButton();
    if (currentView === 'detail' && activePodcastId === podcastId) {
      const p = getPodcastById(podcastId);
      if (p) renderEpisodeList(p);
    }
    if (currentView === 'home') renderHome();
    showToast(nextDone ? '已標記為「已播過」✓' : '已改回「未聽過」');
  }

  // ========== Player Sheet Open/Close ==========
  function openPlayerSheet() {
    if (!currentTrack) return;
    el.playerSheet.classList.remove('hidden');
    document.body.classList.add('sheet-open');
    updateTimeDisplay();
    syncSheetPlayedButton();
  }

  function closePlayerSheet() {
    el.playerSheet.classList.add('hidden');
    document.body.classList.remove('sheet-open');
  }

  // ========== Sleep Timer ==========
  function clearSleepTimerUi() {
    clearInterval(sleepIntervalId);
    sleepIntervalId = null;
    sleepMode = 'off';
    sleepEndMs = 0;
    el.sleepCountdown.textContent = '';
    Array.from(el.sleepGroup.querySelectorAll('.pill-opt')).forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sleep === 'off');
    });
  }

  function setSleepTimer(mode) {
    clearInterval(sleepIntervalId);
    sleepIntervalId = null;
    sleepMode = mode;
    sleepEndMs = 0;

    Array.from(el.sleepGroup.querySelectorAll('.pill-opt')).forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sleep === String(mode));
    });

    const syncNativeTimer = (mins) => {
      if (isAndroidApp && window.AndroidBridge && typeof window.AndroidBridge.setSleepTimer === 'function') {
        try { window.AndroidBridge.setSleepTimer(mins); } catch {}
      }
    };

    if (mode === 'off') {
      el.sleepCountdown.textContent = '';
      syncNativeTimer(0);
      return;
    }

    if (mode === 'episode') {
      el.sleepCountdown.textContent = '（播完這集自動停）';
      syncNativeTimer(0);
      showToast('已設定：播完這集後自動停止');
      return;
    }

    const mins = parseInt(mode, 10);
    if (!mins) return;
    sleepEndMs = Date.now() + mins * 60 * 1000;
    // Schedule native Android service timer so playback stops accurately even with screen off
    syncNativeTimer(mins);

    const tick = () => {
      const remMs = sleepEndMs - Date.now();
      if (remMs <= 0) {
        clearSleepTimerUi();
        if (!isAndroidApp) {
          el.audio.pause();
          showToast('定時時間到，已為您暫停播放，晚安！', 4000);
        }
        return;
      }
      const remMin = Math.ceil(remMs / 60000);
      el.sleepCountdown.textContent = `（剩約 ${remMin} 分鐘）`;
    };
    tick();
    sleepIntervalId = setInterval(tick, 10000);
    showToast(`已設定 ${mins} 分鐘後自動停止播放`);
  }

  // ========== Font Size & Playback Rate ==========
  function applyFontSize(size, announce = false) {
    const valid = ['normal', 'large', 'xlarge'].includes(size) ? size : 'normal';
    state.fontSize = valid;
    saveState();
    const root = document.documentElement;
    root.classList.remove('font-normal', 'font-large', 'font-xlarge');
    root.classList.add(`font-${valid}`);
    document.body.classList.remove('font-normal', 'font-large', 'font-xlarge');
    document.body.classList.add(`font-${valid}`);
    document.querySelectorAll('.font-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.size === valid);
    });
    if (announce) {
      const labels = { normal: '標準', large: '大字', xlarge: '特大' };
      showToast(`字體已切換為：${labels[valid]}`);
    }
  }

  function applyPlaybackRate(rate) {
    const num = Number(rate) || 1;
    state.playbackRate = num;
    saveState();
    el.audio.playbackRate = num;
    Array.from(el.speedGroup.querySelectorAll('.pill-opt')).forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.rate) === num);
    });
    if (currentTrack) {
      notifyAndroidPlayback(!el.audio.paused && !el.audio.ended);
    }
  }

  // ========== Event Listeners ==========
  function bindEvents() {
    // Font switcher
    document.querySelectorAll('.font-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyFontSize(btn.dataset.size, true));
    });

    // Brand click -> Home
    el.brandHome.addEventListener('click', () => {
      if (currentView !== 'home') goHome();
    });
    el.brandHome.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goHome(); }
    });

    // Global Refresh
    el.btnRefreshAll.addEventListener('click', refreshAllPodcasts);

    // Continue Listening Banner
    el.btnContinuePlay.addEventListener('click', async () => {
      const lp = state.lastPlayed;
      if (!lp) return;
      try {
        const eps = await loadEpisodesForPodcast(lp.podcastId, false);
        const found = eps.find((e) => e.id === lp.episodeId);
        if (found) {
          playEpisode(lp.podcastId, found, true);
          return;
        }
      } catch {}
      playEpisode(lp.podcastId, {
        id: lp.episodeId,
        title: lp.title,
        audioUrl: lp.audioUrl,
        pubDate: lp.pubDate,
        durationSec: lp.durationSec
      }, true);
    });

    // Podcast Card Click (event delegation)
    el.podcastGrid.addEventListener('click', (e) => {
      const card = e.target.closest('.podcast-card');
      if (!card) return;
      openPodcastDetail(card.dataset.podcastId);
    });

    // Back Home
    el.btnBackHome.addEventListener('click', goHome);

    // Refresh Single Show
    el.btnRefreshShow.addEventListener('click', async () => {
      if (!activePodcastId) return;
      el.btnRefreshShow.classList.add('spinning');
      el.btnRefreshShow.disabled = true;
      showToast('正在更新本節目集數…');
      try {
        await loadEpisodesForPodcast(activePodcastId, true);
        const p = getPodcastById(activePodcastId);
        if (p) renderEpisodeList(p);
        showToast('節目集數已更新！');
      } catch {
        showToast('更新失敗，請確認網路連線');
      } finally {
        el.btnRefreshShow.classList.remove('spinning');
        el.btnRefreshShow.disabled = false;
      }
    });

    // External link helper for Android WebView
    const handleExternalClick = (e) => {
      if (isAndroidApp && window.AndroidBridge && typeof window.AndroidBridge.openExternalUrl === 'function') {
        const href = e.currentTarget.href;
        if (href && href.startsWith('http')) {
          e.preventDefault();
          window.AndroidBridge.openExternalUrl(href);
        }
      }
    };
    el.linkExternalShow.addEventListener('click', handleExternalClick);
    el.linkErrorExternal.addEventListener('click', handleExternalClick);

    // Primary CTA on Detail Page
    el.btnPlayPrimary.addEventListener('click', () => {
      if (!activePodcastId) return;
      const all = episodesCache.get(activePodcastId) || [];
      if (!all.length) return;
      const inProgress = all.find((ep) => {
        const r = state.played[ep.id];
        return r && !r.done && r.pos > 10;
      });
      if (inProgress) {
        playEpisode(activePodcastId, inProgress, true);
        return;
      }
      const sortDir = state.sortByPodcast[activePodcastId] || 'newest';
      const ordered = sortDir === 'oldest' ? all.slice().reverse() : all;
      const target = ordered.find((ep) => !state.played[ep.id]?.done) || ordered[0];
      if (target) playEpisode(activePodcastId, target, true);
    });

    // Filter tabs
    [el.tabAll, el.tabUnplayed, el.tabPlayed].forEach((tab) => {
      tab.addEventListener('click', () => {
        activeFilter = tab.dataset.filter;
        activeLimit = PAGE_SIZE;
        updateFilterTabUI();
        const p = getPodcastById(activePodcastId);
        if (p) renderEpisodeList(p);
      });
    });

    // Sort toggle
    el.btnSortToggle.addEventListener('click', () => {
      if (!activePodcastId) return;
      const cur = state.sortByPodcast[activePodcastId] || 'newest';
      state.sortByPodcast[activePodcastId] = cur === 'newest' ? 'oldest' : 'newest';
      saveState();
      activeLimit = PAGE_SIZE;
      const p = getPodcastById(activePodcastId);
      if (p) renderEpisodeList(p);
    });

    // Search
    el.episodeSearch.addEventListener('input', () => {
      activeSearch = el.episodeSearch.value;
      activeLimit = PAGE_SIZE;
      el.btnClearSearch.classList.toggle('hidden', !activeSearch);
      const p = getPodcastById(activePodcastId);
      if (p) renderEpisodeList(p);
    });
    el.btnClearSearch.addEventListener('click', () => {
      el.episodeSearch.value = '';
      activeSearch = '';
      el.btnClearSearch.classList.add('hidden');
      const p = getPodcastById(activePodcastId);
      if (p) renderEpisodeList(p);
    });

    // Load more
    el.btnLoadMore.addEventListener('click', () => {
      activeLimit += PAGE_SIZE;
      const p = getPodcastById(activePodcastId);
      if (p) renderEpisodeList(p);
    });

    // Episode list delegation
    el.episodeList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn || !activePodcastId) return;
      const action = btn.dataset.action;
      const epId = btn.dataset.epId;
      if (action === 'toggle-played') {
        toggleEpisodePlayed(activePodcastId, epId);
      } else if (action === 'play') {
        const eps = episodesCache.get(activePodcastId) || [];
        const ep = eps.find((item) => item.id === epId);
        if (ep) playEpisode(activePodcastId, ep, false);
      }
    });

    // Mini player controls
    el.btnOpenSheet.addEventListener('click', openPlayerSheet);
    el.miniExpandBtn.addEventListener('click', openPlayerSheet);
    el.miniBack15.addEventListener('click', () => seekBy(-15));
    el.miniPlayPause.addEventListener('click', () => {
      if (!currentTrack) return;
      if (el.audio.paused) el.audio.play().catch(() => {});
      else el.audio.pause();
    });

    // Sheet controls
    el.btnCloseSheet.addEventListener('click', closePlayerSheet);
    el.sheetBackdrop.addEventListener('click', closePlayerSheet);
    el.btnSheetMarkPlayed.addEventListener('click', () => {
      if (currentTrack) toggleEpisodePlayed(currentTrack.podcastId, currentTrack.episode.id);
    });
    el.btnSheetPlay.addEventListener('click', () => {
      if (!currentTrack) return;
      if (el.audio.paused) el.audio.play().catch(() => {});
      else el.audio.pause();
    });
    el.btnRewind15.addEventListener('click', () => seekBy(-15));
    el.btnForward30.addEventListener('click', () => seekBy(30));
    el.btnPrevEp.addEventListener('click', () => playAdjacentEpisode(-1));
    el.btnNextEp.addEventListener('click', () => playAdjacentEpisode(1));

    // Speed buttons
    el.speedGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-opt');
      if (!btn) return;
      applyPlaybackRate(btn.dataset.rate);
      showToast(`語速已調整為 ${btn.textContent}`);
    });

    // Sleep timer buttons
    el.sleepGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-opt');
      if (!btn) return;
      setSleepTimer(btn.dataset.sleep);
    });

    // Scrubber
    el.seekSlider.addEventListener('input', () => {
      isSeeking = true;
      const dur = Number.isFinite(el.audio.duration) && el.audio.duration > 0
        ? el.audio.duration
        : (currentTrack?.episode?.durationSec || 0);
      const previewSec = (Number(el.seekSlider.value) / 1000) * dur;
      el.timeCurrent.textContent = formatClock(previewSec);
    });
    el.seekSlider.addEventListener('change', () => {
      const dur = Number.isFinite(el.audio.duration) && el.audio.duration > 0
        ? el.audio.duration
        : (currentTrack?.episode?.durationSec || 0);
      if (dur > 0) {
        el.audio.currentTime = (Number(el.seekSlider.value) / 1000) * dur;
        savePlaybackProgress(false);
        notifyAndroidPlayback(!el.audio.paused && !el.audio.ended);
      }
      isSeeking = false;
    });

    // Retry audio
    el.btnRetryAudio.addEventListener('click', () => {
      if (!currentTrack) return;
      el.playerErrorBox.classList.add('hidden');
      el.sheetStatusPill.textContent = '重新載入中…';
      el.sheetStatusPill.classList.remove('hidden');
      el.audio.load();
      el.audio.play().catch(() => {});
    });

    // Audio element events
    el.audio.addEventListener('loadedmetadata', () => {
      el.audio.playbackRate = state.playbackRate || 1;
      if (pendingSeekSec > 0 && Number.isFinite(el.audio.duration) && pendingSeekSec < el.audio.duration - 5) {
        el.audio.currentTime = pendingSeekSec;
      }
      pendingSeekSec = 0;
      updateTimeDisplay();
      notifyAndroidPlayback(!el.audio.paused && !el.audio.ended);
    });

    el.audio.addEventListener('waiting', () => {
      el.sheetStatusPill.textContent = '緩衝聲音中，請稍候…';
      el.sheetStatusPill.classList.remove('hidden');
    });

    el.audio.addEventListener('playing', () => {
      el.sheetStatusPill.classList.add('hidden');
      el.playerErrorBox.classList.add('hidden');
      notifyAndroidPlayback(true);
      syncPlayerIcons();
    });

    el.audio.addEventListener('pause', () => {
      savePlaybackProgress(false);
      notifyAndroidPlayback(false);
      syncPlayerIcons();
    });

    el.audio.addEventListener('timeupdate', () => {
      updateTimeDisplay();
      const now = Date.now();
      if (now - lastProgressSaveTs > 3500) {
        lastProgressSaveTs = now;
        savePlaybackProgress(false);
      }
    });

    el.audio.addEventListener('ended', () => {
      savePlaybackProgress(true);
      notifyAndroidPlayback(false);
      syncPlayerIcons();
      if (sleepMode === 'episode') {
        setSleepTimer('off');
        showToast('這集已播完，定時器已停止播放，晚安！', 4000);
        return;
      }
      showToast('這集已播完並記錄為「已播過」✓');
    });

    el.audio.addEventListener('error', () => {
      el.sheetStatusPill.classList.add('hidden');
      el.playerErrorBox.classList.remove('hidden');
      notifyAndroidPlayback(false);
      syncPlayerIcons();
    });

    // Persist progress before tab/app closes
    window.addEventListener('pagehide', () => savePlaybackProgress(false));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') savePlaybackProgress(false);
    });

    // Android hardware Back button handler
    window.onAndroidBack = () => {
      if (!el.playerSheet.classList.contains('hidden')) {
        closePlayerSheet();
        return 'handled';
      }
      if (currentView === 'detail') {
        goHome();
        return 'handled';
      }
      return 'exit';
    };

    // Android Quick Settings / Lock Screen / Bluetooth media controls
    window.__onAndroidMediaAction = (action, value) => {
      if (!currentTrack) return;
      switch (action) {
        case 'play':
          el.audio.play().catch(() => {});
          break;
        case 'pause':
          el.audio.pause();
          break;
        case 'toggle':
          if (el.audio.paused) el.audio.play().catch(() => {});
          else el.audio.pause();
          break;
        case 'prev':
          playAdjacentEpisode(-1);
          break;
        case 'next':
          playAdjacentEpisode(1);
          break;
        case 'rewind':
          seekBy(-15);
          break;
        case 'forward':
          seekBy(30);
          break;
        case 'seek': {
          const sec = Number(value);
          if (Number.isFinite(sec) && sec >= 0) {
            el.audio.currentTime = sec;
            updateTimeDisplay();
            savePlaybackProgress(false);
            notifyAndroidPlayback(!el.audio.paused && !el.audio.ended);
          }
          break;
        }
        case 'sleep_stop':
          clearSleepTimerUi();
          el.audio.pause();
          savePlaybackProgress(false);
          showToast('定時時間到，已為您暫停播放，晚安！', 4000);
          break;
        default:
          break;
      }
    };
  }

  // ========== Boot ==========
  function init() {
    if (isAndroidApp && el.linkFamilyHub) {
      el.linkFamilyHub.parentElement.innerHTML = '台語好聲電台 Android 版 v1.1.1';
    }
    applyFontSize(state.fontSize);
    applyPlaybackRate(state.playbackRate);
    bindEvents();
    loadInitialCatalog();

    // Register PWA Service Worker on web (skip inside Android WebViewAssetLoader)
    if (!isAndroidApp && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  init();
})();
