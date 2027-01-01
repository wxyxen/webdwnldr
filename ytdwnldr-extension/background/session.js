import {
  AUDIO_FORMATS,
  COMPLETION_DISMISS_MS,
  CONCURRENT_FRAGMENT_OPTIONS,
  DEFAULT_STATE,
  DOMAIN_PROFILE_TTL_MS,
  MAX_CONCURRENT_DOWNLOAD_OPTIONS,
  MP3_QUALITIES,
  MP4_QUALITIES,
  PROGRESS_BROADCAST_INTERVAL_MS,
  SPONSORBLOCK_CATEGORIES
} from './constants.js';
import { deriveTitleFromPath, isYouTubeDomain } from './sites.js';
import { store } from './store.js';

export const normalizeConcurrentFragments = (val) => {
  if (val === undefined || val === null) return 'auto';
  if (typeof val === 'string' && val.trim().toLowerCase() === 'auto') return 'auto';
  const num = Number(val);
  return [1, 2, 4, 8].includes(num) ? num : 'auto';
};

export const saveWindowSessionState = () => {
  if (chrome.storage?.session) {
    chrome.storage.session.set({
      logsWindowId: store.logsWindowId,
      previewWindowId: store.previewWindowId,
      activeWindowPreview: store.activeWindowPreview
    }).catch(() => {});
  }
};

export const findExistingExtensionWindowId = async (pagePath) => {
  if (!chrome.tabs?.query) return null;
  try {
    const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL(pagePath) });
    const winId = tabs?.find((t) => typeof t.windowId === 'number')?.windowId;
    return typeof winId === 'number' ? winId : null;
  } catch {
    return null;
  }
};

export const addToHistory = async ({ filepath, format, audioFormat, quality, filesize }) => {
  if (!filepath || !chrome.storage?.local) return;
  try {
    const data = await chrome.storage.local.get('downloadHistory');
    const existing = Array.isArray(data.downloadHistory) ? data.downloadHistory : [];
    const entry = {
      title: deriveTitleFromPath(filepath),
      filepath,
      format: format || 'mp4',
      audioFormat: audioFormat || 'mp3',
      quality: quality || '',
      filesize: typeof filesize === 'number' && filesize > 0 ? filesize : null,
      timestamp: Date.now()
    };
    const filtered = existing.filter((item) => item && item.filepath !== filepath);
    const updated = [entry, ...filtered].slice(0, 15);
    await chrome.storage.local.set({ downloadHistory: updated });
  } catch {}
};

export const deriveQueueItemTitle = (payload, fallbackTabTitle = '') => {
  const cleanPageTitle = String(fallbackTabTitle || '')
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*-\s*YouTube$/, '')
    .trim();
  const suggested = String(payload?.suggestedTitle || '').trim() || cleanPageTitle;
  if (suggested) return suggested.length > 72 ? suggested.slice(0, 69) + '...' : suggested;

  const urlStr = String(payload?.url || '').trim();
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname || '';
    if (host === 'youtu.be' && path.length > 1) {
      return `YouTube (${path.slice(1).split('/')[0]})`;
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (path === '/playlist') return 'YouTube Playlist';
      const vid = parsed.searchParams.get('v');
      if (vid) return `YouTube (${vid})`;
      if (/^\/(shorts|live|embed)\/([^/?#]+)/i.test(path)) {
        return `YouTube (${path.split('/')[2]})`;
      }
    }
    const parts = path.split('/').filter(Boolean);
    const tail = parts.length > 0 ? decodeURIComponent(parts[parts.length - 1]) : '';
    const label = tail && tail !== 'watch' ? `${parsed.hostname} / ${tail}` : `${parsed.hostname}${path === '/' ? '' : path}`;
    return label.length > 64 ? label.slice(0, 61) + '...' : label;
  } catch {
    return urlStr.length > 64 ? urlStr.slice(0, 61) + '...' : (urlStr || 'Download');
  }
};

export const getRequestSignature = (payload) => {
  return [
    String(payload?.url || '').trim(),
    payload?.format || 'mp4',
    payload?.quality || '',
    Boolean(payload?.downloadPlaylist),
    String(payload?.cropStart || '').trim(),
    String(payload?.cropEnd || '').trim()
  ].join('|');
};

export const sanitizeQueueForUi = (list) => {
  return (Array.isArray(list) ? list : []).map((item) => {
    const p = item.payload || {};
    return {
      id: item.id,
      url: p.url || item.url || '',
      title: item.title || deriveQueueItemTitle(p),
      format: p.format || 'mp4',
      audioFormat: p.audioFormat || 'mp3',
      quality: p.quality || '',
      downloadPlaylist: Boolean(p.downloadPlaylist),
      enableCropping: Boolean(p.enableCropping),
      cropStart: p.cropStart || '',
      cropEnd: p.cropEnd || '',
      isSniffedStream: Boolean(p.isSniffedStream)
    };
  });
};

export const syncQueueToState = (persist = true) => {
  store.downloadState.queue = sanitizeQueueForUi(store.downloadQueue);
  if (persist && chrome.storage?.session) {
    chrome.storage.session.set({ downloadQueue: store.downloadQueue }).catch(() => {});
  }
};

export const sanitizePausedJobsForUi = (list) => {
  return (Array.isArray(list) ? list : []).map((item) => {
    const p = item.payload || {};
    return {
      id: item.id,
      url: p.url || item.url || '',
      title: item.title || deriveQueueItemTitle(p),
      format: p.format || 'mp4',
      audioFormat: p.audioFormat || 'mp3',
      quality: p.quality || '',
      percentage: typeof item.percentage === 'number' ? item.percentage : 0,
      resumeTempDir: item.resumeTempDir || '',
      pausedAt: item.pausedAt || Date.now(),
      downloadPlaylist: Boolean(p.downloadPlaylist),
      enableCropping: Boolean(p.enableCropping),
      isSniffedStream: Boolean(p.isSniffedStream)
    };
  });
};

export const syncPausedJobsToState = (persist = true) => {
  store.downloadState.pausedJobs = sanitizePausedJobsForUi(store.pausedJobs);
  if (persist && chrome.storage?.session) {
    chrome.storage.session.set({ pausedJobs: store.pausedJobs }).catch(() => {});
  }
};

export const showDesktopNotification = (title, message, idPrefix = 'webdwnldr') => {
  if (store.downloadState.desktopNotifications === false) return;
  if (!chrome?.notifications?.create) return;
  try {
    chrome.notifications.create(
      `${idPrefix}_${Date.now()}`,
      {
        type: 'basic',
        iconUrl: 'icon128.png',
        title: String(title || 'WEBDWNLDR'),
        message: String(message || '')
      },
      () => {
        void chrome.runtime?.lastError;
      }
    );
  } catch {}
};

export const notifyTabOrDesktop = (tabId, toastMessage, title = 'WEBDWNLDR') => {
  if (!toastMessage) return;
  if (typeof tabId === 'number' && chrome?.tabs?.sendMessage) {
    try {
      const maybePromise = chrome.tabs.sendMessage(tabId, {
        action: 'status_update',
        state: store.downloadState,
        toast: toastMessage
      });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => showDesktopNotification(title, toastMessage));
      }
      return;
    } catch {}
  }
  showDesktopNotification(title, toastMessage);
};

const saveDomainProfilesToStorage = () => {
  store.downloadState.domainProfilesCount = Object.keys(store.domainProfiles || {}).length;
  if (chrome?.storage?.local) {
    chrome.storage.local.set({ domainProfiles: store.domainProfiles }).catch(() => {});
  }
};

export const pruneDomainProfiles = (now = Date.now()) => {
  const profiles = store.domainProfiles && typeof store.domainProfiles === 'object'
    ? store.domainProfiles
    : {};
  let changed = false;
  for (const [host, entry] of Object.entries(profiles)) {
    const updatedAt = Number(entry?.updatedAt);
    if (!entry || !Number.isFinite(updatedAt) || (now - updatedAt) > DOMAIN_PROFILE_TTL_MS) {
      delete profiles[host];
      changed = true;
    }
  }
  store.domainProfiles = profiles;
  store.downloadState.domainProfilesCount = Object.keys(profiles).length;
  return changed;
};

export const getDomainProfileForUrl = (urlStr, now = Date.now()) => {
  if (!urlStr || isYouTubeDomain(urlStr)) return null;
  let host = '';
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host) return null;
  const entry = store.domainProfiles?.[host];
  if (!entry || typeof entry !== 'object') return null;
  const updatedAt = Number(entry.updatedAt);
  if (!Number.isFinite(updatedAt) || (now - updatedAt) > DOMAIN_PROFILE_TTL_MS) {
    delete store.domainProfiles[host];
    saveDomainProfilesToStorage();
    return null;
  }
  const clean = {};
  if (typeof entry.maxSpeed === 'number' && entry.maxSpeed >= 1 && entry.maxSpeed <= 8) {
    clean.maxSpeed = entry.maxSpeed;
  }
  if (entry.skipAria2c) clean.skipAria2c = true;
  if (entry.forceIpv4) clean.forceIpv4 = true;
  if (entry.impersonate) clean.impersonate = true;
  return Object.keys(clean).length > 0 ? clean : null;
};

export const recordDomainProfileHint = (hint, now = Date.now()) => {
  if (!hint || typeof hint !== 'object') return false;
  const host = String(hint.host || '').trim().toLowerCase();
  if (!host || isYouTubeDomain(`https://${host}/`)) return false;

  pruneDomainProfiles(now);
  const prev = store.domainProfiles[host] && typeof store.domainProfiles[host] === 'object'
    ? store.domainProfiles[host]
    : {};
  const next = { ...prev, updatedAt: now };

  const parsedMax = Number(hint.maxSpeed);
  if (Number.isFinite(parsedMax) && parsedMax >= 1 && parsedMax <= 8) {
    next.maxSpeed = typeof prev.maxSpeed === 'number'
      ? Math.min(prev.maxSpeed, Math.round(parsedMax))
      : Math.round(parsedMax);
  }
  if (hint.skipAria2c) next.skipAria2c = true;
  if (hint.forceIpv4) next.forceIpv4 = true;
  if (hint.impersonate) next.impersonate = true;

  store.domainProfiles[host] = next;
  const keys = Object.keys(store.domainProfiles);
  if (keys.length > 200) {
    keys.sort((a, b) => (store.domainProfiles[a]?.updatedAt || 0) - (store.domainProfiles[b]?.updatedAt || 0));
    while (Object.keys(store.domainProfiles).length > 200 && keys.length > 0) {
      delete store.domainProfiles[keys.shift()];
    }
  }
  saveDomainProfilesToStorage();
  return true;
};

export const clearDomainProfiles = () => {
  store.domainProfiles = {};
  saveDomainProfilesToStorage();
};

export const recordStreamFallbackDomain = (urlStr) => {
  if (!urlStr || isYouTubeDomain(urlStr)) return;
  let host = '';
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return;
  }
  if (!host) return;
  if (store.streamFallbackDomains.has(host)) return;
  store.streamFallbackDomains.add(host);
  if (store.streamFallbackDomains.size > 100) {
    const oldest = store.streamFallbackDomains.values().next().value;
    if (oldest) store.streamFallbackDomains.delete(oldest);
  }
  if (chrome.storage?.local) {
    chrome.storage.local.set({
      streamFallbackDomains: Array.from(store.streamFallbackDomains)
    }).catch(() => {});
  }
};

export const syncActiveJobsToState = () => {
  const jobs = Array.from(store.activeJobs.values());
  store.downloadState.activeJobs = jobs.map((j) => ({
    jobId: j.jobId,
    id: j.id,
    url: j.url,
    title: j.title,
    format: j.format,
    audioFormat: j.audioFormat,
    quality: j.quality,
    percentage: j.percentage,
    status: j.status,
    speed: j.speed || '',
    eta: j.eta || '',
    workers: j.workers ?? null,
    stalled: Boolean(j.stalled),
    fragProgress: j.fragProgress || '',
    skippedFragments: Number(j.skippedFragments) || 0,
    isLiveRecording: Boolean(j.isLive),
    liveElapsed: j.liveElapsed || '',
    liveSize: j.liveSize || '',
    downloadPlaylist: Boolean(j.downloadPlaylist),
    enableCropping: Boolean(j.enableCropping)
  }));

  if (jobs.length === 0) {
    store.downloadState.isDownloading = false;
    store.downloadState.activeJob = null;
    store.downloadState.playlistProgress = null;
    store.downloadState.isLiveRecording = false;
    store.downloadState.liveElapsed = '';
    store.downloadState.liveSize = '';
    store.downloadState.speed = '';
    store.downloadState.eta = '';
    store.downloadState.workers = null;
    store.downloadState.stalled = false;
    store.downloadState.fragProgress = '';
    store.downloadState.skippedFragments = 0;
    store.downloadPort = null;
    return;
  }

  const primary = jobs[0];
  store.downloadState.isDownloading = true;
  store.downloadPort = primary.port;
  store.downloadState.originTabId = primary.originTabId;
  store.downloadState.activeJob = {
    id: primary.id,
    url: primary.url,
    title: primary.title,
    format: primary.format,
    audioFormat: primary.audioFormat,
    quality: primary.quality,
    downloadPlaylist: Boolean(primary.downloadPlaylist),
    enableCropping: Boolean(primary.enableCropping)
  };
  store.downloadState.playlistProgress = primary.playlistProgress || null;
  store.downloadState.isLiveRecording = jobs.some((j) => j.isLive);
  store.downloadState.liveElapsed = primary.liveElapsed || '';
  store.downloadState.liveSize = primary.liveSize || '';

  if (jobs.length === 1) {
    store.downloadState.percentage = primary.percentage;
    store.downloadState.status = primary.status;
    store.downloadState.speed = primary.speed || '';
    store.downloadState.eta = primary.eta || '';
    store.downloadState.workers = primary.workers ?? null;
    store.downloadState.stalled = Boolean(primary.stalled);
    store.downloadState.fragProgress = primary.fragProgress || '';
    store.downloadState.skippedFragments = Number(primary.skippedFragments) || 0;
  } else {
    const avgPct = Math.round(
      jobs.reduce((acc, j) => acc + (typeof j.percentage === 'number' ? j.percentage : 0), 0) / jobs.length
    );
    store.downloadState.percentage = avgPct;
    store.downloadState.status = `Downloading ${jobs.length} files (${avgPct}%)`;
    store.downloadState.speed = '';
    store.downloadState.eta = '';
    store.downloadState.workers = null;
    store.downloadState.stalled = jobs.some((j) => Boolean(j.stalled));
    store.downloadState.fragProgress = '';
    store.downloadState.skippedFragments = 0;
  }
};

export const updateActionBadge = () => {
  if (!chrome.action?.setBadgeText) return;
  let text = '';
  let color = '#a40a69';

  if (store.downloadState.isDownloading) {
    const activeJobs = Array.isArray(store.downloadState.activeJobs) ? store.downloadState.activeJobs : [];
    if (activeJobs.length > 1) {
      if (activeJobs.some((j) => j.isLiveRecording)) {
        text = 'REC';
        color = '#dc2626';
      } else {
        const avgPct = Math.round(store.downloadState.percentage || 0);
        text = avgPct > 0 ? `${avgPct}%` : `${activeJobs.length}x`;
        color = '#a40a69';
      }
    } else if (store.downloadState.isLiveRecording) {
      const pct = typeof store.downloadState.percentage === 'number' ? Math.round(store.downloadState.percentage) : 0;
      text = pct > 0 ? `${pct}%` : 'REC';
      color = '#dc2626';
    } else {
      const pct = store.downloadState.playlistProgress?.total > 0
        ? Math.round(store.downloadState.playlistProgress.overallPercentage || 0)
        : Math.round(store.downloadState.percentage || 0);
      text = pct > 0 ? `${pct}%` : '...';
      color = '#a40a69';
    }
  } else if (store.downloadState.isUpdating) {
    text = 'UPD';
    color = '#2196F3';
  } else if (store.downloadState.isComplete) {
    text = '✓';
    color = '#4CAF50';
  } else if (Array.isArray(store.downloadState.queue) && store.downloadState.queue.length > 0) {
    text = `Q${store.downloadState.queue.length}`;
    color = '#6366f1';
  } else {
    const lower = (store.downloadState.status || '').toLowerCase();
    if (lower.includes('error') || lower.includes('failed')) {
      text = '!';
      color = '#f44336';
    }
  }

  if (text === store.lastBadgeText && color === store.lastBadgeColor) {
    return;
  }
  store.lastBadgeText = text;
  store.lastBadgeColor = color;

  chrome.action.setBadgeText({ text }).catch(() => {});
  if (text) {
    chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
    if (chrome.action.setBadgeTextColor) {
      chrome.action.setBadgeTextColor({ color: '#ffffff' }).catch(() => {});
    }
  }
};

export const saveSessionState = () => {
  if (chrome.storage?.session) {
    chrome.storage.session.set({ downloadState: store.downloadState }).catch(() => {});
  }
};

export const savePreferences = () => {
  chrome.storage.sync.set({
    lastFormat: store.downloadState.format,
    lastAudioFormat: store.downloadState.audioFormat,
    lastQuality: store.downloadState.quality,
    lastMp4Quality: store.downloadState.mp4Quality,
    lastMp3Quality: store.downloadState.mp3Quality,
    lastIncludeSubtitles: store.downloadState.includeSubtitles,
    lastSubtitleLangs: store.downloadState.subtitleLangs,
    lastEmbedSubtitles: store.downloadState.embedSubtitles,
    lastDownloadPlaylist: store.downloadState.downloadPlaylist,
    lastSkipSponsors: store.downloadState.skipSponsors,
    lastSponsorBlockCategories: store.downloadState.sponsorBlockCategories,
    lastEmbedChapters: store.downloadState.embedChapters,
    lastPreferH264: store.downloadState.preferH264,
    lastDownloadDir: store.downloadState.downloadDir,
    lastAutoFillUrl: store.downloadState.autoFillUrl,
    lastUseBrowserCookies: store.downloadState.useBrowserCookies,
    lastUseYouTubeCookies: store.downloadState.useYouTubeCookies,
    lastForceIpv4: Boolean(store.downloadState.forceIpv4),
    lastDesktopNotifications: store.downloadState.desktopNotifications !== false,
    lastConcurrentFragments: store.downloadState.concurrentFragments,
    lastMaxConcurrentDownloads: store.downloadState.maxConcurrentDownloads,
    lastAutoUpdateYtDlp: Boolean(store.downloadState.autoUpdateYtDlp),
    lastDefaultExactCut: store.downloadState.defaultExactCut
  }).catch(() => {});
};

export const ensureInitialized = () => {
  if (!store.initPromise) {
    store.initPromise = (async () => {
      const syncPrefs = await chrome.storage.sync.get([
        'lastFormat',
        'lastAudioFormat',
        'lastQuality',
        'lastMp4Quality',
        'lastMp3Quality',
        'lastIncludeSubtitles',
        'lastSubtitleLangs',
        'lastEmbedSubtitles',
        'lastDownloadPlaylist',
        'lastSkipSponsors',
        'lastSponsorBlockCategories',
        'lastEmbedChapters',
        'lastPreferH264',
        'lastDownloadDir',
        'lastAutoFillUrl',
        'lastUseBrowserCookies',
        'lastUseYouTubeCookies',
        'lastForceIpv4',
        'lastDesktopNotifications',
        'lastConcurrentFragments',
        'lastMaxConcurrentDownloads',
        'lastAutoUpdateYtDlp',
        'lastDefaultExactCut'
      ]);

      const localData = chrome.storage?.local
        ? await chrome.storage.local.get(['streamFallbackDomains', 'domainProfiles'])
        : {};
      if (Array.isArray(localData?.streamFallbackDomains)) {
        store.streamFallbackDomains = new Set(
          localData.streamFallbackDomains.filter((d) => typeof d === 'string' && d.trim())
        );
      }
      if (localData?.domainProfiles && typeof localData.domainProfiles === 'object') {
        store.domainProfiles = { ...localData.domainProfiles };
        if (pruneDomainProfiles()) {
          saveDomainProfilesToStorage();
        }
      }

      const sessionData = chrome.storage?.session
        ? await chrome.storage.session.get([
            'downloadState',
            'logBuffer',
            'tabStreams',
            'tabLastUrls',
            'logsWindowId',
            'previewWindowId',
            'activeWindowPreview',
            'downloadQueue',
            'pausedJobs'
          ])
        : {};

      const concurrentFragments = normalizeConcurrentFragments(syncPrefs.lastConcurrentFragments);
      const savedMaxConc = Number(syncPrefs.lastMaxConcurrentDownloads);
      const maxConcurrentDownloads = MAX_CONCURRENT_DOWNLOAD_OPTIONS.includes(savedMaxConc) ? savedMaxConc : 1;
      const savedFormat = syncPrefs.lastFormat === 'mp3' ? 'mp3' : 'mp4';
      const savedAudioFormat = AUDIO_FORMATS.includes(syncPrefs.lastAudioFormat)
        ? syncPrefs.lastAudioFormat
        : 'mp3';
      const rawCats = Array.isArray(syncPrefs.lastSponsorBlockCategories)
        ? syncPrefs.lastSponsorBlockCategories.filter((c) => SPONSORBLOCK_CATEGORIES.includes(c))
        : [];
      const sponsorBlockCategories = rawCats.length > 0 ? rawCats : ['sponsor'];
      const mp4Quality = MP4_QUALITIES.includes(syncPrefs.lastMp4Quality)
        ? syncPrefs.lastMp4Quality
        : (MP4_QUALITIES.includes(syncPrefs.lastQuality) ? syncPrefs.lastQuality : '1080p');
      const mp3Quality = MP3_QUALITIES.includes(syncPrefs.lastMp3Quality)
        ? syncPrefs.lastMp3Quality
        : (MP3_QUALITIES.includes(syncPrefs.lastQuality) ? syncPrefs.lastQuality : '320kbps');
      const activeQuality = savedFormat === 'mp3' ? mp3Quality : mp4Quality;

      const base = {
        ...DEFAULT_STATE,
        format: savedFormat,
        audioFormat: savedAudioFormat,
        quality: activeQuality,
        mp4Quality,
        mp3Quality,
        includeSubtitles: Boolean(syncPrefs.lastIncludeSubtitles),
        subtitleLangs: syncPrefs.lastSubtitleLangs || 'en',
        embedSubtitles: Boolean(syncPrefs.lastEmbedSubtitles),
        downloadPlaylist: Boolean(syncPrefs.lastDownloadPlaylist),
        skipSponsors: Boolean(syncPrefs.lastSkipSponsors),
        sponsorBlockCategories,
        embedChapters: Boolean(syncPrefs.lastEmbedChapters),
        preferH264: Boolean(syncPrefs.lastPreferH264),
        downloadDir: syncPrefs.lastDownloadDir || '',
        autoFillUrl: syncPrefs.lastAutoFillUrl !== undefined ? Boolean(syncPrefs.lastAutoFillUrl) : true,
        useBrowserCookies: syncPrefs.lastUseBrowserCookies !== undefined ? Boolean(syncPrefs.lastUseBrowserCookies) : true,
        useYouTubeCookies: Boolean(syncPrefs.lastUseYouTubeCookies),
        forceIpv4: Boolean(syncPrefs.lastForceIpv4),
        desktopNotifications: syncPrefs.lastDesktopNotifications !== undefined ? Boolean(syncPrefs.lastDesktopNotifications) : true,
        concurrentFragments,
        maxConcurrentDownloads,
        autoUpdateYtDlp: Boolean(syncPrefs.lastAutoUpdateYtDlp),
        defaultExactCut: Boolean(syncPrefs.lastDefaultExactCut),
        exactCut: Boolean(syncPrefs.lastDefaultExactCut)
      };

      if (sessionData && sessionData.downloadState) {
        store.downloadState = { ...base, ...sessionData.downloadState };
        if (!MP4_QUALITIES.includes(store.downloadState.mp4Quality)) {
          store.downloadState.mp4Quality = base.mp4Quality;
        }
        if (!MP3_QUALITIES.includes(store.downloadState.mp3Quality)) {
          store.downloadState.mp3Quality = base.mp3Quality;
        }
        const normalizedSessFrag = normalizeConcurrentFragments(store.downloadState.concurrentFragments);
        if (
          store.downloadState.concurrentFragments !== 'auto' &&
          ![1, 2, 4, 8].includes(Number(store.downloadState.concurrentFragments))
        ) {
          store.downloadState.concurrentFragments = base.concurrentFragments;
        } else {
          store.downloadState.concurrentFragments = normalizedSessFrag;
        }
        if (!MAX_CONCURRENT_DOWNLOAD_OPTIONS.includes(Number(store.downloadState.maxConcurrentDownloads))) {
          store.downloadState.maxConcurrentDownloads = base.maxConcurrentDownloads;
        }
      } else {
        store.downloadState = base;
      }

      if (sessionData && Array.isArray(sessionData.logBuffer)) {
        store.logBuffer = sessionData.logBuffer;
      }

      if (sessionData && sessionData.tabStreams && typeof sessionData.tabStreams === 'object') {
        store.tabStreams = sessionData.tabStreams;
      }

      if (sessionData && sessionData.tabLastUrls && typeof sessionData.tabLastUrls === 'object') {
        store.tabLastUrls = sessionData.tabLastUrls;
      }

      if (typeof sessionData?.logsWindowId === 'number') {
        store.logsWindowId = sessionData.logsWindowId;
      }
      if (typeof sessionData?.previewWindowId === 'number') {
        store.previewWindowId = sessionData.previewWindowId;
      }
      if (sessionData?.activeWindowPreview && typeof sessionData.activeWindowPreview === 'object') {
        store.activeWindowPreview = sessionData.activeWindowPreview;
      }

      if (sessionData && Array.isArray(sessionData.downloadQueue)) {
        store.downloadQueue = sessionData.downloadQueue;
      }
      store.downloadState.queue = sanitizeQueueForUi(store.downloadQueue);

      if (sessionData && Array.isArray(sessionData.pausedJobs)) {
        store.pausedJobs = sessionData.pausedJobs;
      }
      store.downloadState.pausedJobs = sanitizePausedJobsForUi(store.pausedJobs);
      store.downloadState.domainProfilesCount = Object.keys(store.domainProfiles || {}).length;

      if (store.activeJobs.size === 0 && (store.downloadState.isDownloading || store.downloadState.activeJobs?.length)) {
        store.downloadState.isDownloading = false;
        store.downloadState.status = "Ready";
        store.downloadState.percentage = 0;
        store.downloadState.activeJob = null;
        store.downloadState.activeJobs = [];
        store.downloadState.playlistProgress = null;
        store.downloadState.isLiveRecording = false;
        store.downloadState.liveElapsed = '';
        store.downloadState.liveSize = '';
      }
      if (!store.updatePort && store.downloadState.isUpdating) {
        store.downloadState.isUpdating = false;
        store.downloadState.updatingTool = '';
        store.downloadState.status = "Ready";
      }

      if (store.downloadState.isComplete) {
        scheduleCompletionDismiss();
      }

      saveSessionState();
      updateActionBadge();
    })();
  }
  return store.initPromise;
};

export const broadcastState = (toastMessage = null, targetTabId = null) => {
  if (store.progressBroadcastTimer) {
    clearTimeout(store.progressBroadcastTimer);
    store.progressBroadcastTimer = null;
  }
  store.lastProgressBroadcastAt = Date.now();
  saveSessionState();
  updateActionBadge();
  chrome.runtime.sendMessage({ action: 'status_update', state: store.downloadState }).catch(() => {});
  if (toastMessage && typeof targetTabId === 'number') {
    chrome.tabs.sendMessage(targetTabId, {
      action: 'status_update',
      state: store.downloadState,
      toast: toastMessage
    }).catch(() => {});
  }
};

export const scheduleProgressBroadcast = () => {
  const now = Date.now();
  const elapsed = now - store.lastProgressBroadcastAt;
  if (elapsed >= PROGRESS_BROADCAST_INTERVAL_MS) {
    broadcastState();
    return;
  }
  if (!store.progressBroadcastTimer) {
    store.progressBroadcastTimer = setTimeout(() => {
      store.progressBroadcastTimer = null;
      broadcastState();
    }, PROGRESS_BROADCAST_INTERVAL_MS - elapsed);
  }
};

export const resetState = async () => {
  await ensureInitialized();
  const preferredQuality = store.downloadState.format === 'mp3'
    ? store.downloadState.mp3Quality
    : store.downloadState.mp4Quality;
  store.downloadState = {
    ...store.downloadState,
    isDownloading: false,
    isComplete: false,
    canRetry: false,
    canResume: false,
    needsTokenRefresh: false,
    status: "Ready",
    percentage: 0,
    speed: '',
    eta: '',
    workers: null,
    stalled: false,
    quality: preferredQuality || store.downloadState.quality,
    downloadedFilePath: null,
    originTabId: null,
    activeJob: null,
    activeJobs: [],
    playlistProgress: null,
    isLiveRecording: false,
    liveElapsed: '',
    liveSize: '',
    enableLiveOptions: false,
    liveFromStart: false,
    liveDuration: '',
    enableCropping: false,
    exactCut: Boolean(store.downloadState.defaultExactCut),
    cropStart: '',
    cropEnd: ''
  };
  saveSessionState();
  updateActionBadge();
};

// Leave the "Download complete" screen on its own. Finished files stay in Recent Downloads.
export const dismissCompletion = async () => {
  const state = store.downloadState;
  if (!state.isComplete || state.isDownloading || store.activeJobs.size > 0 || store.startingCount > 0) return;
  if (state.canRetry) {
    // Part of a queue failed: keep the message and the Retry button visible.
    state.isComplete = false;
  } else {
    await resetState();
  }
  broadcastState();
};

export const scheduleCompletionDismiss = () => {
  clearTimeout(store.completionDismissTimer);
  store.completionDismissTimer = setTimeout(() => {
    store.completionDismissTimer = null;
    dismissCompletion();
  }, COMPLETION_DISMISS_MS);
  store.completionDismissTimer?.unref?.();
};
