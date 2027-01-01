import {
  AUDIO_FORMATS,
  AUTO_UPDATE_ALARM_NAME,
  CONCURRENT_FRAGMENT_OPTIONS,
  MAX_CONCURRENT_DOWNLOAD_OPTIONS,
  MAX_QUEUE_LENGTH,
  MP3_QUALITIES,
  MP4_QUALITIES,
  NATIVE_HOST_NAME,
  PREVIEW_POPUP_DNR_RULE_ID,
  PREVIEW_WINDOW_DNR_RULE_ID,
  SPONSORBLOCK_CATEGORIES
} from './background/constants.js';
import {
  applyScopedHeaderRule,
  buildEffectiveHeaders,
  prepareCookiesForPayload,
  removeScopedHeaderRule
} from './background/cookies.js';
import { registerContextMenuListeners } from './background/contextMenu.js';
import { reinjectContentScripts } from './background/reinject.js';
import {
  callNativeHostOnce,
  discardPausedJob,
  fillConcurrentSlots,
  finalizeStoppedDownload,
  handleScreenshotRequest,
  isExternalHostBusy,
  maybeRunAutoUpdateYtDlp,
  pauseActiveJob,
  resumePausedJob,
  sendNativeMessage,
  startNativeDownload,
  startToolUpdate,
  startYtDlpUpdate,
  stopActiveJob,
  stopAllActiveJobs,
  syncAutoUpdateAlarm,
  trackStartingJobUrl,
  untrackStartingJobUrl
} from './background/downloader.js';
import { appendLog, persistLogBufferNow } from './background/logs.js';
import {
  captureVideoFrame,
  detectVideoPresence,
  getCurrentVideoTime,
  pickBestFrameResult
} from './background/pageScripts.js';
import {
  addToHistory,
  broadcastState,
  clearDomainProfiles,
  deriveQueueItemTitle,
  ensureInitialized,
  findExistingExtensionWindowId,
  getDomainProfileForUrl,
  getRequestSignature,
  normalizeConcurrentFragments,
  notifyTabOrDesktop,
  resetState,
  savePreferences,
  saveWindowSessionState,
  syncQueueToState
} from './background/session.js';
import {
  buildInstagramDownloadItems,
  extractInstagramPostMedia,
  extractInstagramStoryMedia
} from './shared/instagramMeta.js';
import { getNativeYtDlpSiteInfo, isYouTubeDomain, normalizePageUrlKey } from './background/sites.js';
import {
  inspectHlsStream,
  reconcileTabStreams,
  registerSnifferListeners,
  sanitizeStreamsForUi,
  schedulePersistTabStreams
} from './background/sniffer.js';
import { store } from './background/store.js';

const dispatchDownloadRequest = async (message, originTabId) => {
  if (store.downloadState.isUpdating) {
    return { success: false, error: 'Please wait for yt-dlp update to finish.' };
  }

  let sourceTabId = typeof message.sourceTabId === 'number' ? message.sourceTabId : originTabId;
  if (typeof sourceTabId !== 'number') {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs?.[0]?.id != null) {
        sourceTabId = tabs[0].id;
      }
    } catch {}
  }

  const payload = { ...message };
  if (payload.downloadDir === undefined) {
    payload.downloadDir = store.downloadState.downloadDir || '';
  }
  if (payload.preferH264 === undefined) {
    payload.preferH264 = Boolean(store.downloadState.preferH264);
  }
  if (payload.audioFormat === undefined) {
    payload.audioFormat = store.downloadState.audioFormat || 'mp3';
  }
  if (payload.sponsorBlockCategories === undefined) {
    payload.sponsorBlockCategories = store.downloadState.sponsorBlockCategories || ['sponsor'];
  }
  if (payload.embedChapters === undefined) {
    payload.embedChapters = Boolean(store.downloadState.embedChapters);
  }
  if (payload.concurrentFragments === undefined) {
    payload.concurrentFragments = store.downloadState.concurrentFragments ?? 'auto';
  }
  if (payload.isSniffedStream && typeof sourceTabId === 'number') {
    const candidates = store.tabStreams[String(sourceTabId)] || [];
    const matched = candidates.find((s) => s.url === (payload.sniffedStreamUrl || payload.url));
    if (matched) {
      payload.customHeaders = await buildEffectiveHeaders(matched, sourceTabId);
      if (!payload.sniffedStreamKind) {
        payload.sniffedStreamKind = matched.kind;
      }
    }
  } else if (!payload.isSniffedStream && typeof sourceTabId === 'number') {
    const siteInfo = getNativeYtDlpSiteInfo(payload.url);
    let pageHost = '';
    try {
      pageHost = new URL(payload.url).hostname.toLowerCase();
    } catch {}
    if (!siteInfo.isNativeSite && pageHost && store.streamFallbackDomains.has(pageHost)) {
      const candidates = store.tabStreams[String(sourceTabId)] || [];
      const bestStream =
        candidates.find((s) => s.url && s.url !== payload.url && !s.meta?.isSubTrack) ||
        candidates.find((s) => s.url && s.url !== payload.url);
      if (bestStream) {
        payload.customHeaders = await buildEffectiveHeaders(bestStream, sourceTabId);
        if (!payload.suggestedTitle) {
          try {
            const tab = await chrome.tabs.get(sourceTabId);
            if (tab?.title) payload.suggestedTitle = tab.title;
          } catch {}
        }
        payload.url = bestStream.url;
        payload.isSniffedStream = true;
        payload.sniffedStreamUrl = bestStream.url;
        payload.sniffedStreamKind = bestStream.kind;
        appendLog(`Using detected stream directly for ${pageHost} (skipped page probe).`, 'info', true);
      }
    }
  }

  let tabPageTitle = '';
  if (typeof sourceTabId === 'number') {
    try {
      const tab = await chrome.tabs.get(sourceTabId);
      if (tab?.title && tab?.url && normalizePageUrlKey(tab.url) === normalizePageUrlKey(payload.url)) {
        tabPageTitle = tab.title;
      }
    } catch {}
  }

  const sig = getRequestSignature(payload);
  if (store.startingCount > 0 && store.pendingStartSignature === sig) {
    return { success: false, error: 'A download is already in progress.' };
  }

  const maxConcurrent = Math.max(1, Math.min(3, Number(store.downloadState.maxConcurrentDownloads) || 1));
  const sameHostRunning = isExternalHostBusy(payload.url);
  if (store.activeJobs.size + store.startingCount >= maxConcurrent || sameHostRunning || message.enqueueOnly) {
    if (store.downloadQueue.length >= MAX_QUEUE_LENGTH) {
      return { success: false, error: `Download queue is full (max ${MAX_QUEUE_LENGTH} items).` };
    }
    const queuedPayload = { ...payload };
    delete queuedPayload.cookiesTxt;
    delete queuedPayload.enqueueOnly;

    const itemTitle = deriveQueueItemTitle(queuedPayload, tabPageTitle);
    const queueItem = {
      id: `q_${Date.now()}_${++store.queueSeq}`,
      url: queuedPayload.url,
      title: itemTitle,
      originTabId,
      sourceTabId,
      payload: queuedPayload
    };
    store.downloadQueue.push(queueItem);
    syncQueueToState(true);
    appendLog(`Queued (#${store.downloadQueue.length}): ${itemTitle}`, 'info', true);
    broadcastState();
    return {
      success: true,
      queued: true,
      position: store.downloadQueue.length,
      queueLength: store.downloadQueue.length
    };
  }

  store.isStoppingAll = false;
  store.startingCount += 1;
  store.isStartingDownload = true;
  store.pendingStartSignature = sig;
  store.downloadJobId += 1;
  const jobId = store.downloadJobId;
  trackStartingJobUrl(jobId, payload.url);
  if (store.activeJobs.size === 0 && store.startingCount === 1) {
    store.batchStats = { totalStarted: 1, completed: 0, failed: 0, lastFilepath: null };
  } else {
    store.batchStats.totalStarted += 1;
  }

  try {
    await prepareCookiesForPayload(payload, sourceTabId);

    if (store.isStoppingAll) {
      return { success: false, error: 'Download stopped by user' };
    }

    const allowFallback = !payload.isSniffedStream;
    const itemMeta = {
      id: `job_${jobId}`,
      title: deriveQueueItemTitle(payload, tabPageTitle)
    };
    startNativeDownload(payload, originTabId, sourceTabId, allowFallback, jobId, itemMeta, false);
    return { success: true, queued: false };
  } catch (err) {
    return { success: false, error: err?.message || 'Failed to start download.' };
  } finally {
    untrackStartingJobUrl(jobId);
    store.startingCount = Math.max(0, store.startingCount - 1);
    store.isStartingDownload = store.startingCount > 0;
    store.pendingStartSignature = null;
  }
};

ensureInitialized().then(() => {
  syncAutoUpdateAlarm(Boolean(store.downloadState.autoUpdateYtDlp));
  maybeRunAutoUpdateYtDlp({ force: false });
});
registerSnifferListeners();
registerContextMenuListeners(dispatchDownloadRequest);

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === AUTO_UPDATE_ALARM_NAME) {
    ensureInitialized().then(() => maybeRunAutoUpdateYtDlp({ force: false }));
  }
});

chrome.runtime?.onInstalled?.addListener(() => {
  reinjectContentScripts();
});

chrome.runtime?.onStartup?.addListener(() => {
  ensureInitialized().then(() => maybeRunAutoUpdateYtDlp({ force: false }));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action) {
    case 'get_status':
      ensureInitialized().then(() => sendResponse(store.downloadState));
      return true;

    case 'get_logs':
      ensureInitialized().then(() => sendResponse({ logs: store.logBuffer, state: store.downloadState }));
      return true;

    case 'clear_logs':
      ensureInitialized().then(() => {
        store.logBuffer = [];
        persistLogBufferNow();
        chrome.runtime.sendMessage({ action: 'logs_cleared' }).catch(() => {});
        sendResponse({ success: true });
      });
      return true;

    case 'get_tab_streams':
      ensureInitialized().then(async () => {
        let targetTab = null;
        if (typeof message.tabId === 'number') {
          try {
            targetTab = await chrome.tabs.get(message.tabId);
          } catch {}
        } else {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          targetTab = tabs?.[0] || null;
        }

        if (!targetTab || typeof targetTab.id !== 'number') {
          sendResponse({
            tabId: null,
            tabUrl: '',
            pageTitle: '',
            isYouTube: false,
            isNativeSite: false,
            nativeSiteName: '',
            isAutoFillableUrl: false,
            hasVideoOnPage: false,
            streams: []
          });
          return;
        }

        const tabUrl = targetTab.url || '';
        const pageKey = normalizePageUrlKey(tabUrl);
        if (pageKey && store.tabLastUrls[String(targetTab.id)] !== pageKey) {
          store.tabLastUrls[String(targetTab.id)] = pageKey;
          schedulePersistTabStreams();
        }
        const isYT = isYouTubeDomain(tabUrl);
        const siteInfo = getNativeYtDlpSiteInfo(tabUrl);
        let hasVideoOnPage = isYT;

        if (!isYT && /^https?:/i.test(tabUrl) && chrome.scripting?.executeScript) {
          try {
            const frameResults = await chrome.scripting.executeScript({
              target: { tabId: targetTab.id, allFrames: true },
              func: detectVideoPresence
            });
            hasVideoOnPage = Array.isArray(frameResults) && frameResults.some((r) => r?.result?.hasVideo);
          } catch {}
        }

        if (siteInfo.isNativeSite) {
          sendResponse({
            tabId: targetTab.id,
            tabUrl,
            pageTitle: targetTab.title || '',
            isYouTube: isYT,
            isNativeSite: true,
            nativeSiteName: siteInfo.siteName,
            isAutoFillableUrl: siteInfo.isAutoFillable,
            hasVideoOnPage,
            streams: []
          });
          return;
        }

        const list = reconcileTabStreams(targetTab.id);
        for (const item of list) {
          if (item.kind === 'hls' && !item.meta?.inspected) {
            inspectHlsStream(targetTab.id, item.url);
          }
        }

        sendResponse({
          tabId: targetTab.id,
          tabUrl,
          pageTitle: targetTab.title || '',
          isYouTube: false,
          isNativeSite: false,
          nativeSiteName: '',
          isAutoFillableUrl: false,
          hasVideoOnPage,
          streams: sanitizeStreamsForUi(list)
        });
      });
      return true;

    case 'clear_tab_streams':
      ensureInitialized().then(() => {
        if (typeof message.tabId === 'number') {
          delete store.tabStreams[String(message.tabId)];
          schedulePersistTabStreams();
        }
        sendResponse({ success: true });
      });
      return true;

    case 'prepare_stream_preview':
      ensureInitialized().then(async () => {
        const list = typeof message.tabId === 'number' ? (store.tabStreams[String(message.tabId)] || []) : [];
        const stream = list.find((s) => s.url === message.url);
        const ruleId = message.slot === 'window' ? PREVIEW_WINDOW_DNR_RULE_ID : PREVIEW_POPUP_DNR_RULE_ID;
        await applyScopedHeaderRule(ruleId, stream?.headers || {}, stream?.url || message.url);
        sendResponse({ success: true });
      });
      return true;

    case 'clear_stream_preview':
      ensureInitialized().then(async () => {
        const ruleId = message.slot === 'window' ? PREVIEW_WINDOW_DNR_RULE_ID : PREVIEW_POPUP_DNR_RULE_ID;
        await removeScopedHeaderRule(ruleId);
        sendResponse({ success: true });
      });
      return true;

    case 'open_preview_window':
      ensureInitialized().then(async () => {
        const tabId = message.tabId;
        const list = typeof tabId === 'number' ? (store.tabStreams[String(tabId)] || []) : [];
        const matched = list.find((s) => s.url === message.url);
        const uiStream = matched
          ? sanitizeStreamsForUi([matched])[0]
          : sanitizeStreamsForUi([{ url: message.url, kind: 'hls', capturedAt: Date.now() }])[0];

        let pageTitle = '';
        if (typeof tabId === 'number') {
          try {
            const tab = await chrome.tabs.get(tabId);
            pageTitle = tab?.title || '';
          } catch {}
        }

        store.activeWindowPreview = {
          tabId,
          stream: uiStream,
          pageTitle
        };
        saveWindowSessionState();

        await applyScopedHeaderRule(PREVIEW_WINDOW_DNR_RULE_ID, matched?.headers || {}, matched?.url || message.url);

        if (store.previewWindowId === null) {
          store.previewWindowId = await findExistingExtensionWindowId('preview.html');
        }

        if (store.previewWindowId !== null) {
          try {
            await chrome.windows.get(store.previewWindowId);
            await chrome.windows.update(store.previewWindowId, { focused: true });
            saveWindowSessionState();
            chrome.runtime.sendMessage({ action: 'load_preview_stream', data: store.activeWindowPreview }).catch(() => {});
            sendResponse({ success: true });
            return;
          } catch {
            store.previewWindowId = null;
            saveWindowSessionState();
          }
        }

        try {
          const win = await chrome.windows.create({
            url: chrome.runtime.getURL('preview.html'),
            type: 'popup',
            width: 740,
            height: 480
          });
          if (win && typeof win.id === 'number') {
            store.previewWindowId = win.id;
            saveWindowSessionState();
          }
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ success: false, error: err?.message || 'Failed to open preview window' });
        }
      });
      return true;

    case 'get_preview_window_data':
      ensureInitialized().then(() => sendResponse(store.activeWindowPreview));
      return true;

    case 'save_preview_frame':
      ensureInitialized().then(async () => {
        if (!message.imageData) {
          sendResponse({ success: false, error: 'Missing image data' });
          return;
        }
        const { ok, response, error } = await callNativeHostOnce({
          action: 'save_screenshot',
          imageData: message.imageData,
          timestamp: message.timestamp || '0-00',
          title: message.title || 'Stream Preview',
          downloadDir: store.downloadState.downloadDir || ''
        }, 10000);
        if (ok && response?.status === 'success') {
          sendResponse({ success: true, filename: response.filename, filepath: response.filepath });
        } else {
          sendResponse({ success: false, error: response?.message || error || 'Save failed' });
        }
      });
      return true;

    case 'open_logs_window':
      ensureInitialized().then(async () => {
        if (store.logsWindowId === null) {
          store.logsWindowId = await findExistingExtensionWindowId('logs.html');
        }
        if (store.logsWindowId !== null) {
          try {
            await chrome.windows.get(store.logsWindowId);
            await chrome.windows.update(store.logsWindowId, { focused: true });
            saveWindowSessionState();
            return;
          } catch {
            store.logsWindowId = null;
            saveWindowSessionState();
          }
        }
        try {
          const win = await chrome.windows.create({
            url: chrome.runtime.getURL('logs.html'),
            type: 'popup',
            width: 760,
            height: 480
          });
          if (win && typeof win.id === 'number') {
            store.logsWindowId = win.id;
            saveWindowSessionState();
          }
        } catch (err) {
          console.error('Failed to open logs window:', err);
        }
      });
      break;

    case 'setting_changed':
      ensureInitialized().then(() => {
        const next = message.newSettings && typeof message.newSettings === 'object'
          ? message.newSettings
          : {};
        const prevAutoUpdate = Boolean(store.downloadState.autoUpdateYtDlp);
        Object.assign(store.downloadState, next);
        delete store.downloadState.skipQualityMemory;

        if (MP4_QUALITIES.includes(next.mp4Quality)) {
          store.downloadState.mp4Quality = next.mp4Quality;
        }
        if (MP3_QUALITIES.includes(next.mp3Quality)) {
          store.downloadState.mp3Quality = next.mp3Quality;
        }
        if (AUDIO_FORMATS.includes(next.audioFormat)) {
          store.downloadState.audioFormat = next.audioFormat;
        }
        if (next.concurrentFragments !== undefined) {
          store.downloadState.concurrentFragments = normalizeConcurrentFragments(next.concurrentFragments);
        }
        if (next.maxConcurrentDownloads !== undefined) {
          const mc = Number(next.maxConcurrentDownloads);
          store.downloadState.maxConcurrentDownloads = MAX_CONCURRENT_DOWNLOAD_OPTIONS.includes(mc) ? mc : 1;
        }
        if (next.forceIpv4 !== undefined) {
          store.downloadState.forceIpv4 = Boolean(next.forceIpv4);
        }
        if (next.desktopNotifications !== undefined) {
          store.downloadState.desktopNotifications = Boolean(next.desktopNotifications);
        }
        if (next.enableLiveOptions !== undefined) {
          store.downloadState.enableLiveOptions = Boolean(next.enableLiveOptions);
        }
        if (Array.isArray(next.sponsorBlockCategories)) {
          const filteredCats = next.sponsorBlockCategories.filter((c) => SPONSORBLOCK_CATEGORIES.includes(c));
          store.downloadState.sponsorBlockCategories = filteredCats.length > 0 ? filteredCats : ['sponsor'];
        }
        if (next.quality && !next.skipQualityMemory) {
          if (store.downloadState.format === 'mp3' && MP3_QUALITIES.includes(next.quality)) {
            store.downloadState.mp3Quality = next.quality;
          } else if (store.downloadState.format !== 'mp3' && MP4_QUALITIES.includes(next.quality)) {
            store.downloadState.mp4Quality = next.quality;
          }
        }

        const validList = store.downloadState.format === 'mp3' ? MP3_QUALITIES : MP4_QUALITIES;
        if (!validList.includes(store.downloadState.quality)) {
          store.downloadState.quality = store.downloadState.format === 'mp3'
            ? store.downloadState.mp3Quality
            : store.downloadState.mp4Quality;
        }

        savePreferences();
        broadcastState();
        if (next.autoUpdateYtDlp !== undefined) {
          const enabled = Boolean(store.downloadState.autoUpdateYtDlp);
          syncAutoUpdateAlarm(enabled);
          if (enabled && !prevAutoUpdate) {
            maybeRunAutoUpdateYtDlp({ force: true });
          }
        }
        if (next.maxConcurrentDownloads !== undefined && store.activeJobs.size > 0 && store.downloadQueue.length > 0) {
          fillConcurrentSlots();
        }
      });
      break;

    case 'download':
      ensureInitialized().then(async () => {
        const originTabId = sender.tab ? sender.tab.id : null;
        const result = await dispatchDownloadRequest(message, originTabId);
        sendResponse(result);
      });
      return true;

    case 'batch_download':
      ensureInitialized().then(async () => {
        const originTabId = sender.tab ? sender.tab.id : null;
        const sourceTabId = typeof message.sourceTabId === 'number' ? message.sourceTabId : originTabId;
        const rawUrls = Array.isArray(message.urls) ? message.urls : [];
        const uniqueUrls = [];
        const seen = new Set();
        for (const item of rawUrls) {
          const u = String(item || '').trim();
          if (/^https?:\/\//i.test(u) && !seen.has(u)) {
            seen.add(u);
            uniqueUrls.push(u);
          }
        }
        if (uniqueUrls.length === 0) {
          sendResponse({
            success: false,
            started: 0,
            queued: 0,
            failed: 0,
            error: 'No valid http(s) URLs provided.'
          });
          return;
        }

        const tpl = (message.payloadTemplate && typeof message.payloadTemplate === 'object')
          ? { ...message.payloadTemplate }
          : {};
        delete tpl.url;
        delete tpl.action;

        let started = 0;
        let queued = 0;
        let failed = 0;
        let lastError = '';

        for (const url of uniqueUrls) {
          const res = await dispatchDownloadRequest(
            {
              ...tpl,
              action: 'download',
              url,
              enqueueOnly: Boolean(message.enqueueOnly),
              sourceTabId
            },
            originTabId
          );
          if (res?.success) {
            if (res.queued) {
              queued += 1;
            } else {
              started += 1;
            }
          } else {
            failed += 1;
            lastError = res?.error || lastError || 'Failed to queue download.';
            if (/queue is full/i.test(lastError)) {
              break;
            }
          }
        }

        sendResponse({
          success: (started + queued) > 0,
          started,
          queued,
          failed,
          error: lastError
        });
      });
      return true;

    case 'retry_last_download':
      ensureInitialized().then(async () => {
        if (!store.lastFailedJob) {
          sendResponse({ success: false, error: 'No failed download to retry.' });
          return;
        }
        if (store.activeJobs.size > 0 || store.startingCount > 0 || store.downloadState.isUpdating) {
          sendResponse({ success: false, error: 'A download or update is already in progress.' });
          return;
        }
        const job = store.lastFailedJob;
        store.isStoppingAll = false;
        store.startingCount += 1;
        store.isStartingDownload = true;
        store.downloadJobId += 1;
        const jobId = store.downloadJobId;
        store.batchStats = { totalStarted: 1, completed: 0, failed: 0, lastFilepath: null };
        const retryPayload = { ...job.payload };
        delete retryPayload.cookiesTxt;
        if (job.resumeTempDir) {
          retryPayload.resumeTempDir = job.resumeTempDir;
        }
        try {
          if (message.refreshToken && retryPayload.isSniffedStream && typeof job.sourceTabId === 'number') {
            const candidates = store.tabStreams[String(job.sourceTabId)] || [];
            const freshest =
              candidates.find((s) => s.url && !s.meta?.isSubTrack && s.kind === retryPayload.sniffedStreamKind) ||
              candidates.find((s) => s.url && !s.meta?.isSubTrack) ||
              candidates[0];
            if (!freshest?.url) {
              sendResponse({ success: false, error: 'Refresh the source video page first so a new stream link is captured.' });
              return;
            }
            retryPayload.url = freshest.url;
            retryPayload.sniffedStreamUrl = freshest.url;
            if (freshest.kind) retryPayload.sniffedStreamKind = freshest.kind;
            retryPayload.customHeaders = await buildEffectiveHeaders(freshest, job.sourceTabId);
          }
          await prepareCookiesForPayload(retryPayload, job.sourceTabId);
          if (store.isStoppingAll) {
            sendResponse({ success: false, error: 'Download stopped by user' });
            return;
          }
          startNativeDownload(
            retryPayload,
            job.originTabId,
            job.sourceTabId,
            job.allowFallback,
            jobId,
            { id: `job_${jobId}`, title: job.title },
            false
          );
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ success: false, error: err?.message || 'Retry failed.' });
        } finally {
          store.startingCount = Math.max(0, store.startingCount - 1);
          store.isStartingDownload = store.startingCount > 0;
        }
      });
      return true;

    case 'pause_download':
      ensureInitialized().then(() => {
        const targetId = typeof message.jobId === 'number'
          ? message.jobId
          : store.activeJobs.keys().next().value;
        if (typeof targetId === 'number') {
          const ok = pauseActiveJob(targetId);
          sendResponse({ success: ok });
        } else {
          sendResponse({ success: false, error: 'No active download to pause.' });
        }
      });
      return true;

    case 'resume_paused_job':
      ensureInitialized().then(async () => {
        const res = await resumePausedJob(message.id);
        sendResponse(res);
      });
      return true;

    case 'discard_paused_job':
      ensureInitialized().then(() => {
        const ok = discardPausedJob(message.id);
        sendResponse({ success: ok });
      });
      return true;

    case 'clear_domain_profiles':
      ensureInitialized().then(() => {
        clearDomainProfiles();
        broadcastState();
        sendResponse({ success: true });
      });
      return true;

    case 'health_check':
      ensureInitialized().then(async () => {
        const { ok, response, error } = await callNativeHostOnce({ action: 'health_check' }, 10000);
        if (ok && response?.status === 'success') {
          sendResponse({ success: true, diagnostics: response });
        } else {
          sendResponse({ success: false, error: response?.message || error || 'Native host unreachable.' });
        }
      });
      return true;

    case 'pick_folder':
      ensureInitialized().then(async () => {
        const { ok, response, error } = await callNativeHostOnce({
          action: 'pick_folder',
          initialDir: store.downloadState.downloadDir || ''
        }, 120000);
        if (ok && response?.status === 'success' && response.path) {
          store.downloadState.downloadDir = response.path;
          savePreferences();
          broadcastState();
          sendResponse({ success: true, path: response.path });
        } else if (ok && response?.status === 'cancelled') {
          sendResponse({ success: false, cancelled: true });
        } else {
          sendResponse({ success: false, error: response?.message || error || 'Could not pick folder.' });
        }
      });
      return true;

    case 'inspect_formats':
      ensureInitialized().then(async () => {
        const targetUrl = String(message.url || '').trim();
        if (!/^https?:\/\//i.test(targetUrl)) {
          sendResponse({ success: false, error: 'Enter a valid http:// or https:// URL first.' });
          return;
        }
        const sourceTabId = typeof message.sourceTabId === 'number' ? message.sourceTabId : null;
        const inspectPayload = {
          action: 'inspect_formats',
          url: targetUrl,
          useBrowserCookies: store.downloadState.useBrowserCookies,
          useYouTubeCookies: store.downloadState.useYouTubeCookies,
          forceIpv4: Boolean(store.downloadState.forceIpv4),
          domainProfile: getDomainProfileForUrl(targetUrl) || undefined
        };
        await prepareCookiesForPayload(inspectPayload, sourceTabId);
        if (message.isSniffedStream && typeof sourceTabId === 'number') {
          const candidates = store.tabStreams[String(sourceTabId)] || [];
          const matched = candidates.find((s) => s.url === targetUrl);
          if (matched) {
            inspectPayload.customHeaders = await buildEffectiveHeaders(matched, sourceTabId);
          }
        }
        const { ok, response, error } = await callNativeHostOnce(inspectPayload, 30000);
        if (ok && response?.status === 'success') {
          sendResponse({ success: true, info: response.info });
        } else {
          sendResponse({ success: false, error: response?.message || error || 'Inspection failed.' });
        }
      });
      return true;

    case 'remove_queue_item':
      ensureInitialized().then(() => {
        const before = store.downloadQueue.length;
        store.downloadQueue = store.downloadQueue.filter((item) => item && item.id !== message.id);
        if (store.downloadQueue.length !== before) {
          syncQueueToState(true);
          broadcastState();
        }
        sendResponse({ success: true, queueLength: store.downloadQueue.length });
      });
      return true;

    case 'move_queue_item':
      ensureInitialized().then(() => {
        const idx = store.downloadQueue.findIndex((item) => item && item.id === message.id);
        if (idx >= 0) {
          const targetIdx = message.direction === 'up' ? idx - 1 : idx + 1;
          if (targetIdx >= 0 && targetIdx < store.downloadQueue.length) {
            const tmp = store.downloadQueue[idx];
            store.downloadQueue[idx] = store.downloadQueue[targetIdx];
            store.downloadQueue[targetIdx] = tmp;
            syncQueueToState(true);
            broadcastState();
          }
        }
        sendResponse({ success: true });
      });
      return true;

    case 'clear_queue':
      ensureInitialized().then(() => {
        store.downloadQueue = [];
        syncQueueToState(true);
        broadcastState();
        sendResponse({ success: true });
      });
      return true;

    case 'start_queue':
      ensureInitialized().then(() => {
        if (store.activeJobs.size === 0 && store.startingCount === 0 && !store.downloadState.isUpdating && store.downloadQueue.length > 0) {
          store.isStoppingAll = false;
          store.batchStats = { totalStarted: 0, completed: 0, failed: 0, lastFilepath: null };
          const started = fillConcurrentSlots();
          sendResponse({ success: started });
        } else {
          sendResponse({ success: false });
        }
      });
      return true;

    case 'stop_download':
      ensureInitialized().then(() => {
        if (typeof message.jobId === 'number') {
          stopActiveJob(message.jobId, { saveRecording: Boolean(message.saveRecording), advanceQueue: true });
        } else if (message.saveRecording || message.mode === 'skip') {
          const firstJobId = store.activeJobs.keys().next().value;
          if (typeof firstJobId === 'number') {
            stopActiveJob(firstJobId, { saveRecording: Boolean(message.saveRecording), advanceQueue: true });
          } else {
            finalizeStoppedDownload();
          }
        } else {
          stopAllActiveJobs();
        }
      });
      break;

    case 'take_screenshot':
      ensureInitialized().then(() => handleScreenshotRequest(sender));
      break;

    case 'capture_frame_clipboard':
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs || tabs.length === 0) {
          sendResponse({ success: false, error: 'No active tab found' });
          return;
        }
        chrome.scripting.executeScript({
          target: { tabId: tabs[0].id, allFrames: true },
          func: captureVideoFrame,
          args: ['image/png']
        }, (results) => {
          if (chrome.runtime.lastError) {
            sendResponse({ success: false, error: chrome.runtime.lastError.message });
            return;
          }
          const capture = pickBestFrameResult(results);
          if (!capture || capture.error) {
            sendResponse({ success: false, error: capture?.error || 'No video found on current tab' });
            return;
          }
          sendResponse({
            success: true,
            imageData: capture.imageData,
            timestamp: capture.timestamp,
            title: capture.title
          });
        });
      });
      return true;

    case 'get_video_time':
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs || tabs.length === 0) {
          sendResponse({ error: 'No active tab found' });
          return;
        }
        chrome.scripting.executeScript({
          target: { tabId: tabs[0].id, allFrames: true },
          func: getCurrentVideoTime
        }, (results) => {
          if (chrome.runtime.lastError) {
            sendResponse({ error: chrome.runtime.lastError.message });
            return;
          }
          const result = pickBestFrameResult(results);
          sendResponse(result || { error: 'No active video found on current tab' });
        });
      });
      return true;

    case 'get_history':
      if (!chrome.storage?.local) {
        sendResponse([]);
        return true;
      }
      chrome.storage.local.get('downloadHistory').then((data) => {
        sendResponse(Array.isArray(data.downloadHistory) ? data.downloadHistory : []);
      }).catch(() => sendResponse([]));
      return true;

    case 'clear_history':
      if (!chrome.storage?.local) {
        sendResponse({ success: true });
        return true;
      }
      chrome.storage.local.set({ downloadHistory: [] }).then(() => {
        sendResponse({ success: true });
      }).catch(() => sendResponse({ success: false }));
      return true;

    case 'remove_history_item':
      if (!chrome.storage?.local) {
        sendResponse({ success: true, items: [] });
        return true;
      }
      chrome.storage.local.get('downloadHistory').then(async (data) => {
        const existing = Array.isArray(data.downloadHistory) ? data.downloadHistory : [];
        const updated = existing.filter((item) => {
          if (!item) return false;
          if (message.filepath) {
            return item.filepath !== message.filepath;
          }
          return item.timestamp !== message.timestamp;
        });
        await chrome.storage.local.set({ downloadHistory: updated });
        sendResponse({ success: true, items: updated });
      }).catch(() => sendResponse({ success: false }));
      return true;

    case 'play_file':
      ensureInitialized().then(() => {
        const targetPath = message.filepath || store.downloadState.downloadedFilePath;
        if (targetPath) {
          sendNativeMessage({ action: 'play_file', filepath: targetPath, downloadDir: store.downloadState.downloadDir || '' });
        }
      });
      break;

    case 'open_folder':
      ensureInitialized().then(() => {
        const targetPath = message.filepath || store.downloadState.downloadedFilePath;
        if (targetPath) {
          sendNativeMessage({ action: 'open_folder', filepath: targetPath, downloadDir: store.downloadState.downloadDir || '' });
        }
      });
      break;

    case 'reset_state':
      resetState().then(() => {
        broadcastState();
        sendResponse({ success: true });
      });
      return true;

    case 'update_ytdlp':
      ensureInitialized().then(() => startYtDlpUpdate());
      break;

    case 'install_or_update_tool':
      ensureInitialized().then(() => startToolUpdate(message.tool));
      break;

    case 'ig_resolve_post': {
      const post = extractInstagramPostMedia({
        shortcode: message.shortcode,
        apiJson: message.apiJson,
        htmlText: message.htmlText,
        domFallbackItems: message.domFallbackItems
      });
      sendResponse({ success: true, post });
      return true;
    }

    case 'ig_resolve_story': {
      const post = extractInstagramStoryMedia({
        username: message.username,
        storyId: message.storyId,
        isHighlight: Boolean(message.isHighlight),
        apiJson: message.apiJson,
        gqlJson: message.gqlJson,
        htmlText: message.htmlText,
        domFallbackItems: message.domFallbackItems
      });
      sendResponse({ success: true, post });
      return true;
    }

    case 'ig_download_media':
      ensureInitialized().then(async () => {
        const items = buildInstagramDownloadItems(message.post, message.selectedIndices);
        const tabId = sender.tab ? sender.tab.id : null;
        if (items.length === 0) {
          if (message.postUrl && /^https?:\/\//i.test(message.postUrl)) {
            const res = await dispatchDownloadRequest(
              {
                action: 'download',
                url: message.postUrl,
                format: 'mp4',
                quality: store.downloadState.mp4Quality || '1080p',
                downloadPlaylist: false,
                fromQuickAction: true,
                sourceTabId: tabId
              },
              tabId
            );
            sendResponse({
              success: Boolean(res?.success),
              fallbackYtDlp: true,
              queued: Boolean(res?.queued),
              position: res?.position,
              error: res?.error
            });
          } else {
            sendResponse({ success: false, error: 'No downloadable media found in this post.' });
          }
          return;
        }

        const timeoutMs = Math.min(300000, Math.max(30000, items.length * 30000));
        const { ok, response, error } = await callNativeHostOnce(
          {
            action: 'download_direct_media',
            items,
            downloadDir: store.downloadState.downloadDir || '',
            referer: 'https://www.instagram.com/',
            userAgent: typeof message.userAgent === 'string' ? message.userAgent : ''
          },
          timeoutMs
        );

        if (ok && response?.status === 'success') {
          const savedPaths = Array.isArray(response.filepaths) ? response.filepaths : [];
          if (savedPaths.length > 0) {
            const lastPath = savedPaths[savedPaths.length - 1];
            const lastKind = items[Math.min(items.length - 1, savedPaths.length - 1)]?.kind;
            await addToHistory({
              filepath: lastPath,
              format: lastKind === 'video' ? 'mp4' : 'img',
              audioFormat: '',
              quality: '',
              filesize: null
            });
          }
          sendResponse({
            success: true,
            count: response.count || savedPaths.length,
            filepaths: savedPaths,
            failed: response.failed || 0
          });
        } else {
          sendResponse({
            success: false,
            error: response?.message || error || 'Direct download failed.'
          });
        }
      });
      return true;
  }
});

chrome.commands?.onCommand?.addListener((command) => {
  ensureInitialized().then(async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTab = tabs?.[0];
    if (!activeTab || typeof activeTab.id !== 'number') return;

    if (command === 'save-screenshot') {
      handleScreenshotRequest({ tab: activeTab });
    } else if (command === 'copy-screenshot') {
      chrome.scripting.executeScript({
        target: { tabId: activeTab.id, allFrames: true },
        func: captureVideoFrame,
        args: ['image/png']
      }, (results) => {
        if (chrome.runtime.lastError) return;
        const capture = pickBestFrameResult(results);
        if (!capture || capture.error || !capture.imageData) {
          notifyTabOrDesktop(activeTab.id, capture?.error || 'No active video found on current tab', 'WEBDWNLDR');
          return;
        }
        chrome.scripting.executeScript({
          target: { tabId: activeTab.id },
          func: async (dataUrl) => {
            try {
              const resp = await fetch(dataUrl);
              const blob = await resp.blob();
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
              return { ok: true };
            } catch (err) {
              return { ok: false, error: err?.message || 'Clipboard write failed' };
            }
          },
          args: [capture.imageData]
        }, (copyRes) => {
          const ok = Boolean(copyRes?.[0]?.result?.ok);
          const msg = ok ? 'Frame copied to clipboard!' : (copyRes?.[0]?.result?.error || 'Clipboard copy failed');
          notifyTabOrDesktop(activeTab.id, msg, 'WEBDWNLDR');
        });
      });
    } else if (command === 'quick-download') {
      const tabUrl = activeTab.url || '';
      if (!/^https?:\/\//i.test(tabUrl)) return;
      const fmt = store.downloadState.format || 'mp4';
      const quality = fmt === 'mp3'
        ? (store.downloadState.mp3Quality || '320kbps')
        : (store.downloadState.mp4Quality || '1080p');
      const res = await dispatchDownloadRequest({
        action: 'download',
        url: tabUrl,
        format: fmt,
        audioFormat: store.downloadState.audioFormat || 'mp3',
        quality,
        includeSubtitles: Boolean(store.downloadState.includeSubtitles),
        subtitleLangs: store.downloadState.subtitleLangs || 'en',
        embedSubtitles: Boolean(store.downloadState.embedSubtitles),
        downloadPlaylist: false,
        skipSponsors: Boolean(store.downloadState.skipSponsors),
        sponsorBlockCategories: store.downloadState.sponsorBlockCategories || ['sponsor'],
        embedChapters: Boolean(store.downloadState.embedChapters),
        preferH264: Boolean(store.downloadState.preferH264),
        useBrowserCookies: store.downloadState.useBrowserCookies !== false,
        useYouTubeCookies: Boolean(store.downloadState.useYouTubeCookies),
        concurrentFragments: store.downloadState.concurrentFragments ?? 'auto',
        downloadDir: store.downloadState.downloadDir || '',
        fromQuickAction: true,
        sourceTabId: activeTab.id
      }, activeTab.id);
      if (res?.queued) {
        notifyTabOrDesktop(activeTab.id, `Added to queue (#${res.position})!`, 'WEBDWNLDR');
      } else if (res?.success) {
        notifyTabOrDesktop(activeTab.id, 'Download started!', 'WEBDWNLDR');
      } else if (res?.error) {
        notifyTabOrDesktop(activeTab.id, res.error, 'WEBDWNLDR');
      }
    }
  });
});
