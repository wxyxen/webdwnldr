import {
  INSPECT_DNR_RULE_BASE,
  MAX_STREAMS_PER_TAB,
  PREVIEW_POPUP_DNR_RULE_ID,
  PREVIEW_WINDOW_DNR_RULE_ID,
  SNIFF_RESOURCE_TYPES
} from './constants.js';
import { applyScopedHeaderRule, buildEffectiveHeaders, removeScopedHeaderRule } from './cookies.js';
import { ensureInitialized, saveWindowSessionState } from './session.js';
import {
  classifyMediaCandidate,
  enrichStreamDisplayFields,
  formatDurationHms,
  isSameOrExpandedPage,
  isYouTubeDomain,
  looksLikeAudioFilename,
  normalizePageUrlKey,
  normalizeUrlPathKey,
  parseHlsManifest,
  parseTotalSize,
  roleSortRank
} from './sites.js';
import { store } from './store.js';

export const schedulePersistTabStreams = () => {
  if (store.streamsSaveTimer) return;
  store.streamsSaveTimer = setTimeout(() => {
    store.streamsSaveTimer = null;
    if (chrome.storage?.session) {
      chrome.storage.session.set({ tabStreams: store.tabStreams, tabLastUrls: store.tabLastUrls }).catch(() => {});
    }
  }, 300);
};

export const sanitizeStreamsForUi = (list) => {
  return (Array.isArray(list) ? list : []).map((rawItem) => {
    const s = rawItem.displayTitle ? rawItem : enrichStreamDisplayFields({ ...rawItem });
    const meta = s.meta || {};
    return {
      url: s.url,
      kind: s.kind,
      priority: s.priority,
      totalSize: s.totalSize,
      label: s.label,
      sourceName: s.sourceName,
      badgeText: s.badgeText,
      badgeClass: s.badgeClass,
      displayTitle: s.displayTitle,
      displayMeta: s.displayMeta,
      capturedAt: s.capturedAt,
      meta: {
        inspected: Boolean(meta.inspected),
        role: meta.role || '',
        resolutions: Array.isArray(meta.resolutions) ? meta.resolutions : [],
        maxResolution: meta.maxResolution || '',
        maxQualityLabel: meta.maxQualityLabel || '',
        durationSec: meta.durationSec || null,
        durationText: meta.durationText || '',
        hasSubtitles: Boolean(meta.hasSubtitles),
        isSubTrack: Boolean(meta.isSubTrack),
        isLive: Boolean(meta.isLive)
      }
    };
  });
};

export const reconcileTabStreams = (tabId) => {
  const key = String(tabId);
  const list = store.tabStreams[key];
  if (!Array.isArray(list) || list.length === 0) return [];

  for (const item of list) {
    if (!item.meta) item.meta = {};
    item.meta.isSubTrack = false;
    item.meta.parentMasterUrl = null;
  }

  const masters = list.filter((item) => item.meta?.role === 'master');
  for (const master of masters) {
    const childExact = new Set(master.meta.childUrls || []);
    const childPath = new Set((master.meta.childUrls || []).map(normalizeUrlPathKey));
    const audioExact = new Set(master.meta.childAudioUrls || []);
    const audioPath = new Set((master.meta.childAudioUrls || []).map(normalizeUrlPathKey));
    const subExact = new Set(master.meta.childSubtitleUrls || []);
    const subPath = new Set((master.meta.childSubtitleUrls || []).map(normalizeUrlPathKey));
    const variantRes = master.meta.variantResolutions || {};

    for (const item of list) {
      if (item.url === master.url) continue;
      const itemPath = normalizeUrlPathKey(item.url);
      if (childExact.has(item.url) || childPath.has(itemPath)) {
        item.meta.isSubTrack = true;
        item.meta.parentMasterUrl = master.url;

        if (audioExact.has(item.url) || audioPath.has(itemPath)) {
          item.meta.role = 'audio';
        } else if (subExact.has(item.url) || subPath.has(itemPath)) {
          item.meta.role = 'subtitle';
        } else {
          item.meta.role = 'video';
          const vRes = variantRes[itemPath];
          if (vRes && !item.meta.maxQualityLabel) {
            item.meta.maxResolution = vRes.resolution;
            item.meta.maxQualityLabel = vRes.label;
          }
        }

        if (!master.meta.durationSec && item.meta.durationSec) {
          master.meta.durationSec = item.meta.durationSec;
          master.meta.durationText = item.meta.durationText || formatDurationHms(item.meta.durationSec);
        }
      }
    }
  }

  for (const item of list) {
    enrichStreamDisplayFields(item);
  }

  list.sort((a, b) => {
    const subA = a.meta?.isSubTrack ? 1 : 0;
    const subB = b.meta?.isSubTrack ? 1 : 0;
    if (subA !== subB) return subA - subB;

    const rankA = roleSortRank(a);
    const rankB = roleSortRank(b);
    if (rankA !== rankB) return rankA - rankB;

    const durA = a.meta?.durationSec || 0;
    const durB = b.meta?.durationSec || 0;
    if (durB !== durA) return durB - durA;

    if ((b.totalSize || 0) !== (a.totalSize || 0)) return (b.totalSize || 0) - (a.totalSize || 0);
    return (b.capturedAt || 0) - (a.capturedAt || 0);
  });

  store.tabStreams[key] = list.slice(0, MAX_STREAMS_PER_TAB);
  return store.tabStreams[key];
};

export const fetchManifestText = async (url, headers = {}) => {
  const ruleId = INSPECT_DNR_RULE_BASE + (store.nextInspectRuleOffset % 100);
  store.nextInspectRuleOffset += 1;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);

  try {
    if (headers?.Referer || headers?.Origin) {
      await applyScopedHeaderRule(ruleId, headers, url, 2);
    }
    const resp = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal
    });
    if (!resp.ok) return null;
    const text = await resp.text();
    return text.length > 524288 ? text.slice(0, 524288) : text;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    await removeScopedHeaderRule(ruleId);
  }
};

export const inspectHlsStream = async (tabId, streamUrl) => {
  const inspKey = `${tabId}:${streamUrl}`;
  if (store.inFlightInspections.has(inspKey)) return;
  store.inFlightInspections.add(inspKey);

  try {
    const key = String(tabId);
    const list = store.tabStreams[key];
    const target = Array.isArray(list) ? list.find((s) => s.url === streamUrl) : null;
    if (!target) return;
    if (target.meta?.inspected) return;

    const effectiveHeaders = await buildEffectiveHeaders(target, tabId);
    const text = await fetchManifestText(streamUrl, effectiveHeaders);
    const parsed = parseHlsManifest(text, streamUrl);
    if (!parsed) {
      if (text && /^(?:<!doctype\s+html|<html\b)/i.test(text.trimStart())) {
        const latest = store.tabStreams[key];
        if (Array.isArray(latest)) {
          store.tabStreams[key] = latest.filter((s) => s.url !== streamUrl);
          reconcileTabStreams(tabId);
          schedulePersistTabStreams();
          chrome.runtime.sendMessage({
            action: 'tab_streams_updated',
            tabId,
            streams: sanitizeStreamsForUi(store.tabStreams[key])
          }).catch(() => {});
        }
        return;
      }
      target.meta = { ...(target.meta || {}), inspected: true };
      reconcileTabStreams(tabId);
      schedulePersistTabStreams();
      return;
    }

    if (parsed.isMaster && !parsed.durationSec) {
      const siblingWithDur = (store.tabStreams[key] || []).find((s) => {
        if (s.url === streamUrl || !s.meta?.durationSec) return false;
        const p = normalizeUrlPathKey(s.url);
        return (parsed.childVariantUrls || []).some((cu) => cu === s.url || normalizeUrlPathKey(cu) === p);
      });
      if (siblingWithDur) {
        parsed.durationSec = siblingWithDur.meta.durationSec;
        parsed.durationText = siblingWithDur.meta.durationText || formatDurationHms(parsed.durationSec);
      } else if (parsed.firstVariantUrl) {
        const variantText = await fetchManifestText(parsed.firstVariantUrl, effectiveHeaders);
        const variantParsed = parseHlsManifest(variantText, parsed.firstVariantUrl);
        if (variantParsed?.durationSec) {
          parsed.durationSec = variantParsed.durationSec;
          parsed.durationText = variantParsed.durationText;
          parsed.isLive = variantParsed.isLive;
        }
      }
    }

    const latestList = store.tabStreams[key];
    const currentTarget = Array.isArray(latestList) ? latestList.find((s) => s.url === streamUrl) : null;
    if (!currentTarget) return;

    currentTarget.meta = {
      ...(currentTarget.meta || {}),
      ...parsed,
      inspected: true
    };
    reconcileTabStreams(tabId);
    schedulePersistTabStreams();

    chrome.runtime.sendMessage({
      action: 'tab_streams_updated',
      tabId,
      streams: sanitizeStreamsForUi(store.tabStreams[key])
    }).catch(() => {});
  } finally {
    store.inFlightInspections.delete(inspKey);
  }
};

export const prunePendingHeaders = () => {
  const now = Date.now();
  if (store.pendingReqHeaders.size > 300) {
    for (const [reqId, info] of store.pendingReqHeaders.entries()) {
      if (now - info.ts > 30000 || store.pendingReqHeaders.size > 300) {
        store.pendingReqHeaders.delete(reqId);
      } else {
        break;
      }
    }
  }
};

export const recordSniffedStream = async (tabId, url, contentType, totalSize, capturedHeaders) => {
  const classified = classifyMediaCandidate(url, contentType, totalSize);
  if (!classified) return;

  await ensureInitialized();
  const key = String(tabId);
  const existingList = Array.isArray(store.tabStreams[key]) ? [...store.tabStreams[key]] : [];
  const now = Date.now();

  const existingIdx = existingList.findIndex((item) => item.url === url);
  if (existingIdx >= 0) {
    const prev = existingList[existingIdx];
    const mergedHeaders = { ...(prev.headers || {}), ...(capturedHeaders || {}) };
    const finalSize = totalSize || prev.totalSize;
    const updated = enrichStreamDisplayFields({
      ...prev,
      totalSize: finalSize,
      headers: mergedHeaders,
      capturedAt: now
    });
    existingList[existingIdx] = updated;
  } else {
    const initialRole = classified.kind === 'audio' || looksLikeAudioFilename(url) ? 'audio' : '';
    const newItem = enrichStreamDisplayFields({
      url,
      kind: classified.kind,
      priority: classified.priority,
      totalSize,
      headers: capturedHeaders || {},
      capturedAt: now,
      meta: { role: initialRole }
    });
    existingList.push(newItem);
  }

  store.tabStreams[key] = existingList;
  reconcileTabStreams(tabId);
  schedulePersistTabStreams();
};

export const registerSnifferListeners = () => {
  const sniffFilter = {
    urls: ['<all_urls>'],
    types: Array.from(SNIFF_RESOURCE_TYPES)
  };

  if (chrome.webRequest?.onBeforeSendHeaders) {
    chrome.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        if (details.tabId < 0) return;
        if (!SNIFF_RESOURCE_TYPES.has(details.type)) return;
        if (!details.url || !details.url.startsWith('http')) return;
        if (isYouTubeDomain(details.url)) return;

        const hdrs = {};
        for (const h of details.requestHeaders || []) {
          const lower = h.name.toLowerCase();
          if (lower === 'referer' && h.value) hdrs.Referer = h.value;
          else if (lower === 'origin' && h.value) hdrs.Origin = h.value;
          else if (lower === 'user-agent' && h.value) hdrs['User-Agent'] = h.value;
          else if (lower === 'cookie' && h.value) hdrs.Cookie = h.value;
        }
        if (!hdrs.Referer && details.initiator && details.initiator.startsWith('http')) {
          hdrs.Referer = details.initiator + '/';
        }

        prunePendingHeaders();
        store.pendingReqHeaders.set(details.requestId, { hdrs, ts: Date.now() });
      },
      sniffFilter,
      ['requestHeaders', 'extraHeaders']
    );
  }

  if (chrome.webRequest?.onHeadersReceived) {
    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
        const pending = store.pendingReqHeaders.get(details.requestId);
        if (pending) {
          store.pendingReqHeaders.delete(details.requestId);
        }

        if (details.tabId < 0) return;
        if (!SNIFF_RESOURCE_TYPES.has(details.type)) return;
        if (details.statusCode < 200 || details.statusCode >= 300) return;
        if (!details.url || !details.url.startsWith('http')) return;
        if (isYouTubeDomain(details.url)) return;

        let contentType = '';
        let contentLength = null;
        let contentRange = null;
        for (const h of details.responseHeaders || []) {
          const lower = h.name.toLowerCase();
          if (lower === 'content-type' && h.value) contentType = h.value;
          else if (lower === 'content-length' && h.value) contentLength = h.value;
          else if (lower === 'content-range' && h.value) contentRange = h.value;
        }

        const totalSize = parseTotalSize(contentRange, contentLength);
        recordSniffedStream(details.tabId, details.url, contentType, totalSize, pending?.hdrs || {});
      },
      sniffFilter,
      ['responseHeaders', 'extraHeaders']
    );
  }

  if (chrome.webRequest?.onErrorOccurred) {
    chrome.webRequest.onErrorOccurred.addListener(
      (details) => {
        store.pendingReqHeaders.delete(details.requestId);
      },
      sniffFilter
    );
  }

  chrome.tabs?.onRemoved?.addListener((tabId) => {
    ensureInitialized().then(() => {
      const key = String(tabId);
      let changed = false;
      if (store.tabStreams[key]) {
        delete store.tabStreams[key];
        changed = true;
      }
      if (store.tabLastUrls[key]) {
        delete store.tabLastUrls[key];
        changed = true;
      }
      if (changed) {
        schedulePersistTabStreams();
      }
    });
  });

  chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
    if (changeInfo.url) {
      ensureInitialized().then(() => {
        const key = String(tabId);
        const nextKey = normalizePageUrlKey(changeInfo.url);
        let prevKey = store.tabLastUrls[key] || '';

        let samePage = isSameOrExpandedPage(prevKey, nextKey, changeInfo.status);
        if (!samePage && !prevKey && Array.isArray(store.tabStreams[key]) && store.tabStreams[key].length > 0 && nextKey) {
          samePage = store.tabStreams[key].some((s) => {
            const refKey = normalizePageUrlKey(s?.headers?.Referer || '');
            return refKey && isSameOrExpandedPage(refKey, nextKey, changeInfo.status);
          });
        }

        if (nextKey) {
          store.tabLastUrls[key] = nextKey;
        } else {
          delete store.tabLastUrls[key];
        }

        if (!samePage && store.tabStreams[key]) {
          delete store.tabStreams[key];
        }
        schedulePersistTabStreams();
      });
    }
  });

  chrome.windows?.onRemoved?.addListener((windowId) => {
    ensureInitialized().then(() => {
      if (windowId === store.logsWindowId) {
        store.logsWindowId = null;
        saveWindowSessionState();
      } else if (windowId === store.previewWindowId) {
        store.previewWindowId = null;
        store.activeWindowPreview = null;
        saveWindowSessionState();
        removeScopedHeaderRule(PREVIEW_WINDOW_DNR_RULE_ID);
      }
    });
  });

  chrome.runtime.onConnect?.addListener((port) => {
    if (port.name === 'popup-preview') {
      port.onDisconnect.addListener(() => {
        removeScopedHeaderRule(PREVIEW_POPUP_DNR_RULE_ID);
      });
    } else if (port.name === 'window-preview') {
      port.onDisconnect.addListener(() => {
        removeScopedHeaderRule(PREVIEW_WINDOW_DNR_RULE_ID);
      });
    }
  });
};
