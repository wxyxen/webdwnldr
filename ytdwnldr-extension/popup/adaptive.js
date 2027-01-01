import { closeInlinePreview } from './preview.js';
import { uiState } from './state.js';
import { detectNativeSiteLabel, isAnyYouTubeUrl } from './utils.js';

export const setActiveSettingsTab = (dom, tabName = 'general') => {
  const validTab = ['general', 'advanced', 'tools'].includes(tabName) ? tabName : 'general';
  uiState.activeSettingsTab = validTab;
  dom.settingsTabsGroup?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsTab === validTab);
  });
  dom.settingsTabGeneral?.classList.toggle('hidden', validTab !== 'general');
  dom.settingsTabAdvanced?.classList.toggle('hidden', validTab !== 'advanced');
  dom.settingsTabTools?.classList.toggle('hidden', validTab !== 'tools');
};

export const setSettingsOpen = (dom, open) => {
  uiState.isSettingsOpen = Boolean(open);
  if (uiState.isSettingsOpen) {
    closeInlinePreview(dom);
    uiState.isBatchOpen = false;
    dom.batchPanel?.classList.add('hidden');
    dom.batchToggleBtn?.classList.remove('active');
    setActiveSettingsTab(dom, uiState.activeSettingsTab || 'general');
  }
  dom.batchToggleBtn?.classList.toggle('hidden', uiState.isSettingsOpen);
  dom.mainView.classList.toggle('hidden', uiState.isSettingsOpen);
  dom.settingsView.classList.toggle('hidden', !uiState.isSettingsOpen);
  dom.headerMainLeft.classList.toggle('hidden', uiState.isSettingsOpen);
  dom.settingsBackBtn.classList.toggle('hidden', !uiState.isSettingsOpen);
  dom.settingsToggleBtn.classList.toggle('active', uiState.isSettingsOpen);
};

export const computeUiMode = (dom) => {
  const currentUrl = dom.urlInput.value.trim();
  if (currentUrl) {
    if (isAnyYouTubeUrl(currentUrl)) return 'youtube';
    if (uiState.selectedSniffedStream && uiState.selectedSniffedStream.url === currentUrl) return 'stream';
    return 'web';
  }
  if (uiState.activeTabIsYouTube) return 'youtube';
  if (uiState.detectedStreamsData.length > 0) return 'stream';
  return 'web';
};

export const getAdaptiveMp4QualityState = (mode) => {
  if (mode !== 'stream' || !uiState.selectedSniffedStream) {
    return {
      readOnly: false,
      options: [
        { value: '4k', label: '4K' },
        { value: '1080p', label: '1080p' },
        { value: '720p', label: '720p' }
      ]
    };
  }

  const meta = uiState.selectedSniffedStream.meta || {};
  if (uiState.selectedSniffedStream.kind === 'audio' || meta.role === 'audio') {
    return { readOnly: true, value: '4k', label: 'Audio Track' };
  }

  const resList = Array.isArray(meta.resolutions) ? meta.resolutions : [];
  if (resList.length >= 2) {
    const top = resList[0];
    const options = [{ value: '4k', label: top === '4K' ? '4K' : `Best (${top})` }];
    if (resList.includes('1080p') && top !== '1080p') {
      options.push({ value: '1080p', label: '1080p' });
    }
    if (resList.includes('720p') && top !== '720p') {
      options.push({ value: '720p', label: '720p' });
    } else if (options.length === 1 && resList.some((r) => /^\d+p$/.test(r) && parseInt(r, 10) < 720)) {
      options.push({ value: '720p', label: '≤720p' });
    }
    if (options.length >= 2) {
      return { readOnly: false, options };
    }
  }

  const maxQ = meta.maxQualityLabel;
  return {
    readOnly: true,
    value: '4k',
    label: maxQ ? `Source • ${maxQ}` : 'Best Source'
  };
};

const renderReadOnlyQualityBadge = (dom, uiKey, value, label) => {
  if (uiState.lastQualityUiKey === uiKey) return;
  uiState.lastQualityUiKey = uiKey;
  dom.qualityOptionsDiv.textContent = '';
  const badge = document.createElement('div');
  badge.className = 'seg-readonly active';
  badge.dataset.quality = value;
  badge.textContent = label;
  dom.qualityOptionsDiv.appendChild(badge);
};

const syncSegmentedQualityButtons = (dom, uiKey, options, activeQuality) => {
  if (uiState.lastQualityUiKey !== uiKey) {
    uiState.lastQualityUiKey = uiKey;
    dom.qualityOptionsDiv.textContent = '';
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn';
      btn.dataset.quality = opt.value;
      btn.textContent = opt.label;
      dom.qualityOptionsDiv.appendChild(btn);
    }
  }

  let matched = false;
  const btns = dom.qualityOptionsDiv.querySelectorAll('.seg-btn');
  btns.forEach((btn) => {
    const isMatch = btn.dataset.quality === activeQuality;
    btn.classList.toggle('active', isMatch);
    if (isMatch) matched = true;
  });
  if (!matched && btns.length > 0) {
    btns[0].classList.add('active');
  }
};

export const updateQualityButtons = (dom, selectedFormat, activeQuality, mode = computeUiMode(dom)) => {
  if (selectedFormat === 'mp3') {
    const audioFmt = uiState.currentAudioFormat || 'mp3';
    if (audioFmt !== 'mp3') {
      const roLabels = {
        original: 'Original Copy',
        flac: 'Lossless FLAC',
        wav: 'Uncompressed WAV'
      };
      const label = roLabels[audioFmt] || audioFmt.toUpperCase();
      renderReadOnlyQualityBadge(dom, `audio-ro:${audioFmt}`, '', label);
      return;
    }

    const options = [
      { value: '320kbps', label: '320k' },
      { value: '256kbps', label: '256k' },
      { value: '192kbps', label: '192k' }
    ];
    syncSegmentedQualityButtons(dom, 'mp3:list', options, activeQuality);
    return;
  }

  if (mode !== 'stream' && uiState.selectedCustomFormat) {
    const label = `Custom • ${uiState.selectedCustomFormat.label}`;
    renderReadOnlyQualityBadge(
      dom,
      `custom:${uiState.selectedCustomFormat.formatId}:${label}`,
      '4k',
      label
    );
    return;
  }

  const qState = getAdaptiveMp4QualityState(mode);
  if (qState.readOnly) {
    renderReadOnlyQualityBadge(dom, `mp4-ro:${qState.label}`, qState.value, qState.label);
    return;
  }

  const uiKey = 'mp4:' + qState.options.map((o) => `${o.value}=${o.label}`).join(',');
  syncSegmentedQualityButtons(dom, uiKey, qState.options, activeQuality);
};

export const applyAdaptiveUi = (dom) => {
  const mode = computeUiMode(dom);

  dom.modeBadge.classList.remove('hidden', 'stream');
  if (mode === 'youtube') {
    dom.modeBadge.textContent = 'YouTube';
  } else if (mode === 'stream') {
    dom.modeBadge.textContent = 'Web Stream';
    dom.modeBadge.classList.add('stream');
  } else {
    dom.modeBadge.textContent = detectNativeSiteLabel(dom.urlInput.value.trim()) || uiState.activeTabNativeSiteName || 'Web';
  }

  const hideStreams = mode === 'youtube' || uiState.detectedStreamsData.length === 0;
  dom.detectedStreamsSection.classList.toggle('hidden', hideStreams);

  if (mode === 'stream') {
    dom.urlInput.placeholder = 'Detected stream URL (or paste any link)';
  } else if (mode === 'web') {
    dom.urlInput.placeholder = 'Paste video URL or play page video to detect';
  } else {
    dom.urlInput.placeholder = 'Paste video URL (YouTube & more)';
  }

  dom.audioFormatRow.classList.toggle('hidden', uiState.currentFormat !== 'mp3');

  const preferredQuality = mode !== 'stream'
    ? (uiState.currentFormat === 'mp3'
        ? (uiState.cachedState?.mp3Quality || uiState.cachedState?.quality)
        : (uiState.cachedState?.mp4Quality || uiState.cachedState?.quality))
    : uiState.cachedState?.quality;
  updateQualityButtons(dom, uiState.currentFormat, preferredQuality, mode);

  const hasStreamSubtitles = Boolean(uiState.selectedSniffedStream?.meta?.hasSubtitles);
  const allowSubtitles = uiState.currentFormat === 'mp4' && (mode !== 'stream' || hasStreamSubtitles);
  dom.subtitleOption.classList.toggle('hidden', !allowSubtitles);
  dom.subtitleControls.classList.toggle('hidden', !allowSubtitles || !dom.includeSubtitlesCheckbox.checked);

  const checkUrl = dom.urlInput.value.trim() || uiState.activeTabUrl;
  const looksLikePlaylist = /([?&]list=|\/playlist\b|\/sets\/|\/albums?\b)/i.test(checkUrl);
  const allowPlaylist = (mode !== 'stream' && looksLikePlaylist) || dom.downloadPlaylistCheckbox.checked;
  dom.playlistOption.classList.toggle('hidden', !allowPlaylist);

  const liveSiteMatch = mode === 'youtube' || /twitch\.tv|kick\.com|\/live\//i.test(checkUrl);
  const allowLiveOptions = Boolean(uiState.selectedSniffedStream?.meta?.isLive || liveSiteMatch);
  dom.liveOption.classList.toggle('hidden', !allowLiveOptions);
  dom.liveControls.classList.toggle('hidden', !allowLiveOptions || !dom.enableLiveOptionsCheckbox.checked);

  const canUsePageVideo = mode === 'youtube' || uiState.activeTabHasVideo;
  dom.setCropStartNowBtn.classList.toggle('hidden', !canUsePageVideo);
  dom.setCropEndNowBtn.classList.toggle('hidden', !canUsePageVideo);
  dom.frameRow.classList.toggle('hidden', !canUsePageVideo);

  if (uiState.cachedState?.isDownloading) {
    dom.downloadBtnLabel.textContent = 'Add to Queue';
  } else if (uiState.currentFormat === 'mp3') {
    const audioLabels = {
      mp3: 'MP3',
      original: 'Original Audio',
      flac: 'FLAC',
      wav: 'WAV'
    };
    dom.downloadBtnLabel.textContent = `Download ${audioLabels[uiState.currentAudioFormat] || 'MP3'}`;
  } else if (mode === 'stream') {
    dom.downloadBtnLabel.textContent = 'Download MP4';
  } else {
    dom.downloadBtnLabel.textContent = 'Download';
  }
};
