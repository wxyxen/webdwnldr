import { applyAdaptiveUi, computeUiMode, setActiveSettingsTab, setSettingsOpen } from './adaptive.js';
import { runDiagnostics } from './diagnostics.js';
import { closeInlinePreview } from './preview.js';
import { loadHistory, renderHistory, updateHistoryHeader } from './queueHistory.js';
import { uiState } from './state.js';
import { clearStreamSelection, loadDetectedStreams } from './streams.js';
import {
  buildSubtitleChipDisplayMap,
  clampTrimRange,
  detectNativeSiteLabel,
  estimateDownloadTimeLabel,
  formatBytesCompact,
  formatTrimTimestamp,
  formatVideoDuration,
  isAnyYouTubeUrl,
  isFetchableUrl,
  isSupportedYouTubeUrl,
  parseBatchUrls,
  timeToSeconds,
  toggleSubtitleLangToken,
  validateTimeFormat
} from './utils.js';

const isLiveChannelUrl = (urlStr) => {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const segs = (parsed.pathname || '/').split('/').filter(Boolean);
    if (segs.length === 0) return false;
    const first = segs[0].toLowerCase();
    const second = (segs[1] || '').toLowerCase();
    if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) {
      if (host === 'clips.twitch.tv') return false;
      if (['videos', 'clip', 'directory', 'downloads', 'settings'].includes(first)) return false;
      if (['videos', 'clip'].includes(second)) return false;
      return true;
    }
    if (host === 'kick.com' || host.endsWith('.kick.com')) {
      if (['video', 'videos', 'clips', 'categories', 'browse'].includes(first)) return false;
      if (['video', 'videos', 'clips'].includes(second)) return false;
      return true;
    }
  } catch {}
  return false;
};

const resetQuickSubtitlesUi = (dom) => {
  if (dom.quickSubtitlesChips) {
    dom.quickSubtitlesChips.textContent = '';
    dom.quickSubtitlesChips.classList.add('hidden');
  }
  if (dom.quickSubtitlesStatus) {
    dom.quickSubtitlesStatus.textContent = 'Comma-separated language codes (includes auto-captions)';
  }
};

const getSelectedSubtitleLangSet = (dom) => new Set(
  (dom.quickSubtitleLangsInput.value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const syncQuickSubtitleChipHighlights = (dom) => {
  const currentLangs = getSelectedSubtitleLangSet(dom);
  [dom.quickSubtitlesChips, dom.inspectSubtitlesGroup].forEach((container) => {
    container?.querySelectorAll('.inspect-chip').forEach((chip) => {
      const lang = chip.dataset.lang || chip.textContent.trim();
      chip.classList.toggle('active', currentLangs.has(lang));
    });
  });
};

const toggleSubtitleLanguageChip = (dom, lang) => {
  const { value: nextVal, added } = toggleSubtitleLangToken(
    dom.quickSubtitleLangsInput.value,
    lang,
    uiState.inspectedInfo?.subtitleLangs || []
  );
  dom.quickSubtitleLangsInput.value = nextVal;
  dom.subtitleLangsInput.value = nextVal;
  const newSettings = { subtitleLangs: nextVal };
  if (added && !dom.includeSubtitlesCheckbox.checked) {
    dom.includeSubtitlesCheckbox.checked = true;
    dom.subtitleControls.classList.toggle('hidden', uiState.currentFormat === 'mp3');
    newSettings.includeSubtitles = true;
  }
  syncQuickSubtitleChipHighlights(dom);
  chrome.runtime.sendMessage({ action: 'setting_changed', newSettings });
};

const appendSubtitleChips = (dom, container, subLangs, subtitleNames = {}) => {
  const currentLangs = getSelectedSubtitleLangSet(dom);
  const items = buildSubtitleChipDisplayMap(subLangs, subtitleNames);
  for (const { lang, label, tooltip } of items) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'inspect-chip';
    chip.dataset.lang = lang;
    if (currentLangs.has(lang)) chip.classList.add('active');
    chip.textContent = label;
    chip.title = tooltip;
    chip.addEventListener('click', () => toggleSubtitleLanguageChip(dom, lang));
    container.appendChild(chip);
  }
};

const renderQuickSubtitles = (dom, info) => {
  if (!dom.quickSubtitlesChips || !dom.quickSubtitlesStatus) return;
  dom.quickSubtitlesChips.textContent = '';

  const subLangs = Array.isArray(info?.subtitleLangs) ? info.subtitleLangs : [];
  const autoCount = Number(info?.autoCaptionCount) || 0;

  if (subLangs.length > 0) {
    appendSubtitleChips(dom, dom.quickSubtitlesChips, subLangs, info?.subtitleNames || {});
    dom.quickSubtitlesChips.classList.remove('hidden');
    dom.quickSubtitlesStatus.textContent = autoCount > 0
      ? `Available subtitles (click to toggle) • +${autoCount} auto-captions`
      : 'Available subtitles (click to toggle)';
  } else {
    dom.quickSubtitlesChips.classList.add('hidden');
    dom.quickSubtitlesStatus.textContent = autoCount > 0
      ? `No manual subtitles • ${autoCount} auto-caption languages available`
      : 'No subtitles found for this video';
  }
};

let cropResolvedUrl = '';
let cropDurationDebounceTimer = null;

const updateCropSliderVisuals = (dom) => {
  const total = Number(uiState.cropDurationSec);
  if (!Number.isFinite(total) || total <= 0) return;
  const startVal = Number(dom.cropStartRange.value);
  const endVal = Number(dom.cropEndRange.value);
  const startPct = Math.max(0, Math.min(100, (startVal / total) * 100));
  const endPct = Math.max(0, Math.min(100, (endVal / total) * 100));

  dom.cropSliderFill.style.left = `${startPct}%`;
  dom.cropSliderFill.style.right = `${100 - endPct}%`;
  const edgeThreshold = Math.max(2, Math.round(total * 0.05));
  dom.cropStartRange.style.zIndex = startVal >= total - edgeThreshold ? '4' : '2';
  dom.cropEndRange.style.zIndex = '3';

  const selectedLen = Math.max(0, Math.round(endVal - startVal));
  dom.cropSelectionDuration.textContent = `Selected ${formatTrimTimestamp(selectedLen)}`;
  dom.cropTotalDuration.textContent = `Total ${formatTrimTimestamp(total)}`;
};

const syncCropSliderFromInputs = (dom) => {
  const total = Number(uiState.cropDurationSec);
  if (!Number.isFinite(total) || total <= 0) return;

  const rawStart = dom.cropStartInput.value.trim();
  const rawEnd = dom.cropEndInput.value.trim();
  const parsedStart = rawStart && validateTimeFormat(rawStart) ? timeToSeconds(rawStart) : 0;
  const parsedEnd = rawEnd && validateTimeFormat(rawEnd) ? timeToSeconds(rawEnd) : total;
  const { start, end } = clampTrimRange(parsedStart, parsedEnd, total, rawStart ? 'start' : 'end');

  dom.cropStartRange.value = String(start);
  dom.cropEndRange.value = String(end);
  updateCropSliderVisuals(dom);
};

const applyCropSliderDuration = (dom, durationSec, sourceUrl = '') => {
  const parsed = Number(durationSec);
  const cleanDur = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : null;
  if (!cleanDur) {
    uiState.cropDurationSec = null;
    cropResolvedUrl = '';
    dom.cropSliderWrap.classList.add('hidden');
    dom.cropStartRange.min = '0';
    dom.cropStartRange.max = '100';
    dom.cropStartRange.value = '0';
    dom.cropEndRange.min = '0';
    dom.cropEndRange.max = '100';
    dom.cropEndRange.value = '100';
    dom.cropSliderFill.style.left = '0%';
    dom.cropSliderFill.style.right = '0%';
    dom.cropSelectionDuration.textContent = '';
    dom.cropTotalDuration.textContent = '';
    return;
  }

  uiState.cropDurationSec = cleanDur;
  cropResolvedUrl = (sourceUrl || dom.urlInput.value || '').trim();
  dom.cropStartRange.min = '0';
  dom.cropStartRange.max = String(cleanDur);
  dom.cropEndRange.min = '0';
  dom.cropEndRange.max = String(cleanDur);
  dom.cropSliderWrap.classList.remove('hidden');
  syncCropSliderFromInputs(dom);
};

const urlsReferToSameMedia = (a, b) => {
  const left = (a || '').trim();
  const right = (b || '').trim();
  if (!left || !right) return false;
  if (left === right) return true;
  try {
    const u1 = new URL(left);
    const u2 = new URL(right);
    if (u1.origin !== u2.origin || u1.pathname !== u2.pathname) return false;
    const v1 = u1.searchParams.get('v');
    const v2 = u2.searchParams.get('v');
    if (v1 || v2) return v1 === v2;
    return u1.search === u2.search;
  } catch {
    return false;
  }
};

const clearInspectPanel = (dom) => {
  uiState.inspectedInfo = null;
  uiState.selectedCustomFormat = null;
  dom.inspectPanel.classList.add('hidden');
  dom.inspectFormatsGroup.textContent = '';
  dom.inspectSubtitlesGroup.textContent = '';
  dom.inspectSubtitlesRow.classList.add('hidden');
  resetQuickSubtitlesUi(dom);
  applyCropSliderDuration(dom, null);
};

const renderInspectPanel = (dom, info) => {
  dom.inspectFormatsGroup.textContent = '';
  dom.inspectSubtitlesGroup.textContent = '';

  const title = info.title || 'Inspected Media';
  const dur = formatVideoDuration(info.duration);
  dom.inspectMeta.textContent = dur ? `${title} (${dur})` : title;
  dom.inspectMeta.title = dom.inspectMeta.textContent;

  const formats = Array.isArray(info.videoFormats) ? info.videoFormats : [];
  if (formats.length === 0) {
    const empty = document.createElement('span');
    empty.style.cssText = 'font-size: 11px; color: var(--text-muted);';
    empty.textContent = 'No distinct video formats returned — auto quality will be used.';
    dom.inspectFormatsGroup.appendChild(empty);
  } else {
    for (const fmt of formats) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'inspect-chip';
      if (uiState.selectedCustomFormat?.formatId === fmt.formatId) {
        chip.classList.add('active');
      }
      const sizeStr = formatBytesCompact(fmt.filesize);
      const estTimeStr = estimateDownloadTimeLabel(fmt.filesize);
      chip.textContent = sizeStr ? `${fmt.label} • ${sizeStr}` : fmt.label;
      chip.title = estTimeStr
        ? `Format ${fmt.formatId} (${fmt.ext}) • ${estTimeStr} @ 500 KB/s`
        : `Format ${fmt.formatId} (${fmt.ext})`;
      chip.addEventListener('click', () => {
        const isSame = uiState.selectedCustomFormat?.formatId === fmt.formatId;
        uiState.selectedCustomFormat = isSame
          ? null
          : { formatId: fmt.formatId, hasAudio: Boolean(fmt.hasAudio), label: fmt.label };
        dom.inspectFormatsGroup.querySelectorAll('.inspect-chip').forEach((el) => {
          el.classList.toggle('active', el === chip && !isSame);
        });
        if (!isSame && uiState.currentFormat === 'mp3') {
          chrome.runtime.sendMessage({
            action: 'setting_changed',
            newSettings: { format: 'mp4', quality: uiState.cachedState?.mp4Quality || '1080p' }
          });
        } else {
          applyAdaptiveUi(dom);
        }
      });
      dom.inspectFormatsGroup.appendChild(chip);
    }
  }

  const subLangs = Array.isArray(info.subtitleLangs) ? info.subtitleLangs : [];
  if (subLangs.length > 0) {
    dom.inspectSubtitlesRow.classList.remove('hidden');
    appendSubtitleChips(dom, dom.inspectSubtitlesGroup, subLangs, info?.subtitleNames || {});
  } else {
    dom.inspectSubtitlesRow.classList.add('hidden');
  }

  dom.inspectPanel.classList.remove('hidden');
};

const requestInspectForUrl = (dom, url, { openPanel = true } = {}) => {
  if (!isFetchableUrl(url)) return;

  if (uiState.inspectedInfo?.url === url) {
    if (dom.includeSubtitlesCheckbox.checked) {
      renderQuickSubtitles(dom, uiState.inspectedInfo);
    }
    if (dom.enableCroppingCheckbox.checked && Number(uiState.inspectedInfo.duration) > 0) {
      applyCropSliderDuration(dom, uiState.inspectedInfo.duration, url);
    }
    if (openPanel) {
      renderInspectPanel(dom, uiState.inspectedInfo);
      applyAdaptiveUi(dom);
      dom.statusDiv.textContent = 'Formats loaded — click a chip or Download.';
      dom.statusDiv.style.color = 'var(--success)';
    }
    return;
  }

  if (uiState.isInspecting && uiState.inspectingUrl === url) {
    if (openPanel) {
      uiState.inspectWantsPanel = true;
      dom.inspectUrlBtn.disabled = true;
      dom.inspectUrlBtn.classList.toggle('is-loading', true);
      dom.statusDiv.textContent = 'Inspecting available formats...';
      dom.statusDiv.style.color = 'var(--text-secondary)';
    }
    return;
  }

  uiState.isInspecting = true;
  uiState.inspectingUrl = url;
  uiState.inspectWantsPanel = Boolean(openPanel);

  if (openPanel) {
    dom.inspectUrlBtn.disabled = true;
    dom.inspectUrlBtn.classList.toggle('is-loading', true);
    dom.statusDiv.textContent = 'Inspecting available formats...';
    dom.statusDiv.style.color = 'var(--text-secondary)';
  }
  if (dom.includeSubtitlesCheckbox.checked && dom.quickSubtitlesStatus) {
    dom.quickSubtitlesChips?.classList.add('hidden');
    dom.quickSubtitlesStatus.textContent = 'Checking available subtitles...';
  }

  const isSniffed = Boolean(uiState.selectedSniffedStream && uiState.selectedSniffedStream.url === url);
  chrome.runtime.sendMessage(
    { action: 'inspect_formats', url, sourceTabId: uiState.activeTabId, isSniffedStream: isSniffed },
    (res) => {
      const wantsPanel = uiState.inspectWantsPanel;
      if (uiState.inspectingUrl === url) {
        uiState.isInspecting = false;
        uiState.inspectingUrl = '';
        uiState.inspectWantsPanel = false;
        dom.inspectUrlBtn.disabled = false;
        dom.inspectUrlBtn.classList.toggle('is-loading', false);
      }

      if (dom.urlInput.value.trim() !== url) {
        return;
      }

      if (chrome.runtime.lastError || !res?.success || !res.info) {
        const errMsg = res?.error || chrome.runtime.lastError?.message || 'Inspection failed.';
        if (dom.includeSubtitlesCheckbox.checked && dom.quickSubtitlesStatus) {
          dom.quickSubtitlesStatus.textContent = 'Could not check subtitles';
        }
        if (wantsPanel) {
          dom.statusDiv.textContent = errMsg;
          dom.statusDiv.style.color = 'var(--error)';
        }
        return;
      }

      uiState.inspectedInfo = { ...res.info, url };
      uiState.selectedCustomFormat = null;
      if (dom.includeSubtitlesCheckbox.checked) {
        renderQuickSubtitles(dom, uiState.inspectedInfo);
      }
      if (dom.enableCroppingCheckbox.checked) {
        applyCropSliderDuration(dom, uiState.inspectedInfo.duration, url);
      }
      if (wantsPanel) {
        renderInspectPanel(dom, uiState.inspectedInfo);
        applyAdaptiveUi(dom);
        dom.statusDiv.textContent = 'Formats loaded — click a chip or Download.';
        dom.statusDiv.style.color = 'var(--success)';
      }
    }
  );
};

const resolveCropDuration = (dom, rawUrl, { debounceInspect = false } = {}) => {
  clearTimeout(cropDurationDebounceTimer);
  const url = (rawUrl || '').trim();
  if (!url || !isFetchableUrl(url)) {
    applyCropSliderDuration(dom, null);
    return;
  }

  if (
    uiState.inspectedInfo &&
    urlsReferToSameMedia(uiState.inspectedInfo.url, url) &&
    Number(uiState.inspectedInfo.duration) > 0
  ) {
    applyCropSliderDuration(dom, uiState.inspectedInfo.duration, url);
    return;
  }

  if (
    uiState.selectedSniffedStream &&
    uiState.selectedSniffedStream.url === url &&
    Number(uiState.selectedSniffedStream.meta?.durationSec) > 0
  ) {
    applyCropSliderDuration(dom, uiState.selectedSniffedStream.meta.durationSec, url);
    return;
  }

  if (!dom.enableCroppingCheckbox.checked) {
    applyCropSliderDuration(dom, null);
    return;
  }

  if (uiState.cropDurationSec > 0 && cropResolvedUrl && urlsReferToSameMedia(cropResolvedUrl, url)) {
    applyCropSliderDuration(dom, uiState.cropDurationSec, url);
    return;
  }

  applyCropSliderDuration(dom, null);

  const runAsyncResolve = () => {
    if (dom.urlInput.value.trim() !== url || !dom.enableCroppingCheckbox.checked) return;
    const canQueryActiveTabVideo =
      urlsReferToSameMedia(uiState.activeTabUrl, url) ||
      (uiState.selectedSniffedStream?.url === url && uiState.activeTabHasVideo);

    if (canQueryActiveTabVideo) {
      chrome.runtime.sendMessage({ action: 'get_video_time' }, (res) => {
        if (dom.urlInput.value.trim() !== url || !dom.enableCroppingCheckbox.checked) return;
        if (!chrome.runtime.lastError && Number(res?.duration) > 0) {
          applyCropSliderDuration(dom, res.duration, url);
          return;
        }
        requestInspectForUrl(dom, url, { openPanel: false });
      });
    } else {
      requestInspectForUrl(dom, url, { openPanel: false });
    }
  };

  if (debounceInspect) {
    cropDurationDebounceTimer = setTimeout(runAsyncResolve, 350);
  } else {
    runAsyncResolve();
  }
};

const handleCropRangeEvent = (dom, changedThumb, { commit = false } = {}) => {
  const total = Number(uiState.cropDurationSec);
  if (!Number.isFinite(total) || total <= 0) return;

  const { start, end } = clampTrimRange(dom.cropStartRange.value, dom.cropEndRange.value, total, changedThumb);
  dom.cropStartRange.value = String(start);
  dom.cropEndRange.value = String(end);

  const startFormatted = formatTrimTimestamp(start);
  const endFormatted = formatTrimTimestamp(end);
  dom.cropStartInput.value = startFormatted;
  dom.cropEndInput.value = endFormatted;
  updateCropSliderVisuals(dom);

  if (commit) {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { cropStart: startFormatted, cropEnd: endFormatted }
    });
    dom.statusDiv.textContent = `Trim range set: ${startFormatted} to ${endFormatted}`;
    dom.statusDiv.style.color = 'var(--success)';
  }
};

const setBatchOpen = (dom, open) => {
  uiState.isBatchOpen = Boolean(open);
  dom.batchPanel.classList.toggle('hidden', !uiState.isBatchOpen);
  dom.batchToggleBtn.classList.toggle('active', uiState.isBatchOpen);
  if (uiState.isBatchOpen) {
    if (uiState.isSettingsOpen) {
      setSettingsOpen(dom, false);
    }
    dom.batchUrlsInput.focus();
  }
};

const collectBaseDownloadSettings = (dom) => {
  const isNonMp3Audio = uiState.currentFormat === 'mp3' && (uiState.currentAudioFormat || 'mp3') !== 'mp3';
  const activeQualityBtn = dom.qualityOptionsDiv.querySelector('.active');
  const quality = isNonMp3Audio
    ? ''
    : (activeQualityBtn
        ? (activeQualityBtn.dataset.quality || activeQualityBtn.textContent.toLowerCase().replace(/ /g, ''))
        : (uiState.currentFormat === 'mp3' ? '320kbps' : '1080p'));
  const activeSbCats = Array.from(dom.sponsorBlockCategoriesPanel.querySelectorAll('.sb-chip.active'))
    .map((el) => el.dataset.sbCat)
    .filter(Boolean);
  const activeFragBtn = dom.concurrentFragmentsGroup.querySelector('.seg-btn.active');

  return {
    format: uiState.currentFormat,
    audioFormat: uiState.currentAudioFormat || 'mp3',
    quality,
    includeSubtitles: uiState.currentFormat !== 'mp3' && dom.includeSubtitlesCheckbox.checked,
    subtitleLangs: (dom.quickSubtitleLangsInput.value.trim() || dom.subtitleLangsInput.value.trim() || 'en'),
    embedSubtitles: dom.quickEmbedSubtitlesCheckbox.checked,
    skipSponsors: dom.skipSponsorsCheckbox.checked,
    sponsorBlockCategories: activeSbCats.length > 0 ? activeSbCats : ['sponsor'],
    embedChapters: dom.embedChaptersCheckbox.checked,
    preferH264: dom.preferH264Checkbox.checked,
    useBrowserCookies: dom.useBrowserCookiesCheckbox.checked,
    useYouTubeCookies: dom.useYouTubeCookiesCheckbox.checked,
    concurrentFragments: (!activeFragBtn?.dataset.fragments || activeFragBtn.dataset.fragments === 'auto')
      ? 'auto'
      : (Number(activeFragBtn.dataset.fragments) || 'auto'),
    downloadDir: dom.downloadDirInput.value.trim()
  };
};

export const resetDownloadForm = (dom) => {
  closeInlinePreview(dom);
  clearStreamSelection(dom);
  clearInspectPanel(dom);
  dom.urlInput.value = '';
  dom.cropStartInput.value = '';
  dom.cropEndInput.value = '';
  dom.enableCroppingCheckbox.checked = false;
  dom.exactCutCheckbox.checked = Boolean(uiState.cachedState?.defaultExactCut);
  dom.cropControls.classList.add('hidden');
  dom.enableLiveOptionsCheckbox.checked = false;
  dom.liveControls.classList.add('hidden');
};

export const bindPopupEvents = (dom) => {
  // --- Navigation & Header Actions ---
  dom.settingsToggleBtn.addEventListener('click', () => {
    const nextOpen = !uiState.isSettingsOpen;
    setSettingsOpen(dom, nextOpen);
    if (nextOpen && !uiState.diagnosticsLoaded) {
      runDiagnostics(dom);
    }
  });
  dom.settingsBackBtn.addEventListener('click', () => setSettingsOpen(dom, false));
  dom.settingsTabsGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const tabName = btn.dataset.settingsTab;
    if (!tabName) return;
    setActiveSettingsTab(dom, tabName);
    if (tabName === 'tools' && !uiState.diagnosticsLoaded) {
      runDiagnostics(dom);
    }
  });
  dom.batchToggleBtn.addEventListener('click', () => setBatchOpen(dom, !uiState.isBatchOpen));
  dom.closeBatchBtn.addEventListener('click', () => setBatchOpen(dom, false));

  const updateBatchCount = () => {
    const parsed = parseBatchUrls(dom.batchUrlsInput.value);
    const count = parsed.urls.length;
    const baseText = `Batch Import (${count} URL${count === 1 ? '' : 's'})`;
    dom.batchCountLabel.textContent = parsed.invalidCount > 0
      ? `${baseText} • ${parsed.invalidCount} invalid`
      : baseText;
    return parsed;
  };

  dom.batchUrlsInput.addEventListener('input', updateBatchCount);

  const submitBatch = (enqueueOnly) => {
    const parsed = updateBatchCount();
    if (parsed.urls.length === 0) {
      dom.statusDiv.textContent = 'Paste at least one valid http(s) URL.';
      dom.statusDiv.style.color = 'var(--error)';
      return;
    }

    const payloadTemplate = {
      ...collectBaseDownloadSettings(dom),
      downloadPlaylist: false
    };

    dom.batchStartBtn.disabled = true;
    dom.batchQueueBtn.disabled = true;
    chrome.runtime.sendMessage(
      {
        action: 'batch_download',
        urls: parsed.urls,
        payloadTemplate,
        enqueueOnly,
        sourceTabId: uiState.activeTabId
      },
      (res) => {
        dom.batchStartBtn.disabled = false;
        dom.batchQueueBtn.disabled = false;
        if (chrome.runtime.lastError || !res?.success) {
          dom.statusDiv.textContent = res?.error || chrome.runtime.lastError?.message || 'Batch import failed.';
          dom.statusDiv.style.color = 'var(--error)';
          return;
        }
        dom.batchUrlsInput.value = '';
        updateBatchCount();
        setBatchOpen(dom, false);

        if (res.started > 0 && res.queued > 0) {
          const failSuffix = res.failed > 0 ? `, ${res.failed} failed` : '';
          dom.statusDiv.textContent = `Batch added: ${res.started} started, ${res.queued} queued${failSuffix}`;
        } else if (res.queued > 0) {
          dom.statusDiv.textContent = `Added ${res.queued} URL${res.queued === 1 ? '' : 's'} to queue!`;
        } else {
          dom.statusDiv.textContent = `Started ${res.started} download${res.started === 1 ? '' : 's'}!`;
        }
        dom.statusDiv.style.color = 'var(--success)';
      }
    );
  };

  dom.batchStartBtn.addEventListener('click', () => submitBatch(false));
  dom.batchQueueBtn.addEventListener('click', () => submitBatch(true));

  dom.showLogsBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'open_logs_window' }));
  dom.downloadingLogsBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'open_logs_window' }));
  dom.settingsLogsBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'open_logs_window' }));

  // --- Main View Listeners ---
  dom.urlInput.addEventListener('input', () => {
    const val = dom.urlInput.value.trim();
    if (uiState.selectedSniffedStream && val !== uiState.selectedSniffedStream.url) {
      clearStreamSelection(dom);
    }
    if (uiState.inspectedInfo && uiState.inspectedInfo.url !== val) {
      clearInspectPanel(dom);
    }
    applyAdaptiveUi(dom);
    resolveCropDuration(dom, val, { debounceInspect: true });
  });

  dom.urlInput.addEventListener('url-context-updated', () => {
    resolveCropDuration(dom, dom.urlInput.value.trim());
  });

  dom.inspectUrlBtn.addEventListener('click', () => {
    const url = dom.urlInput.value.trim();
    if (!isFetchableUrl(url)) {
      dom.statusDiv.textContent = 'Enter a valid video URL first.';
      dom.statusDiv.style.color = 'var(--error)';
      return;
    }
    requestInspectForUrl(dom, url, { openPanel: true });
  });

  dom.clearInspectBtn.addEventListener('click', () => {
    clearInspectPanel(dom);
    applyAdaptiveUi(dom);
  });

  dom.toggleSubTracksBtn.addEventListener('click', () => {
    uiState.subTracksExpanded = !uiState.subTracksExpanded;
    dom.toggleSubTracksBtn.classList.toggle('expanded', uiState.subTracksExpanded);
    dom.subTracksList.classList.toggle('hidden', !uiState.subTracksExpanded);
  });

  dom.closePreviewBtn.addEventListener('click', () => {
    closeInlinePreview(dom);
  });

  dom.popoutPreviewBtn.addEventListener('click', () => {
    const targetUrl = uiState.activePreviewStream?.url || uiState.selectedSniffedStream?.url;
    if (!targetUrl) return;
    closeInlinePreview(dom);
    chrome.runtime.sendMessage({
      action: 'open_preview_window',
      tabId: uiState.activeTabId,
      url: targetUrl
    });
  });

  dom.clearStreamsBtn.addEventListener('click', () => {
    closeInlinePreview(dom);
    clearStreamSelection(dom);
    uiState.detectedStreamsData = [];
    dom.detectedStreamsSection.classList.add('hidden');
    if (typeof uiState.activeTabId === 'number') {
      chrome.runtime.sendMessage({ action: 'clear_tab_streams', tabId: uiState.activeTabId });
    }
    applyAdaptiveUi(dom);
  });

  dom.downloadBtn.addEventListener('click', () => {
    const url = dom.urlInput.value.trim();
    if (!url) {
      dom.statusDiv.textContent = 'Please enter a URL.';
      dom.statusDiv.style.color = 'var(--error)';
      return;
    }

    const enableCropping = dom.enableCroppingCheckbox.checked;
    const exactCut = dom.exactCutCheckbox.checked;
    let cropStart = '';
    let cropEnd = '';

    if (enableCropping) {
      cropStart = dom.cropStartInput.value.trim();
      cropEnd = dom.cropEndInput.value.trim();

      if (cropStart && !validateTimeFormat(cropStart)) {
        dom.statusDiv.textContent = 'Invalid start time format. Use ss, mm:ss, or hh:mm:ss';
        dom.statusDiv.style.color = 'var(--error)';
        return;
      }

      if (cropEnd && !validateTimeFormat(cropEnd)) {
        dom.statusDiv.textContent = 'Invalid end time format. Use ss, mm:ss, or hh:mm:ss';
        dom.statusDiv.style.color = 'var(--error)';
        return;
      }

      if (cropStart && cropEnd) {
        const startSeconds = timeToSeconds(cropStart);
        const endSeconds = timeToSeconds(cropEnd);

        if (startSeconds >= endSeconds) {
          dom.statusDiv.textContent = 'Start time must be before end time';
          dom.statusDiv.style.color = 'var(--error)';
          return;
        }
      }

      if (!cropStart && !cropEnd) {
        dom.statusDiv.textContent = 'Please specify start time, end time, or both for trimming';
        dom.statusDiv.style.color = 'var(--error)';
        return;
      }
    }

    const baseSettings = collectBaseDownloadSettings(dom);
    const includeSubtitles = !dom.subtitleOption.classList.contains('hidden') && dom.includeSubtitlesCheckbox.checked;
    const downloadPlaylist = !dom.playlistOption.classList.contains('hidden') && dom.downloadPlaylistCheckbox.checked;
    const useLivePanel = !dom.liveOption.classList.contains('hidden') && dom.enableLiveOptionsCheckbox.checked;
    const liveFromStart = useLivePanel && dom.liveFromStartCheckbox.checked;
    const liveDuration = useLivePanel ? dom.liveDurationInput.value.trim() : '';
    if (liveDuration && (!validateTimeFormat(liveDuration) || !(timeToSeconds(liveDuration) > 0))) {
      dom.statusDiv.textContent = 'Invalid live duration format. Use ss, mm:ss, or hh:mm:ss';
      dom.statusDiv.style.color = 'var(--error)';
      return;
    }
    const inspectedIsLive = Boolean(uiState.inspectedInfo && uiState.inspectedInfo.url === url && uiState.inspectedInfo.isLive);
    const isLiveStream = Boolean(
      uiState.selectedSniffedStream?.meta?.isLive ||
      inspectedIsLive ||
      /\/live\//i.test(url) ||
      isLiveChannelUrl(url) ||
      liveFromStart ||
      liveDuration
    );

    closeInlinePreview(dom);
    dom.downloadBtn.disabled = true;

    const payload = {
      action: 'download',
      url,
      ...baseSettings,
      includeSubtitles,
      downloadPlaylist,
      liveFromStart,
      liveDuration,
      isLiveStream,
      enableCropping,
      exactCut,
      cropStart,
      cropEnd,
      sourceTabId: uiState.activeTabId
    };

    if (
      uiState.currentFormat !== 'mp3' &&
      uiState.selectedCustomFormat &&
      uiState.inspectedInfo?.url === url
    ) {
      payload.customFormatId = uiState.selectedCustomFormat.formatId;
      payload.customFormatHasAudio = uiState.selectedCustomFormat.hasAudio;
    }

    if (uiState.selectedSniffedStream && uiState.selectedSniffedStream.url === url) {
      payload.isSniffedStream = true;
      payload.sniffedStreamUrl = uiState.selectedSniffedStream.url;
      payload.sniffedStreamKind = uiState.selectedSniffedStream.kind;
      payload.suggestedTitle = uiState.activeTabTitle;
    }

    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError || (response && response.success === false)) {
        dom.downloadBtn.disabled = Boolean(uiState.cachedState?.isUpdating);
        dom.statusDiv.textContent = response?.error || chrome.runtime.lastError?.message || 'Failed to start download.';
        dom.statusDiv.style.color = 'var(--error)';
      } else if (response && response.queued) {
        dom.downloadBtn.disabled = Boolean(uiState.cachedState?.isUpdating);
        dom.urlInput.value = '';
        clearStreamSelection(dom);
        clearInspectPanel(dom);
        if (enableCropping) {
          dom.cropStartInput.value = '';
          dom.cropEndInput.value = '';
          dom.enableCroppingCheckbox.checked = false;
          dom.cropControls.classList.add('hidden');
        }
        if (useLivePanel) {
          dom.liveFromStartCheckbox.checked = false;
          dom.liveDurationInput.value = '';
          dom.enableLiveOptionsCheckbox.checked = false;
          dom.liveControls.classList.add('hidden');
          chrome.runtime.sendMessage({
            action: 'setting_changed',
            newSettings: { enableLiveOptions: false, liveFromStart: false, liveDuration: '' }
          });
        }
        applyAdaptiveUi(dom);
        dom.statusDiv.textContent = `Added to queue (#${response.position})!`;
        dom.statusDiv.style.color = 'var(--success)';
      }
    });
  });

  dom.retryBtn.addEventListener('click', () => {
    dom.retryBtn.disabled = true;
    chrome.runtime.sendMessage({ action: 'retry_last_download' }, (res) => {
      dom.retryBtn.disabled = false;
      if (chrome.runtime.lastError || (res && res.success === false)) {
        dom.statusDiv.textContent = res?.error || chrome.runtime.lastError?.message || 'Retry failed.';
        dom.statusDiv.style.color = 'var(--error)';
      }
    });
  });

  dom.refreshResumeBtn?.addEventListener('click', () => {
    dom.refreshResumeBtn.disabled = true;
    chrome.runtime.sendMessage({ action: 'retry_last_download', refreshToken: true }, (res) => {
      dom.refreshResumeBtn.disabled = false;
      if (chrome.runtime.lastError || (res && res.success === false)) {
        dom.statusDiv.textContent = res?.error || chrome.runtime.lastError?.message || 'Refresh & resume failed.';
        dom.statusDiv.style.color = 'var(--error)';
      }
    });
  });

  dom.stopSaveBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'stop_download', saveRecording: true });
  });

  dom.skipBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'stop_download', mode: 'skip' });
  });

  dom.pauseBtn?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'pause_download' });
  });

  dom.stopBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'stop_download', mode: 'all' });
  });

  dom.clearQueueBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'clear_queue' });
  });

  dom.startQueueBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'start_queue' });
  });

  dom.screenshotBtn.addEventListener('click', () => {
    dom.statusDiv.textContent = 'Capturing current frame...';
    dom.statusDiv.style.color = 'var(--text-secondary)';
    chrome.runtime.sendMessage({ action: 'take_screenshot' });
  });

  dom.copyScreenshotBtn.addEventListener('click', () => {
    dom.statusDiv.textContent = 'Copying frame to clipboard...';
    dom.statusDiv.style.color = 'var(--text-secondary)';

    chrome.runtime.sendMessage({ action: 'capture_frame_clipboard' }, async (res) => {
      if (chrome.runtime.lastError || !res || !res.success) {
        dom.statusDiv.textContent = res?.error || chrome.runtime.lastError?.message || 'Failed to capture frame.';
        dom.statusDiv.style.color = 'var(--error)';
        return;
      }

      try {
        const response = await fetch(res.imageData);
        const blob = await response.blob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        dom.statusDiv.textContent = 'Frame copied to clipboard!';
        dom.statusDiv.style.color = 'var(--success)';
      } catch (err) {
        dom.statusDiv.textContent = `Clipboard error: ${err?.message || 'Could not write image'}`;
        dom.statusDiv.style.color = 'var(--error)';
      }
    });
  });

  const setCropTimeFromVideo = (targetInput, settingKey, labelName) => {
    chrome.runtime.sendMessage({ action: 'get_video_time' }, (res) => {
      if (chrome.runtime.lastError || !res || res.error) {
        dom.statusDiv.textContent = res?.error || 'Could not read video time.';
        dom.statusDiv.style.color = 'var(--error)';
        return;
      }
      targetInput.value = res.time;
      if (Number(res.duration) > 0 && !uiState.cropDurationSec) {
        applyCropSliderDuration(dom, res.duration, dom.urlInput.value.trim());
      } else {
        syncCropSliderFromInputs(dom);
      }
      chrome.runtime.sendMessage({
        action: 'setting_changed',
        newSettings: { [settingKey]: res.time }
      });
      dom.statusDiv.textContent = `${labelName} time set to ${res.time}`;
      dom.statusDiv.style.color = 'var(--success)';
    });
  };

  dom.setCropStartNowBtn.addEventListener('click', () => {
    setCropTimeFromVideo(dom.cropStartInput, 'cropStart', 'Start');
  });

  dom.setCropEndNowBtn.addEventListener('click', () => {
    setCropTimeFromVideo(dom.cropEndInput, 'cropEnd', 'End');
  });

  dom.fetchUrlBtn.addEventListener('click', () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs && tabs.length > 0) {
        const url = tabs[0].url;
        if (isFetchableUrl(url)) {
          clearStreamSelection(dom);
          clearInspectPanel(dom);
          dom.urlInput.value = url;
          uiState.activeTabUrl = url;
          uiState.activeTabIsYouTube = isAnyYouTubeUrl(url);
          const detectedSite = detectNativeSiteLabel(url);
          uiState.activeTabIsNativeSite = Boolean(detectedSite);
          uiState.activeTabNativeSiteName = detectedSite;
          if (isSupportedYouTubeUrl(url)) {
            try {
              const parsed = new URL(url);
              if (parsed.pathname === '/playlist') {
                dom.downloadPlaylistCheckbox.checked = true;
                chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { downloadPlaylist: true } });
              }
            } catch {}
            dom.statusDiv.textContent = 'URL fetched successfully!';
          } else {
            dom.statusDiv.textContent = 'Page URL fetched (via yt-dlp)!';
          }
          dom.statusDiv.style.color = 'var(--success)';
          applyAdaptiveUi(dom);
          resolveCropDuration(dom, url);
        } else {
          dom.statusDiv.textContent = 'Active tab is not a web page URL.';
          dom.statusDiv.style.color = 'var(--error)';
        }
      }
    });
  });

  dom.newDownloadBtn.addEventListener('click', () => {
    resetDownloadForm(dom);
    chrome.runtime.sendMessage({ action: 'reset_state' }, () => {
      loadDetectedStreams(dom, { skipAutoFill: true });
    });
  });

  dom.playBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'play_file' }));
  dom.folderBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'open_folder' }));

  dom.formatMp4Btn.addEventListener('click', () => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { format: 'mp4', quality: uiState.cachedState?.mp4Quality || '1080p' }
    });
  });

  dom.formatMp3Btn.addEventListener('click', () => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { format: 'mp3', quality: uiState.cachedState?.mp3Quality || '320kbps' }
    });
  });

  dom.audioFormatRow.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const audioFormat = btn.dataset.audioFormat;
    if (!audioFormat) return;
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { audioFormat }
    });
  });

  dom.qualityOptionsDiv.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (btn) {
      const newQuality = btn.dataset.quality || btn.textContent.toLowerCase().replace(/ /g, '');
      const newSettings = { quality: newQuality };
      if (uiState.currentFormat === 'mp3') {
        newSettings.mp3Quality = newQuality;
      } else if (computeUiMode(dom) !== 'stream') {
        newSettings.mp4Quality = newQuality;
      } else {
        newSettings.skipQualityMemory = true;
      }
      chrome.runtime.sendMessage({ action: 'setting_changed', newSettings });
    }
  });

  dom.includeSubtitlesCheckbox.addEventListener('change', (e) => {
    const isEnabled = e.target.checked;
    dom.subtitleControls.classList.toggle('hidden', !isEnabled || uiState.currentFormat === 'mp3');
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { includeSubtitles: isEnabled } });
    if (isEnabled && uiState.currentFormat !== 'mp3') {
      const url = dom.urlInput.value.trim();
      if (isFetchableUrl(url)) {
        requestInspectForUrl(dom, url, { openPanel: false });
      }
    }
  });

  dom.quickSubtitleLangsInput.addEventListener('input', () => {
    syncQuickSubtitleChipHighlights(dom);
  });

  dom.quickSubtitleLangsInput.addEventListener('change', (e) => {
    const val = e.target.value.trim() || 'en';
    dom.subtitleLangsInput.value = val;
    syncQuickSubtitleChipHighlights(dom);
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { subtitleLangs: val } });
  });

  dom.quickEmbedSubtitlesCheckbox.addEventListener('change', (e) => {
    dom.embedSubtitlesCheckbox.checked = e.target.checked;
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { embedSubtitles: e.target.checked } });
  });

  dom.downloadPlaylistCheckbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { downloadPlaylist: e.target.checked } });
  });

  dom.enableLiveOptionsCheckbox.addEventListener('change', (e) => {
    const checked = e.target.checked;
    dom.liveControls.classList.toggle('hidden', !checked);
    if (!checked) {
      dom.liveFromStartCheckbox.checked = false;
      dom.liveDurationInput.value = '';
      chrome.runtime.sendMessage({
        action: 'setting_changed',
        newSettings: { enableLiveOptions: false, liveFromStart: false, liveDuration: '' }
      });
    } else {
      chrome.runtime.sendMessage({
        action: 'setting_changed',
        newSettings: { enableLiveOptions: true }
      });
    }
  });

  dom.liveFromStartCheckbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { liveFromStart: e.target.checked } });
  });

  dom.liveDurationInput.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { liveDuration: e.target.value.trim() } });
  });

  dom.liveControls.querySelectorAll('.preset-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.liveDuration || '';
      dom.liveDurationInput.value = val;
      chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { liveDuration: val } });
    });
  });

  dom.enableCroppingCheckbox.addEventListener('change', (e) => {
    const isEnabled = e.target.checked;
    dom.cropControls.classList.toggle('hidden', !isEnabled);
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { enableCropping: isEnabled } });
    if (isEnabled) {
      resolveCropDuration(dom, dom.urlInput.value.trim());
    }
  });

  dom.exactCutCheckbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { exactCut: e.target.checked } });
  });

  dom.cropStartInput.addEventListener('input', () => {
    syncCropSliderFromInputs(dom);
  });

  dom.cropStartInput.addEventListener('change', (e) => {
    syncCropSliderFromInputs(dom);
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { cropStart: e.target.value } });
  });

  dom.cropEndInput.addEventListener('input', () => {
    syncCropSliderFromInputs(dom);
  });

  dom.cropEndInput.addEventListener('change', (e) => {
    syncCropSliderFromInputs(dom);
    chrome.runtime.sendMessage({ action: 'setting_changed', newSettings: { cropEnd: e.target.value } });
  });

  dom.cropStartRange.addEventListener('input', () => handleCropRangeEvent(dom, 'start', { commit: false }));
  dom.cropStartRange.addEventListener('change', () => handleCropRangeEvent(dom, 'start', { commit: true }));
  dom.cropEndRange.addEventListener('input', () => handleCropRangeEvent(dom, 'end', { commit: false }));
  dom.cropEndRange.addEventListener('change', () => handleCropRangeEvent(dom, 'end', { commit: true }));

  dom.cropResetBtn.addEventListener('click', () => {
    dom.cropStartInput.value = '';
    dom.cropEndInput.value = '';
    if (uiState.cropDurationSec) {
      dom.cropStartRange.value = '0';
      dom.cropEndRange.value = String(uiState.cropDurationSec);
      updateCropSliderVisuals(dom);
    }
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { cropStart: '', cropEnd: '' }
    });
  });

  // --- History Listeners ---
  dom.toggleHistoryBtn.addEventListener('click', () => {
    uiState.historyExpanded = !uiState.historyExpanded;
    dom.historyList.classList.toggle('hidden', !uiState.historyExpanded);
    updateHistoryHeader(dom);
    if (uiState.historyExpanded) {
      loadHistory(dom);
    }
  });

  dom.clearHistoryBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'clear_history' }, () => {
      renderHistory(dom, []);
    });
  });

  // --- Settings View Listeners ---
  dom.downloadDirInput.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { downloadDir: e.target.value.trim() }
    });
  });

  dom.browseDirBtn.addEventListener('click', () => {
    dom.browseDirBtn.disabled = true;
    if (dom.generalStatus) {
      dom.generalStatus.textContent = '';
      dom.generalStatus.classList.add('hidden');
    }
    chrome.runtime.sendMessage({ action: 'pick_folder' }, (res) => {
      dom.browseDirBtn.disabled = false;
      if (!chrome.runtime.lastError && res?.success && res.path) {
        dom.downloadDirInput.value = res.path;
      } else if (!res?.cancelled && res?.error) {
        if (dom.generalStatus) {
          dom.generalStatus.textContent = res.error;
          dom.generalStatus.classList.remove('hidden');
        } else {
          dom.updateStatusDiv.textContent = res.error;
          dom.updateStatusDiv.style.color = 'var(--error)';
        }
      }
    });
  });

  dom.resetDirBtn.addEventListener('click', () => {
    dom.downloadDirInput.value = '';
    if (dom.generalStatus) {
      dom.generalStatus.textContent = '';
      dom.generalStatus.classList.add('hidden');
    }
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { downloadDir: '' }
    });
  });

  dom.skipSponsorsCheckbox.addEventListener('change', (e) => {
    dom.sponsorBlockCategoriesPanel.classList.toggle('hidden', !e.target.checked);
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { skipSponsors: e.target.checked }
    });
  });

  dom.sponsorBlockCategoriesPanel.addEventListener('click', (e) => {
    const chip = e.target.closest('.sb-chip');
    if (!chip) return;
    const isActive = chip.classList.contains('active');
    const activeChips = dom.sponsorBlockCategoriesPanel.querySelectorAll('.sb-chip.active');
    if (isActive && activeChips.length <= 1) {
      return;
    }
    chip.classList.toggle('active', !isActive);
    const nextCats = Array.from(dom.sponsorBlockCategoriesPanel.querySelectorAll('.sb-chip.active'))
      .map((el) => el.dataset.sbCat)
      .filter(Boolean);
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { sponsorBlockCategories: nextCats }
    });
  });

  dom.embedChaptersCheckbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { embedChapters: e.target.checked }
    });
  });

  dom.preferH264Checkbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { preferH264: e.target.checked }
    });
  });

  dom.autoFillUrlCheckbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { autoFillUrl: e.target.checked }
    });
  });

  dom.useBrowserCookiesCheckbox.addEventListener('change', (e) => {
    dom.useYouTubeCookiesCheckbox.disabled = !e.target.checked;
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { useBrowserCookies: e.target.checked }
    });
  });

  dom.useYouTubeCookiesCheckbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { useYouTubeCookies: e.target.checked }
    });
  });

  dom.desktopNotificationsCheckbox?.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { desktopNotifications: e.target.checked }
    });
  });

  dom.forceIpv4Checkbox?.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { forceIpv4: e.target.checked }
    });
  });

  dom.clearDomainProfilesBtn?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'clear_domain_profiles' });
  });

  dom.concurrentFragmentsGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const raw = btn.dataset.fragments;
    let val;
    if (raw === 'auto') {
      val = 'auto';
    } else {
      const num = Number(raw);
      if (![1, 2, 4, 8].includes(num)) return;
      val = num;
    }
    dom.concurrentFragmentsGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { concurrentFragments: val }
    });
  });

  dom.maxConcurrentGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const val = Number(btn.dataset.concurrent);
    if (![1, 2, 3].includes(val)) return;
    dom.maxConcurrentGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { maxConcurrentDownloads: val }
    });
  });

  dom.subtitleLangsInput.addEventListener('change', (e) => {
    const val = e.target.value.trim() || 'en';
    dom.quickSubtitleLangsInput.value = val;
    syncQuickSubtitleChipHighlights(dom);
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { subtitleLangs: val }
    });
  });

  dom.embedSubtitlesCheckbox.addEventListener('change', (e) => {
    dom.quickEmbedSubtitlesCheckbox.checked = e.target.checked;
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { embedSubtitles: e.target.checked }
    });
  });

  dom.defaultExactCutCheckbox.addEventListener('change', (e) => {
    const enabled = e.target.checked;
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { defaultExactCut: enabled, exactCut: enabled }
    });
  });

  const triggerToolAction = (tool, label, btnEl) => {
    const verb = btnEl.textContent === 'Download' ? 'Downloading' : 'Updating';
    dom.updateStatusDiv.textContent = `${verb} ${label}...`;
    dom.updateStatusDiv.style.color = 'var(--text-secondary)';
    dom.toolYtdlpBtn.disabled = true;
    dom.toolFfmpegBtn.disabled = true;
    dom.toolAria2cBtn.disabled = true;
    chrome.runtime.sendMessage({ action: 'install_or_update_tool', tool });
  };

  dom.toolYtdlpBtn.addEventListener('click', () => triggerToolAction('yt-dlp', 'yt-dlp', dom.toolYtdlpBtn));
  dom.toolFfmpegBtn.addEventListener('click', () => triggerToolAction('ffmpeg', 'FFmpeg', dom.toolFfmpegBtn));
  dom.toolAria2cBtn.addEventListener('click', () => triggerToolAction('aria2c', 'aria2c', dom.toolAria2cBtn));

  dom.autoUpdateYtDlpCheckbox.addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      action: 'setting_changed',
      newSettings: { autoUpdateYtDlp: e.target.checked }
    });
  });

  dom.runDiagnosticsBtn.addEventListener('click', () => {
    runDiagnostics(dom);
  });
};
