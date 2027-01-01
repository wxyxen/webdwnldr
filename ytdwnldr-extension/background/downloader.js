import {
  AUTO_UPDATE_ALARM_NAME,
  AUTO_UPDATE_CHECK_INTERVAL_MS,
  MP3_QUALITIES,
  MP4_QUALITIES,
  NATIVE_HOST_NAME
} from './constants.js';
import { buildEffectiveHeaders, prepareCookiesForPayload } from './cookies.js';
import { appendLog, startNewLogSession } from './logs.js';
import { captureVideoFrame, pickBestFrameResult } from './pageScripts.js';
import {
  addToHistory,
  broadcastState,
  deriveQueueItemTitle,
  getDomainProfileForUrl,
  notifyTabOrDesktop,
  recordDomainProfileHint,
  recordStreamFallbackDomain,
  savePreferences,
  scheduleCompletionDismiss,
  scheduleProgressBroadcast,
  showDesktopNotification,
  syncActiveJobsToState,
  syncPausedJobsToState,
  syncQueueToState
} from './session.js';
import { isYouTubeDomain } from './sites.js';
import { store } from './store.js';

const startingJobUrls = new Map();

const getUrlHostname = (urlStr) => {
  if (!urlStr) return '';
  try {
    return new URL(urlStr).hostname.toLowerCase();
  } catch {
    return '';
  }
};

export const trackStartingJobUrl = (jobId, urlStr) => {
  if (urlStr) {
    startingJobUrls.set(jobId, urlStr);
  }
};

export const untrackStartingJobUrl = (jobId) => {
  startingJobUrls.delete(jobId);
};

export const isExternalHostBusy = (urlStr) => {
  if (!urlStr || isYouTubeDomain(urlStr)) return false;
  const targetHost = getUrlHostname(urlStr);
  if (!targetHost) return false;
  for (const job of store.activeJobs.values()) {
    if (job?.url && !isYouTubeDomain(job.url) && getUrlHostname(job.url) === targetHost) {
      return true;
    }
  }
  for (const u of startingJobUrls.values()) {
    if (u && !isYouTubeDomain(u) && getUrlHostname(u) === targetHost) {
      return true;
    }
  }
  return false;
};

export const cleanupPartialTempDir = (tempDir, downloadDir = '') => {
  if (!tempDir) return Promise.resolve({ ok: false });
  return callNativeHostOnce({ action: 'cleanup_partial', tempDir, downloadDir }, 5000).catch(() => ({ ok: false }));
};

export const callNativeHostOnce = (message, timeoutMs = 10000) => {
  return new Promise((resolve) => {
    let port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      resolve({ ok: false, error: err?.message || 'Failed to connect to native host' });
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { port.disconnect(); } catch {}
        resolve({ ok: false, error: 'Native host request timed out' });
      }
    }, timeoutMs);

    port.onMessage.addListener((response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch {}
      resolve({ ok: true, response });
    });

    port.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: errMsg || 'Native host disconnected' });
      }
    });

    try {
      port.postMessage(message);
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { port.disconnect(); } catch {}
        resolve({ ok: false, error: err?.message || 'Failed to send message to native host' });
      }
    }
  });
};

export const sendNativeMessage = (message) => {
  callNativeHostOnce(message, 5000).then(({ ok, response }) => {
    if (ok && response && response.status === 'error') {
      store.downloadState.status = `Error: ${response.message}`;
      appendLog(store.downloadState.status, 'error', true);
      broadcastState();
    }
  });
};

const finalizeIdleBatchCompletion = (lastFilepath, doneMsg, tabId) => {
  syncActiveJobsToState();
  store.downloadState.isComplete = true;
  store.downloadState.percentage = 100;
  store.downloadState.downloadedFilePath = lastFilepath;
  store.downloadState.canRetry = Boolean(store.batchStats.failed > 0 && store.lastFailedJob);
  if (store.batchStats.totalStarted > 1) {
    store.downloadState.status = store.batchStats.failed > 0
      ? `Queue finished: ${store.batchStats.completed} completed, ${store.batchStats.failed} failed`
      : `Queue complete: ${store.batchStats.completed} downloads finished!`;
  } else {
    store.downloadState.status = doneMsg;
  }
  showDesktopNotification('WEBDWNLDR', store.downloadState.status, 'webdwnldr_done');
  broadcastState(store.downloadState.status, tabId);
  scheduleCompletionDismiss();
};

const finalizeJobStopped = (jobCtx = null) => {
  if (jobCtx?.stopFallbackTimer) {
    clearTimeout(jobCtx.stopFallbackTimer);
    jobCtx.stopFallbackTimer = null;
  }
  const tabId = jobCtx?.originTabId ?? store.downloadState.originTabId;
  const shouldAdvance = Boolean(jobCtx && jobCtx.stopMode === 'skip' && !store.isStoppingAll && store.downloadQueue.length > 0);

  if (shouldAdvance) {
    appendLog(`Skipped "${jobCtx.title}" — starting next queued item.`, 'warn', true);
    fillConcurrentSlots();
  }

  syncActiveJobsToState();

  if (store.activeJobs.size === 0 && store.startingCount === 0) {
    store.isStopping = false;
    store.isStoppingAll = false;
    store.stopMode = 'all';
    if (store.batchStats.completed > 0 && store.batchStats.totalStarted > 1 && store.downloadQueue.length === 0) {
      finalizeIdleBatchCompletion(store.batchStats.lastFilepath, "Download stopped by user", tabId);
      return;
    }
    store.downloadState.isComplete = false;
    store.downloadState.canRetry = false;
    store.downloadState.status = "Download stopped by user";
    appendLog("Download stopped by user.", 'warn', true);
    broadcastState("Download stopped by user", tabId);
  } else {
    if (jobCtx) {
      appendLog(`Stopped: ${jobCtx.title}`, 'warn', true);
    }
    broadcastState();
  }
};

export const finalizeStoppedDownload = () => {
  finalizeJobStopped(null);
};

export const stopActiveJob = (jobId, { saveRecording = false, advanceQueue = true } = {}) => {
  const jobCtx = store.activeJobs.get(jobId);
  if (!jobCtx) {
    if (store.activeJobs.size === 0 && store.startingCount === 0) {
      finalizeJobStopped(null);
    }
    return false;
  }

  jobCtx.isStopping = true;
  jobCtx.stopMode = (saveRecording || advanceQueue) ? 'skip' : 'all';
  if (!saveRecording && !advanceQueue) {
    store.isStopping = true;
  }

  if (jobCtx.port) {
    const actionLabel = saveRecording
      ? 'Stopping & saving recording...'
      : (advanceQueue ? 'Skipping current download...' : 'Stopping download...');
    jobCtx.status = actionLabel;
    syncActiveJobsToState();
    appendLog(`${actionLabel} (${jobCtx.title})`, saveRecording ? 'info' : 'warn', true);
    broadcastState();
    try {
      jobCtx.port.postMessage({ action: saveRecording ? 'stop_and_save' : 'stop_download' });
    } catch {}

    if (jobCtx.stopFallbackTimer) clearTimeout(jobCtx.stopFallbackTimer);
    jobCtx.stopFallbackTimer = setTimeout(() => {
      if (!store.activeJobs.has(jobId)) return;
      store.activeJobs.delete(jobId);
      if (jobCtx.port) {
        try { jobCtx.port.disconnect(); } catch {}
        jobCtx.port = null;
      }
      finalizeJobStopped(jobCtx);
    }, saveRecording ? 70000 : 5000);
  } else {
    store.activeJobs.delete(jobId);
    finalizeJobStopped(jobCtx);
  }
  return true;
};

export const pauseActiveJob = (jobId) => {
  const jobCtx = store.activeJobs.get(jobId);
  if (!jobCtx || jobCtx.isStopping || jobCtx.isPausing) {
    return false;
  }

  jobCtx.isPausing = true;
  if (jobCtx.port) {
    jobCtx.status = 'Pausing download...';
    syncActiveJobsToState();
    appendLog(`Pausing: ${jobCtx.title}`, 'info', true);
    broadcastState();
    try {
      jobCtx.port.postMessage({ action: 'pause_download' });
    } catch {}

    if (jobCtx.stopFallbackTimer) clearTimeout(jobCtx.stopFallbackTimer);
    jobCtx.stopFallbackTimer = setTimeout(() => {
      if (!store.activeJobs.has(jobId)) return;
      store.activeJobs.delete(jobId);
      if (jobCtx.port) {
        try { jobCtx.port.disconnect(); } catch {}
        jobCtx.port = null;
      }
      syncActiveJobsToState();
      fillConcurrentSlots();
      broadcastState();
    }, 6000);
    return true;
  }
  return false;
};

export const stopAllActiveJobs = () => {
  store.isStoppingAll = true;
  store.isStopping = true;
  store.downloadJobId += 1;
  store.downloadState.canResume = false;
  store.downloadState.needsTokenRefresh = false;
  if (store.lastFailedJob?.resumeTempDir) {
    cleanupPartialTempDir(store.lastFailedJob.resumeTempDir, store.lastFailedJob.payload?.downloadDir);
    store.lastFailedJob = null;
    store.downloadState.canRetry = false;
  }
  if (store.downloadQueue.length > 0) {
    store.downloadQueue = [];
    syncQueueToState(true);
  }

  const activeIds = Array.from(store.activeJobs.keys());
  if (activeIds.length === 0) {
    store.isStoppingAll = false;
    finalizeJobStopped(null);
    return;
  }

  for (const id of activeIds) {
    stopActiveJob(id, { saveRecording: false, advanceQueue: false });
  }
};

export const fillConcurrentSlots = () => {
  if (store.downloadState.isUpdating || store.isStoppingAll) {
    return false;
  }
  const maxConcurrent = Math.max(1, Math.min(3, Number(store.downloadState.maxConcurrentDownloads) || 1));
  let startedAny = false;

  const activeNonYtHosts = new Set();
  for (const job of store.activeJobs.values()) {
    if (job?.url && !isYouTubeDomain(job.url)) {
      const h = getUrlHostname(job.url);
      if (h) activeNonYtHosts.add(h);
    }
  }
  for (const u of startingJobUrls.values()) {
    if (u && !isYouTubeDomain(u)) {
      const h = getUrlHostname(u);
      if (h) activeNonYtHosts.add(h);
    }
  }

  while (
    store.activeJobs.size + store.startingCount < maxConcurrent &&
    store.downloadQueue.length > 0 &&
    !store.isStoppingAll &&
    !store.downloadState.isUpdating
  ) {
    let nextIdx = -1;
    if (store.activeJobs.size === 0 && store.startingCount === 0 && activeNonYtHosts.size === 0) {
      nextIdx = 0;
    } else {
      nextIdx = store.downloadQueue.findIndex((item) => {
        const u = item?.payload?.url || item?.url || '';
        if (!u || isYouTubeDomain(u)) return true;
        const h = getUrlHostname(u);
        return !h || !activeNonYtHosts.has(h);
      });
    }
    if (nextIdx < 0) {
      break;
    }

    const [nextItem] = store.downloadQueue.splice(nextIdx, 1);
    syncQueueToState(true);

    const nextUrl = nextItem?.payload?.url || nextItem?.url || '';
    const nextHost = getUrlHostname(nextUrl);
    if (nextUrl && !isYouTubeDomain(nextUrl) && nextHost) {
      activeNonYtHosts.add(nextHost);
    }

    store.startingCount += 1;
    store.isStartingDownload = true;
    store.downloadJobId += 1;
    const jobId = store.downloadJobId;
    startingJobUrls.set(jobId, nextUrl);
    store.batchStats.totalStarted += 1;
    startedAny = true;

    const runPayload = { ...nextItem.payload };
    delete runPayload.cookiesTxt;

    (async () => {
      try {
        await prepareCookiesForPayload(runPayload, nextItem.sourceTabId);
        if (store.isStoppingAll) {
          return;
        }
        const allowFallback = !runPayload.isSniffedStream;
        startNativeDownload(runPayload, nextItem.originTabId, nextItem.sourceTabId, allowFallback, jobId, nextItem, true);
      } catch (err) {
        appendLog(`Failed to start queued download: ${err?.message || err}`, 'error', true);
        store.batchStats.failed += 1;
        if (store.activeJobs.size === 0 && store.downloadQueue.length === 0) {
          store.downloadState.status = `Error: ${err?.message || 'Failed to start queued download.'}`;
          broadcastState();
        }
      } finally {
        startingJobUrls.delete(jobId);
        store.startingCount = Math.max(0, store.startingCount - 1);
        store.isStartingDownload = store.startingCount > 0;
        if (!store.isStoppingAll) {
          fillConcurrentSlots();
        }
      }
    })();
  }

  return startedAny;
};

export const resumePausedJob = async (pausedId, { refreshedStream = null } = {}) => {
  const idx = store.pausedJobs.findIndex((p) => p && p.id === pausedId);
  if (idx < 0) {
    return { success: false, error: 'Paused download not found.' };
  }
  const [item] = store.pausedJobs.splice(idx, 1);
  syncPausedJobsToState(true);

  const resumePayload = { ...(item.payload || {}) };
  delete resumePayload.cookiesTxt;
  delete resumePayload.fromQuickAction;
  if (item.resumeTempDir) {
    resumePayload.resumeTempDir = item.resumeTempDir;
  }
  if (refreshedStream && refreshedStream.url) {
    resumePayload.url = refreshedStream.url;
    resumePayload.sniffedStreamUrl = refreshedStream.url;
    if (refreshedStream.kind) resumePayload.sniffedStreamKind = refreshedStream.kind;
    if (refreshedStream.headers) resumePayload.customHeaders = refreshedStream.headers;
  }

  const maxConcurrent = Math.max(1, Math.min(3, Number(store.downloadState.maxConcurrentDownloads) || 1));
  const sameHostRunning = isExternalHostBusy(resumePayload.url);

  if (store.activeJobs.size + store.startingCount >= maxConcurrent || store.downloadState.isUpdating || sameHostRunning) {
    store.downloadQueue.unshift({
      id: item.id,
      url: resumePayload.url,
      title: item.title,
      originTabId: item.originTabId,
      sourceTabId: item.sourceTabId,
      payload: resumePayload
    });
    syncQueueToState(true);
    appendLog(`Re-queued paused download: ${item.title}`, 'info', true);
    broadcastState();
    return { success: true, queued: true, position: 1 };
  }

  store.isStoppingAll = false;
  store.startingCount += 1;
  store.isStartingDownload = true;
  store.downloadJobId += 1;
  const jobId = store.downloadJobId;
  startingJobUrls.set(jobId, resumePayload.url);
  if (store.activeJobs.size === 0 && store.startingCount === 1) {
    store.batchStats = { totalStarted: 1, completed: 0, failed: 0, lastFilepath: null };
  } else {
    store.batchStats.totalStarted += 1;
  }

  try {
    await prepareCookiesForPayload(resumePayload, item.sourceTabId);
    if (store.isStoppingAll) {
      return { success: false, error: 'Download stopped by user' };
    }
    const allowFallback = !resumePayload.isSniffedStream;
    startNativeDownload(resumePayload, item.originTabId, item.sourceTabId, allowFallback, jobId, { id: item.id, title: item.title }, true);
    return { success: true, queued: false };
  } catch (err) {
    return { success: false, error: err?.message || 'Resume failed.' };
  } finally {
    startingJobUrls.delete(jobId);
    store.startingCount = Math.max(0, store.startingCount - 1);
    store.isStartingDownload = store.startingCount > 0;
  }
};

export const discardPausedJob = (pausedId) => {
  const idx = store.pausedJobs.findIndex((p) => p && p.id === pausedId);
  if (idx < 0) return false;
  const [item] = store.pausedJobs.splice(idx, 1);
  syncPausedJobsToState(true);
  broadcastState();
  if (item?.resumeTempDir) {
    cleanupPartialTempDir(item.resumeTempDir, item.payload?.downloadDir);
  }
  return true;
};

export const startNextQueuedDownload = () => fillConcurrentSlots();

export const startNativeDownload = (
  payload,
  originTabId,
  sourceTabId,
  allowFallback,
  jobId = store.downloadJobId,
  queueItemMeta = null,
  fromQueue = false
) => {
  if (store.isStoppingAll) {
    return;
  }
  store.isStopping = false;
  if (store.activeJobs.size === 0 && store.batchStats.failed === 0) {
    if (store.lastFailedJob?.resumeTempDir && store.lastFailedJob.resumeTempDir !== payload.resumeTempDir) {
      cleanupPartialTempDir(store.lastFailedJob.resumeTempDir, store.lastFailedJob.payload?.downloadDir);
    }
    store.lastFailedJob = null;
  }

  const jobFormat = payload.format || store.downloadState.format;
  const jobAudioFormat = payload.audioFormat || store.downloadState.audioFormat || 'mp3';
  const fallbackQuality = jobFormat === 'mp3' ? store.downloadState.mp3Quality : store.downloadState.mp4Quality;
  const jobQuality = payload.quality !== undefined
    ? payload.quality
    : (fallbackQuality || store.downloadState.quality);
  const jobTitle = queueItemMeta?.title || deriveQueueItemTitle(payload);

  const jobCtx = {
    jobId,
    id: queueItemMeta?.id || `job_${jobId}`,
    url: payload.url,
    title: jobTitle,
    format: jobFormat,
    audioFormat: jobAudioFormat,
    quality: jobQuality,
    downloadPlaylist: Boolean(payload.downloadPlaylist),
    enableCropping: Boolean(payload.enableCropping),
    originTabId,
    sourceTabId,
    percentage: 0,
    status: "Connecting to host...",
    speed: '',
    eta: '',
    workers: null,
    stalled: false,
    fragProgress: '',
    skippedFragments: 0,
    isLive: Boolean(payload.isLiveStream || payload.liveFromStart),
    liveElapsed: '',
    liveSize: '',
    playlistProgress: null,
    port: null,
    isStopping: false,
    isPausing: false,
    stopMode: 'all',
    stopFallbackTimer: null
  };

  store.activeJobs.set(jobId, jobCtx);
  store.downloadState.isComplete = false;
  store.downloadState.canRetry = false;
  store.downloadState.canResume = false;
  store.downloadState.needsTokenRefresh = false;
  store.downloadState.downloadedFilePath = null;

  if (allowFallback && !fromQueue && !payload.fromQuickAction) {
    store.downloadState.format = jobFormat;
    store.downloadState.audioFormat = jobAudioFormat;
    store.downloadState.quality = jobQuality;
    if (!payload.isSniffedStream) {
      if (jobFormat === 'mp3' && MP3_QUALITIES.includes(jobQuality)) {
        store.downloadState.mp3Quality = jobQuality;
      } else if (jobFormat !== 'mp3' && MP4_QUALITIES.includes(jobQuality)) {
        store.downloadState.mp4Quality = jobQuality;
      }
    }
    store.downloadState.includeSubtitles = Boolean(payload.includeSubtitles);
    store.downloadState.subtitleLangs = payload.subtitleLangs || store.downloadState.subtitleLangs || 'en';
    store.downloadState.embedSubtitles = Boolean(payload.embedSubtitles);
    store.downloadState.downloadPlaylist = Boolean(payload.downloadPlaylist);
    store.downloadState.skipSponsors = Boolean(payload.skipSponsors);
    if (Array.isArray(payload.sponsorBlockCategories) && payload.sponsorBlockCategories.length > 0) {
      store.downloadState.sponsorBlockCategories = payload.sponsorBlockCategories;
    }
    store.downloadState.embedChapters = Boolean(payload.embedChapters);
    store.downloadState.preferH264 = payload.preferH264 !== undefined ? Boolean(payload.preferH264) : Boolean(store.downloadState.preferH264);
    store.downloadState.liveFromStart = Boolean(payload.liveFromStart);
    store.downloadState.liveDuration = payload.liveDuration || '';
    store.downloadState.enableCropping = Boolean(payload.enableCropping);
    store.downloadState.exactCut = Boolean(payload.exactCut);
    store.downloadState.cropStart = payload.cropStart || '';
    store.downloadState.cropEnd = payload.cropEnd || '';
    savePreferences();
  }

  const formatLabel = jobFormat === 'mp3' ? jobAudioFormat.toUpperCase() : jobFormat.toUpperCase();
  const qualityTag = (jobQuality && !(jobFormat === 'mp3' && jobAudioFormat !== 'mp3')) ? ` (${jobQuality})` : '';
  if (allowFallback && store.batchStats.totalStarted <= 1 && store.activeJobs.size <= 1) {
    startNewLogSession(`Starting ${formatLabel}${qualityTag} job for: ${payload.url}`);
  } else if (allowFallback) {
    appendLog(`--- Starting ${formatLabel}${qualityTag} job: ${payload.url} ---`, 'header', true);
  } else {
    appendLog(`Starting stream download for: ${payload.url}`, 'header', true);
  }

  let currentPort;
  try {
    currentPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    store.activeJobs.delete(jobId);
    const connErr = `Error: ${err?.message || 'Failed to connect to native host.'}`;
    appendLog(connErr, 'error', true);
    syncActiveJobsToState();
    if (store.activeJobs.size === 0 && store.startingCount === 0) {
      store.downloadState.isComplete = false;
      store.downloadState.status = connErr;
      broadcastState(connErr, originTabId);
    } else {
      broadcastState();
    }
    return;
  }
  jobCtx.port = currentPort;
  syncActiveJobsToState();
  broadcastState();

  const saveFailedSnapshot = (resumableTempDir = null, needsTokenRefresh = false) => {
    const failedPayload = { ...payload };
    delete failedPayload.cookiesTxt;
    if (
      store.lastFailedJob?.resumeTempDir &&
      store.lastFailedJob.resumeTempDir !== resumableTempDir &&
      store.lastFailedJob.resumeTempDir !== failedPayload.resumeTempDir
    ) {
      cleanupPartialTempDir(store.lastFailedJob.resumeTempDir, store.lastFailedJob.payload?.downloadDir);
    }
    store.lastFailedJob = {
      payload: failedPayload,
      originTabId,
      sourceTabId,
      allowFallback,
      title: jobTitle,
      resumeTempDir: resumableTempDir || null,
      needsTokenRefresh: Boolean(needsTokenRefresh)
    };
  };

  const handleTerminalFailure = (formattedErr, resumableTempDir = null, needsTokenRefresh = false) => {
    if (jobCtx.stopFallbackTimer) {
      clearTimeout(jobCtx.stopFallbackTimer);
      jobCtx.stopFallbackTimer = null;
    }
    saveFailedSnapshot(resumableTempDir, needsTokenRefresh);
    store.batchStats.failed += 1;
    appendLog(store.activeJobs.size > 0 ? `[${jobTitle}] ${formattedErr}` : formattedErr, 'error', true);

    if (!store.isStoppingAll && store.downloadQueue.length > 0) {
      appendLog('Starting next queued download...', 'warn', true);
      fillConcurrentSlots();
    }

    syncActiveJobsToState();

    if (store.activeJobs.size === 0 && store.startingCount === 0 && store.downloadQueue.length === 0) {
      store.isStopping = false;
      store.isStoppingAll = false;
      store.stopMode = 'all';
      store.downloadState.canRetry = Boolean(store.lastFailedJob);
      store.downloadState.canResume = Boolean(store.lastFailedJob?.resumeTempDir);
      store.downloadState.needsTokenRefresh = Boolean(store.lastFailedJob?.needsTokenRefresh);
      if (store.batchStats.totalStarted > 1 && store.batchStats.completed > 0) {
        store.downloadState.isComplete = true;
        store.downloadState.downloadedFilePath = store.batchStats.lastFilepath;
        store.downloadState.percentage = 100;
        store.downloadState.status = `Queue finished: ${store.batchStats.completed} completed, ${store.batchStats.failed} failed`;
        scheduleCompletionDismiss();
      } else {
        store.downloadState.isComplete = false;
        store.downloadState.status = formattedErr;
      }
      if (needsTokenRefresh) {
        showDesktopNotification('Link Expired — Action Needed', `${jobTitle}: Refresh tab & click Resume`, 'webdwnldr_refresh');
      } else {
        showDesktopNotification('Download Failed', store.downloadState.status, 'webdwnldr_err');
      }
      broadcastState(store.downloadState.status, originTabId);
    } else {
      if (needsTokenRefresh) {
        showDesktopNotification('Link Expired — Action Needed', `${jobTitle}: Refresh tab & click Resume`, 'webdwnldr_refresh');
      }
      broadcastState();
    }
  };

  currentPort.onMessage.addListener((response) => {
    if (jobCtx.port !== currentPort) return;

    if (response.status === 'progress') {
      if (response.domainHint) {
        recordDomainProfileHint(response.domainHint);
      }
      const logText = response.rawLine || response.message;
      if (logText) {
        appendLog(store.activeJobs.size > 1 ? `[${jobTitle}] ${logText}` : logText);
      }
      if (response.logOnly) {
        return;
      }
      if (response.message) {
        jobCtx.status = response.message;
      }
      if (typeof response.speed === 'string') {
        jobCtx.speed = response.speed;
      }
      if (typeof response.eta === 'string') {
        jobCtx.eta = response.eta;
      }
      if (typeof response.workers === 'number') {
        jobCtx.workers = response.workers;
      }
      if (typeof response.stalled === 'boolean') {
        jobCtx.stalled = response.stalled;
      }
      if (typeof response.fragProgress === 'string') {
        jobCtx.fragProgress = response.fragProgress;
      }
      if (typeof response.skippedFragments === 'number') {
        jobCtx.skippedFragments = response.skippedFragments;
      }
      if (response.isLive === true) {
        jobCtx.isLive = true;
      }
      if (typeof response.liveElapsed === 'string') {
        jobCtx.liveElapsed = response.liveElapsed;
      }
      if (typeof response.liveSize === 'string') {
        jobCtx.liveSize = response.liveSize;
      }
      if (typeof response.percentage === 'number') {
        jobCtx.percentage = response.percentage;
      } else if (response.percentage === null && (response.isLive || jobCtx.isLive)) {
        jobCtx.percentage = null;
      }
      if (response.playlistProgress && typeof response.playlistProgress === 'object') {
        jobCtx.playlistProgress = response.playlistProgress;
      }
      syncActiveJobsToState();
      scheduleProgressBroadcast();
    } else if (response.status === 'success') {
      if (jobCtx.stopFallbackTimer) {
        clearTimeout(jobCtx.stopFallbackTimer);
        jobCtx.stopFallbackTimer = null;
      }
      if (response.domainHint) {
        recordDomainProfileHint(response.domainHint);
      }
      jobCtx.port = null;
      try { currentPort.disconnect(); } catch {}
      store.activeJobs.delete(jobId);

      if (store.batchStats.failed === 0) {
        if (store.lastFailedJob?.resumeTempDir) {
          cleanupPartialTempDir(store.lastFailedJob.resumeTempDir, store.lastFailedJob.payload?.downloadDir);
        }
        store.lastFailedJob = null;
        store.downloadState.canRetry = false;
        store.downloadState.canResume = false;
        store.downloadState.needsTokenRefresh = false;
      }
      store.batchStats.completed += 1;
      store.batchStats.lastFilepath = response.filepath;

      const doneMsg = response.message || "Download Complete!";
      appendLog(`${doneMsg} -> ${response.filepath}`, 'success', true);
      addToHistory({
        filepath: response.filepath,
        format: jobFormat,
        audioFormat: jobAudioFormat,
        quality: jobQuality,
        filesize: typeof response.filesize === 'number' ? response.filesize : null
      }).then(() => {
        if (!store.isStoppingAll && store.downloadQueue.length > 0) {
          fillConcurrentSlots();
        }
        syncActiveJobsToState();
        if (store.activeJobs.size === 0 && store.startingCount === 0 && store.downloadQueue.length === 0) {
          store.isStopping = false;
          store.isStoppingAll = false;
          store.stopMode = 'all';
          finalizeIdleBatchCompletion(response.filepath, doneMsg, originTabId);
        } else {
          broadcastState();
        }
      });
    } else if (response.status === 'paused') {
      if (jobCtx.stopFallbackTimer) {
        clearTimeout(jobCtx.stopFallbackTimer);
        jobCtx.stopFallbackTimer = null;
      }
      jobCtx.port = null;
      try { currentPort.disconnect(); } catch {}
      store.activeJobs.delete(jobId);

      const pausedPayload = { ...payload };
      delete pausedPayload.cookiesTxt;
      const pausedEntry = {
        id: queueItemMeta?.id || `paused_${jobId}`,
        url: pausedPayload.url,
        title: jobTitle,
        originTabId,
        sourceTabId,
        percentage: typeof response.percentage === 'number' ? response.percentage : (jobCtx.percentage || 0),
        resumeTempDir: response.tempDir || pausedPayload.resumeTempDir || '',
        pausedAt: Date.now(),
        payload: pausedPayload
      };
      store.pausedJobs = [
        pausedEntry,
        ...store.pausedJobs.filter((p) => p && p.id !== pausedEntry.id)
      ].slice(0, 20);
      syncPausedJobsToState(true);
      appendLog(`Paused (${Math.round(pausedEntry.percentage || 0)}%): ${jobTitle}`, 'warn', true);

      if (!store.isStoppingAll && store.downloadQueue.length > 0) {
        fillConcurrentSlots();
      }
      syncActiveJobsToState();
      if (store.activeJobs.size === 0 && store.startingCount === 0) {
        store.downloadState.isComplete = false;
        store.downloadState.canRetry = false;
        store.downloadState.canResume = false;
        store.downloadState.needsTokenRefresh = false;
        store.downloadState.status = response.message || 'Download paused (progress saved)';
      }
      broadcastState();
    } else if (response.status === 'stopped') {
      jobCtx.port = null;
      try { currentPort.disconnect(); } catch {}
      store.activeJobs.delete(jobId);
      finalizeJobStopped(jobCtx);
    } else if (response.status === 'error') {
      const errText = response.message || 'Unknown error';
      jobCtx.port = null;
      try { currentPort.disconnect(); } catch {}

      const canFallback =
        allowFallback &&
        typeof sourceTabId === 'number' &&
        !isYouTubeDomain(payload.url) &&
        /unsupported url|no video formats|unable to extract/i.test(errText);

      if (canFallback) {
        const candidates = store.tabStreams[String(sourceTabId)] || [];
        const bestStream =
          candidates.find((s) => s.url && s.url !== payload.url && !s.meta?.isSubTrack) ||
          candidates.find((s) => s.url && s.url !== payload.url);
        if (bestStream) {
          recordStreamFallbackDomain(payload.url);
          (async () => {
            jobCtx.status = "Page unsupported by yt-dlp — retrying detected stream...";
            jobCtx.percentage = 0;
            syncActiveJobsToState();
            appendLog(`Page URL unsupported by yt-dlp — retrying with detected stream: ${bestStream.label}`, 'warn', true);
            broadcastState();

            const enrichedHeaders = await buildEffectiveHeaders(bestStream, sourceTabId);
            let streamCookies = payload.cookiesTxt || '';
            const allowStreamCookies =
              store.downloadState.useBrowserCookies !== false &&
              (!isYouTubeDomain(bestStream.url) || Boolean(store.downloadState.useYouTubeCookies));
            if (allowStreamCookies) {
              const collected = await prepareCookiesForStreamFallback(bestStream.url, sourceTabId);
              if (collected) streamCookies = collected;
            } else {
              streamCookies = '';
            }
            let pageTitle = payload.suggestedTitle || '';
            if (!pageTitle) {
              try {
                const tab = await chrome.tabs.get(sourceTabId);
                pageTitle = tab?.title || '';
              } catch {}
            }

            const fallbackPayload = {
              ...payload,
              url: bestStream.url,
              isSniffedStream: true,
              sniffedStreamUrl: bestStream.url,
              sniffedStreamKind: bestStream.kind,
              customHeaders: enrichedHeaders,
              suggestedTitle: pageTitle
            };
            if (streamCookies) {
              fallbackPayload.cookiesTxt = streamCookies;
            } else {
              delete fallbackPayload.cookiesTxt;
            }
            if (jobCtx.isStopping || jobCtx.isPausing || store.isStoppingAll || !store.activeJobs.has(jobId)) {
              store.activeJobs.delete(jobId);
              finalizeJobStopped(jobCtx);
              return;
            }
            startNativeDownload(fallbackPayload, originTabId, sourceTabId, false, jobId, queueItemMeta, fromQueue);
          })();
          return;
        }
      }

      store.activeJobs.delete(jobId);
      const formattedErr = errText.startsWith('Error:') ? errText : `Error: ${errText}`;
      handleTerminalFailure(formattedErr, response.resumableTempDir || null, Boolean(response.needsTokenRefresh));
    }
  });

  currentPort.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message;
    if (jobCtx.port !== currentPort) return;
    jobCtx.port = null;
    if (!store.activeJobs.has(jobId)) return;
    store.activeJobs.delete(jobId);

    if (jobCtx.isPausing) {
      if (jobCtx.stopFallbackTimer) {
        clearTimeout(jobCtx.stopFallbackTimer);
        jobCtx.stopFallbackTimer = null;
      }
      syncActiveJobsToState();
      fillConcurrentSlots();
      broadcastState();
    } else if (jobCtx.isStopping || store.isStoppingAll) {
      finalizeJobStopped(jobCtx);
    } else {
      const discErr = errMsg
        ? `Error: Lost connection to native host (${errMsg})`
        : "Error: Lost connection to native host.";
      handleTerminalFailure(discErr);
    }
  });

  const nativePayload = { ...payload };
  if (nativePayload.forceIpv4 === undefined) {
    nativePayload.forceIpv4 = Boolean(store.downloadState.forceIpv4);
  }
  if (!nativePayload.domainProfile) {
    const profile = getDomainProfileForUrl(nativePayload.url);
    if (profile) {
      nativePayload.domainProfile = profile;
    }
  }
  currentPort.postMessage(nativePayload);
};

const prepareCookiesForStreamFallback = async (streamUrl, sourceTabId) => {
  const tempPayload = { url: streamUrl, useBrowserCookies: true, useYouTubeCookies: store.downloadState.useYouTubeCookies };
  await prepareCookiesForPayload(tempPayload, sourceTabId);
  return tempPayload.cookiesTxt || '';
};

export const handleScreenshotRequest = (sender) => {
  const executeOnTab = (targetTabId) => {
    const reportScreenshotResult = (msg, isError) => {
      if (!store.downloadState.isDownloading && !store.downloadState.isComplete) {
        store.downloadState.status = msg;
        broadcastState(msg, targetTabId);
      } else {
        notifyTabOrDesktop(targetTabId, msg, 'WEBDWNLDR');
        chrome.runtime.sendMessage({ action: 'screenshot_feedback', message: msg, isError }).catch(() => {});
      }
    };

    chrome.scripting.executeScript({
      target: { tabId: targetTabId, allFrames: true },
      func: captureVideoFrame,
      args: ['image/jpeg']
    }, (results) => {
      if (chrome.runtime.lastError) {
        reportScreenshotResult(`Error: ${chrome.runtime.lastError.message}`, true);
        return;
      }

      const capture = pickBestFrameResult(results);
      if (!capture || capture.error) {
        reportScreenshotResult(capture?.error || 'No video found on current tab', true);
        return;
      }

      const { imageData, timestamp, title } = capture;

      callNativeHostOnce({
        action: 'save_screenshot',
        imageData,
        timestamp,
        title,
        downloadDir: store.downloadState.downloadDir || ''
      }, 10000).then(({ ok, response, error }) => {
        if (ok && response?.status === 'success') {
          reportScreenshotResult(`Screenshot saved: ${response.filename}`, false);
        } else if (ok) {
          reportScreenshotResult(`Screenshot error: ${response?.message || 'Save failed'}`, true);
        } else {
          reportScreenshotResult(`Screenshot failed: ${error}`, true);
        }
      });
    });
  };

  if (sender?.tab?.id != null) {
    executeOnTab(sender.tab.id);
  } else {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs && tabs.length > 0) {
        executeOnTab(tabs[0].id);
      } else if (!store.downloadState.isDownloading) {
        store.downloadState.status = "No active tab found";
        broadcastState();
      }
    });
  }
};

export const startToolUpdate = (rawTool = 'yt-dlp', { silent = false } = {}) => {
  const tool = ['yt-dlp', 'ffmpeg', 'aria2c'].includes(rawTool) ? rawTool : 'yt-dlp';
  const labelMap = { 'yt-dlp': 'yt-dlp', ffmpeg: 'FFmpeg', aria2c: 'aria2c' };
  const label = labelMap[tool] || tool;

  if (store.activeJobs.size > 0 || store.startingCount > 0) {
    const blockedMsg = `Cannot update ${label} while a download is in progress.`;
    if (!silent) {
      store.downloadState.status = blockedMsg;
    }
    store.downloadState.toolUpdateStatus = blockedMsg;
    broadcastState();
    return;
  }
  if (store.downloadState.isUpdating) {
    return;
  }

  store.downloadState.isUpdating = true;
  store.downloadState.updatingTool = tool;
  const prepMsg = `Preparing ${label}...`;
  if (!silent) {
    store.downloadState.status = prepMsg;
    startNewLogSession(`Installing / updating ${label}...`);
  } else {
    appendLog(`Auto-updating ${label}...`, 'info', true);
  }
  store.downloadState.toolUpdateStatus = prepMsg;
  broadcastState();

  let currentPort;
  try {
    currentPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    store.downloadState.isUpdating = false;
    store.downloadState.updatingTool = '';
    const errText = `${label} error: ${err?.message || 'Failed to connect to native host.'}`;
    if (!silent) {
      store.downloadState.status = errText;
    }
    store.downloadState.toolUpdateStatus = errText;
    store.updatePort = null;
    appendLog(errText, 'error', true);
    broadcastState();
    return;
  }
  store.updatePort = currentPort;

  currentPort.onMessage.addListener((response) => {
    if (store.updatePort !== currentPort) return;

    if (response.status === 'progress') {
      if (!silent) {
        store.downloadState.status = response.message;
      }
      store.downloadState.toolUpdateStatus = response.message;
      appendLog(response.message);
      scheduleProgressBroadcast();
    } else if (response.status === 'success') {
      store.downloadState.isUpdating = false;
      store.downloadState.updatingTool = '';
      if (!silent) {
        store.downloadState.status = `${response.message}`;
      }
      store.downloadState.toolUpdateStatus = `${response.message}`;
      store.updatePort = null;
      appendLog(`${response.message}`, 'success', true);
      broadcastState();
      try { currentPort.disconnect(); } catch {}
    } else if (response.status === 'error') {
      store.downloadState.isUpdating = false;
      store.downloadState.updatingTool = '';
      const errMsgText = `${label} error: ${response.message}`;
      if (!silent) {
        store.downloadState.status = errMsgText;
      }
      store.downloadState.toolUpdateStatus = errMsgText;
      store.updatePort = null;
      appendLog(errMsgText, 'error', true);
      broadcastState();
      try { currentPort.disconnect(); } catch {}
    }
  });

  currentPort.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message;
    if (store.updatePort !== currentPort) return;

    if (store.downloadState.isUpdating) {
      store.downloadState.isUpdating = false;
      store.downloadState.updatingTool = '';
      const discText = errMsg
        ? `${label} error: ${errMsg}`
        : `${label} error: Lost connection to native host.`;
      if (!silent) {
        store.downloadState.status = discText;
      }
      store.downloadState.toolUpdateStatus = discText;
      store.updatePort = null;
      appendLog(discText, 'error', true);
      broadcastState();
    } else {
      store.updatePort = null;
    }
  });

  currentPort.postMessage({ action: 'install_or_update_tool', tool });
};

export const startYtDlpUpdate = () => startToolUpdate('yt-dlp');

let autoUpdateCheckInFlight = false;

export const shouldRunAutoUpdateCheck = ({
  enabled,
  isDownloading,
  isUpdating,
  lastCheckAt = 0,
  now = Date.now(),
  force = false,
  minIntervalMs = AUTO_UPDATE_CHECK_INTERVAL_MS
}) => {
  if (!enabled || isDownloading || isUpdating) return false;
  if (force) return true;
  const elapsed = now - (Number(lastCheckAt) || 0);
  return elapsed >= minIntervalMs;
};

export const syncAutoUpdateAlarm = (enabled) => {
  if (!chrome.alarms) return;
  if (enabled) {
    chrome.alarms.create(AUTO_UPDATE_ALARM_NAME, { periodInMinutes: 720 });
  } else {
    chrome.alarms.clear(AUTO_UPDATE_ALARM_NAME).catch(() => {});
  }
};

export const maybeRunAutoUpdateYtDlp = async ({ force = false } = {}) => {
  if (autoUpdateCheckInFlight) {
    return { checked: false, updated: false };
  }

  let lastCheckAt = 0;
  if (chrome.storage?.local) {
    try {
      const data = await chrome.storage.local.get('lastYtDlpUpdateCheckAt');
      lastCheckAt = Number(data?.lastYtDlpUpdateCheckAt) || 0;
    } catch {}
  }

  const canCheck = shouldRunAutoUpdateCheck({
    enabled: Boolean(store.downloadState.autoUpdateYtDlp),
    isDownloading: store.activeJobs.size > 0 || store.startingCount > 0,
    isUpdating: Boolean(store.downloadState.isUpdating),
    lastCheckAt,
    force
  });
  if (!canCheck) {
    return { checked: false, updated: false };
  }

  autoUpdateCheckInFlight = true;
  try {
    const { ok, response } = await callNativeHostOnce({ action: 'check_ytdlp_update' }, 15000);
    if (!ok || response?.status !== 'success') {
      return { checked: false, updated: false };
    }

    if (chrome.storage?.local) {
      chrome.storage.local.set({ lastYtDlpUpdateCheckAt: Date.now() }).catch(() => {});
    }

    if (response.updateAvailable) {
      if (store.activeJobs.size === 0 && store.startingCount === 0 && !store.downloadState.isUpdating) {
        appendLog(
          `Auto-update: newer yt-dlp available (${response.installedVersion} -> ${response.latestVersion}). Updating...`,
          'info',
          true
        );
        startToolUpdate('yt-dlp', { silent: true });
        return { checked: true, updated: true };
      }
      return { checked: true, updated: false };
    }

    if (force && response.installedVersion) {
      store.downloadState.toolUpdateStatus = `yt-dlp is already up to date (v${response.installedVersion}) ✓`;
      broadcastState();
    }
    return { checked: true, updated: false };
  } finally {
    autoUpdateCheckInFlight = false;
  }
};
