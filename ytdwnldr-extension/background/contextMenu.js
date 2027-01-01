import { ensureInitialized, notifyTabOrDesktop } from './session.js';
import { store } from './store.js';

export const CTX_ROOT = 'webdwnldr-root';
export const CTX_DOWNLOAD_MP4 = 'webdwnldr-dl-mp4';
export const CTX_DOWNLOAD_AUDIO = 'webdwnldr-dl-audio';
export const CTX_QUEUE = 'webdwnldr-queue';

const VALID_MENU_IDS = new Set([CTX_DOWNLOAD_MP4, CTX_DOWNLOAD_AUDIO, CTX_QUEUE]);

export const resolveContextMenuTargetUrl = (info, tab) => {
  const candidates = [info?.linkUrl, info?.srcUrl, info?.pageUrl, tab?.url];
  for (const raw of candidates) {
    const val = typeof raw === 'string' ? raw.trim() : '';
    if (/^https?:\/\//i.test(val)) {
      return val;
    }
  }
  return '';
};

const ignoreLastError = () => {
  void chrome.runtime?.lastError;
};

export const setupContextMenus = () => {
  if (!chrome.contextMenus?.removeAll || !chrome.contextMenus?.create) return;
  const contexts = ['link', 'video', 'audio', 'page'];
  const documentUrlPatterns = ['http://*/*', 'https://*/*'];

  chrome.contextMenus.removeAll(() => {
    ignoreLastError();
    chrome.contextMenus.create(
      {
        id: CTX_ROOT,
        title: 'WEBDWNLDR',
        contexts,
        documentUrlPatterns
      },
      ignoreLastError
    );
    chrome.contextMenus.create(
      {
        id: CTX_DOWNLOAD_MP4,
        parentId: CTX_ROOT,
        title: 'Download Video (MP4)',
        contexts,
        documentUrlPatterns
      },
      ignoreLastError
    );
    chrome.contextMenus.create(
      {
        id: CTX_DOWNLOAD_AUDIO,
        parentId: CTX_ROOT,
        title: 'Download Audio',
        contexts,
        documentUrlPatterns
      },
      ignoreLastError
    );
    chrome.contextMenus.create(
      {
        id: CTX_QUEUE,
        parentId: CTX_ROOT,
        title: 'Add to Queue',
        contexts,
        documentUrlPatterns
      },
      ignoreLastError
    );
  });
};

export const registerContextMenuListeners = (dispatchDownloadRequest) => {
  chrome.runtime.onInstalled?.addListener(() => setupContextMenus());
  chrome.runtime.onStartup?.addListener(() => setupContextMenus());

  chrome.contextMenus?.onClicked?.addListener(async (info, tab) => {
    if (!VALID_MENU_IDS.has(info?.menuItemId)) return;
    await ensureInitialized();

    const targetUrl = resolveContextMenuTargetUrl(info, tab);
    if (!targetUrl) return;

    const savedAudioFmt = store.downloadState.audioFormat || 'mp3';
    let format = store.downloadState.format || 'mp4';
    let audioFormat = savedAudioFmt;
    let quality = '';
    let enqueueOnly = false;

    if (info.menuItemId === CTX_DOWNLOAD_MP4) {
      format = 'mp4';
      quality = store.downloadState.mp4Quality || '1080p';
    } else if (info.menuItemId === CTX_DOWNLOAD_AUDIO) {
      format = 'mp3';
      audioFormat = savedAudioFmt;
      quality = savedAudioFmt === 'mp3' ? (store.downloadState.mp3Quality || '320kbps') : '';
    } else {
      enqueueOnly = true;
      if (format === 'mp3') {
        quality = savedAudioFmt === 'mp3' ? (store.downloadState.mp3Quality || '320kbps') : '';
      } else {
        quality = store.downloadState.mp4Quality || '1080p';
      }
    }

    const tabId = typeof tab?.id === 'number' ? tab.id : null;
    const payload = {
      action: 'download',
      url: targetUrl,
      format,
      audioFormat,
      quality,
      enqueueOnly,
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
      sourceTabId: tabId
    };

    if (tabId !== null) {
      const candidates = store.tabStreams[String(tabId)] || [];
      const matched = candidates.find((s) => s.url === targetUrl);
      if (matched) {
        payload.isSniffedStream = true;
        payload.sniffedStreamUrl = matched.url;
        payload.sniffedStreamKind = matched.kind;
        if (tab?.title) {
          payload.suggestedTitle = tab.title;
        }
      }
    }

    const res = await dispatchDownloadRequest(payload, tabId);
    const toast = res?.queued
      ? `Added to queue (#${res.position})!`
      : (res?.success ? 'Download started!' : (res?.error || 'Failed to start download.'));
    notifyTabOrDesktop(tabId, toast, 'WEBDWNLDR');
  });
};
