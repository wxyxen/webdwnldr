import { applyAdaptiveUi } from './adaptive.js';
import { createSvgIcon } from './dom.js';
import { closeInlinePreview, openInlinePreview } from './preview.js';
import { uiState } from './state.js';

export const clearStreamSelection = (dom) => {
  uiState.selectedSniffedStream = null;
  dom.detectedStreamsSection.querySelectorAll('.stream-select-btn.selected').forEach((el) => {
    el.classList.remove('selected');
  });
};

export const selectStream = (dom, stream, { silentStatus = false } = {}) => {
  clearStreamSelection(dom);
  uiState.selectedCustomFormat = null;
  uiState.inspectedInfo = null;
  dom.inspectPanel.classList.add('hidden');
  if (dom.quickSubtitlesChips) {
    dom.quickSubtitlesChips.textContent = '';
    dom.quickSubtitlesChips.classList.add('hidden');
  }
  if (dom.quickSubtitlesStatus) {
    dom.quickSubtitlesStatus.textContent = 'Comma-separated language codes (includes auto-captions)';
  }
  uiState.selectedSniffedStream = stream;
  dom.urlInput.value = stream.url;

  dom.detectedStreamsSection.querySelectorAll('.stream-select-btn').forEach((btn) => {
    if (btn.dataset.url === stream.url) {
      btn.classList.add('selected');
    }
  });

  if (!silentStatus) {
    const targetFmt = uiState.currentFormat === 'mp3' ? 'MP3' : 'MP4';
    dom.statusDiv.textContent = `Selected: ${stream.displayTitle || stream.sourceName} — ready to Download ${targetFmt}`;
    dom.statusDiv.style.color = 'var(--success)';
  }
  applyAdaptiveUi(dom);
  dom.urlInput.dispatchEvent(new CustomEvent('url-context-updated'));
};

export const createStreamRowElement = (dom, stream) => {
  const row = document.createElement('div');
  row.className = 'stream-row';

  const selectBtn = document.createElement('button');
  selectBtn.type = 'button';
  selectBtn.className = 'stream-select-btn';
  selectBtn.dataset.url = stream.url;
  selectBtn.title = stream.url;
  if (uiState.selectedSniffedStream && uiState.selectedSniffedStream.url === stream.url) {
    selectBtn.classList.add('selected');
  }

  const badge = document.createElement('span');
  badge.className = `stream-badge ${stream.badgeClass || 'badge-video'}`;
  badge.textContent = stream.badgeText || (stream.kind || 'VIDEO').toUpperCase();

  const textCol = document.createElement('div');
  textCol.className = 'stream-text-col';

  const titleEl = document.createElement('div');
  titleEl.className = 'stream-title';
  titleEl.textContent = stream.displayTitle || stream.sourceName || stream.url;

  const subEl = document.createElement('div');
  subEl.className = 'stream-sub';
  subEl.textContent = stream.displayMeta || stream.sourceName || '';

  textCol.appendChild(titleEl);
  if (subEl.textContent) {
    textCol.appendChild(subEl);
  }

  selectBtn.appendChild(badge);
  selectBtn.appendChild(textCol);

  selectBtn.addEventListener('click', () => {
    selectStream(dom, stream);
    if (
      uiState.activePreviewStream &&
      uiState.activePreviewStream.url !== stream.url &&
      !dom.streamPreviewCard.classList.contains('hidden')
    ) {
      openInlinePreview(dom, stream);
    }
  });

  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'stream-preview-btn';
  previewBtn.dataset.url = stream.url;
  previewBtn.title = 'Preview stream';
  if (uiState.activePreviewStream && uiState.activePreviewStream.url === stream.url) {
    previewBtn.classList.add('active');
  }
  previewBtn.appendChild(createSvgIcon('play'));

  previewBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (
      uiState.activePreviewStream &&
      uiState.activePreviewStream.url === stream.url &&
      !dom.streamPreviewCard.classList.contains('hidden')
    ) {
      closeInlinePreview(dom);
      return;
    }
    selectStream(dom, stream);
    openInlinePreview(dom, stream);
  });

  row.appendChild(selectBtn);
  row.appendChild(previewBtn);
  return row;
};

export const renderDetectedStreams = (dom, streams) => {
  const list = Array.isArray(streams) ? streams : [];
  uiState.detectedStreamsData = list;
  dom.detectedStreamsList.textContent = '';
  dom.subTracksList.textContent = '';

  if (list.length === 0) {
    dom.detectedStreamsSection.classList.add('hidden');
    dom.toggleSubTracksBtn.classList.add('hidden');
    dom.subTracksList.classList.add('hidden');
    closeInlinePreview(dom);
    clearStreamSelection(dom);
    applyAdaptiveUi(dom);
    return;
  }

  let primary = list.filter((s) => !s.meta?.isSubTrack);
  let subTracks = list.filter((s) => Boolean(s.meta?.isSubTrack));
  if (primary.length === 0) {
    primary = list;
    subTracks = [];
  }

  dom.detectedStreamsTitle.textContent = primary.length === 1 && subTracks.length > 0
    ? 'Detected Stream (1)'
    : `Detected Streams (${primary.length})`;

  for (const stream of primary) {
    dom.detectedStreamsList.appendChild(createStreamRowElement(dom, stream));
  }

  if (subTracks.length > 0) {
    dom.subTracksToggleLabel.textContent = `Other tracks (${subTracks.length})`;
    dom.toggleSubTracksBtn.classList.remove('hidden');
    dom.toggleSubTracksBtn.classList.toggle('expanded', uiState.subTracksExpanded);
    dom.subTracksList.classList.toggle('hidden', !uiState.subTracksExpanded);
    for (const sub of subTracks) {
      dom.subTracksList.appendChild(createStreamRowElement(dom, sub));
    }
  } else {
    dom.toggleSubTracksBtn.classList.add('hidden');
    dom.subTracksList.classList.add('hidden');
  }

  applyAdaptiveUi(dom);
};

export const loadDetectedStreams = (dom, { skipAutoFill = false } = {}) => {
  chrome.runtime.sendMessage({ action: 'get_tab_streams' }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    uiState.activeTabId = typeof res.tabId === 'number' ? res.tabId : null;
    uiState.activeTabUrl = res.tabUrl || '';
    uiState.activeTabTitle = res.pageTitle || '';
    uiState.activeTabIsYouTube = Boolean(res.isYouTube);
    uiState.activeTabIsNativeSite = Boolean(res.isNativeSite);
    uiState.activeTabNativeSiteName = res.nativeSiteName || '';
    uiState.activeTabHasVideo = Boolean(res.hasVideoOnPage);

    const list = Array.isArray(res.streams) ? res.streams : [];
    renderDetectedStreams(dom, list);

    const isUrlAlreadyActiveOrQueued = (targetUrl) => {
      if (!targetUrl) return false;
      if (uiState.cachedState?.activeJob?.url === targetUrl) return true;
      if (Array.isArray(uiState.cachedState?.activeJobs) && uiState.cachedState.activeJobs.some((j) => j && j.url === targetUrl)) {
        return true;
      }
      if (Array.isArray(uiState.cachedState?.queue) && uiState.cachedState.queue.some((q) => q && q.url === targetUrl)) {
        return true;
      }
      if (Array.isArray(uiState.cachedState?.pausedJobs) && uiState.cachedState.pausedJobs.some((p) => p && p.url === targetUrl)) {
        return true;
      }
      return false;
    };

    const canAutoFill = !skipAutoFill && uiState.cachedState?.autoFillUrl !== false && !uiState.cachedState?.isComplete && !dom.urlInput.value.trim();
    let dispatchedContextUpdate = false;
    if (canAutoFill && res.isAutoFillableUrl && res.tabUrl && !isUrlAlreadyActiveOrQueued(res.tabUrl)) {
      clearStreamSelection(dom);
      dom.urlInput.value = res.tabUrl;
      try {
        const parsed = new URL(res.tabUrl);
        if (uiState.activeTabIsYouTube && parsed.pathname === '/playlist' && !dom.downloadPlaylistCheckbox.checked) {
          dom.downloadPlaylistCheckbox.checked = true;
          chrome.runtime.sendMessage({
            action: 'setting_changed',
            newSettings: { downloadPlaylist: true }
          });
        }
      } catch {}
      applyAdaptiveUi(dom);
    } else if (
      !uiState.activeTabIsNativeSite &&
      list.length > 0 &&
      !dom.urlInput.value.trim() &&
      !uiState.cachedState?.isComplete
    ) {
      const primary = list.filter((s) => !s.meta?.isSubTrack);
      const best = primary[0] || list[0];
      if (best && !isUrlAlreadyActiveOrQueued(best.url)) {
        selectStream(dom, best, { silentStatus: true });
        dispatchedContextUpdate = true;
        if (dom.statusDiv.textContent === 'Ready') {
          dom.statusDiv.textContent = `Detected: ${best.displayTitle || best.sourceName}`;
        }
      } else {
        applyAdaptiveUi(dom);
      }
    } else {
      applyAdaptiveUi(dom);
    }
    if (!dispatchedContextUpdate) {
      dom.urlInput.dispatchEvent(new CustomEvent('url-context-updated'));
    }
  });
};
