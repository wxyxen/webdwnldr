const SVG_NS = 'http://www.w3.org/2000/svg';

export const createSvgIcon = (kind) => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 24 24');

  if (kind === 'play') {
    svg.setAttribute('fill', 'currentColor');
    const poly = document.createElementNS(SVG_NS, 'polygon');
    poly.setAttribute('points', '6 4 20 12 6 20 6 4');
    svg.appendChild(poly);
  } else if (kind === 'folder') {
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z');
    svg.appendChild(path);
  } else if (kind === 'remove') {
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    const line1 = document.createElementNS(SVG_NS, 'line');
    line1.setAttribute('x1', '18');
    line1.setAttribute('y1', '6');
    line1.setAttribute('x2', '6');
    line1.setAttribute('y2', '18');
    const line2 = document.createElementNS(SVG_NS, 'line');
    line2.setAttribute('x1', '6');
    line2.setAttribute('y1', '6');
    line2.setAttribute('x2', '18');
    line2.setAttribute('y2', '18');
    svg.appendChild(line1);
    svg.appendChild(line2);
  }
  return svg;
};

export const getPopupElements = () => ({
  // View & Header Elements
  mainView: document.getElementById('main-view'),
  settingsView: document.getElementById('settings-view'),
  headerMainLeft: document.getElementById('headerMainLeft'),
  modeBadge: document.getElementById('modeBadge'),
  settingsBackBtn: document.getElementById('settingsBackBtn'),
  settingsToggleBtn: document.getElementById('settingsToggleBtn'),
  batchToggleBtn: document.getElementById('batchToggleBtn'),
  showLogsBtn: document.getElementById('showLogsBtn'),

  // Main View Elements
  downloadForm: document.getElementById('download-form'),
  downloadingControls: document.getElementById('downloading-controls'),
  progressContainer: document.getElementById('progressContainer'),
  progressBar: document.getElementById('progressBar'),
  progressText: document.getElementById('progressText'),
  downloadMetricsRow: document.getElementById('downloadMetricsRow'),
  metricSpeed: document.getElementById('metricSpeed'),
  metricEta: document.getElementById('metricEta'),
  metricWorkers: document.getElementById('metricWorkers'),
  metricFrags: document.getElementById('metricFrags'),
  metricSkipped: document.getElementById('metricSkipped'),
  metricStallBadge: document.getElementById('metricStallBadge'),
  postDownloadControls: document.getElementById('post-download-controls'),

  urlInput: document.getElementById('url'),
  inspectUrlBtn: document.getElementById('inspectUrlBtn'),
  fetchUrlBtn: document.getElementById('fetchUrlBtn'),
  batchPanel: document.getElementById('batch-panel'),
  batchCountLabel: document.getElementById('batchCountLabel'),
  closeBatchBtn: document.getElementById('closeBatchBtn'),
  batchUrlsInput: document.getElementById('batchUrlsInput'),
  batchStartBtn: document.getElementById('batchStartBtn'),
  batchQueueBtn: document.getElementById('batchQueueBtn'),
  inspectPanel: document.getElementById('inspect-panel'),
  inspectMeta: document.getElementById('inspectMeta'),
  clearInspectBtn: document.getElementById('clearInspectBtn'),
  inspectFormatsGroup: document.getElementById('inspectFormatsGroup'),
  inspectSubtitlesRow: document.getElementById('inspectSubtitlesRow'),
  inspectSubtitlesGroup: document.getElementById('inspectSubtitlesGroup'),
  detectedStreamsSection: document.getElementById('detected-streams-section'),
  detectedStreamsTitle: document.getElementById('detectedStreamsTitle'),
  streamPreviewCard: document.getElementById('stream-preview-card'),
  inlinePreviewMeta: document.getElementById('inlinePreviewMeta'),
  popoutPreviewBtn: document.getElementById('popoutPreviewBtn'),
  closePreviewBtn: document.getElementById('closePreviewBtn'),
  inlinePreviewVideo: document.getElementById('inlinePreviewVideo'),
  inlinePreviewMsg: document.getElementById('inlinePreviewMsg'),
  detectedStreamsList: document.getElementById('detectedStreamsList'),
  toggleSubTracksBtn: document.getElementById('toggleSubTracksBtn'),
  subTracksToggleLabel: document.getElementById('subTracksToggleLabel'),
  subTracksList: document.getElementById('subTracksList'),
  clearStreamsBtn: document.getElementById('clearStreamsBtn'),

  formatMp4Btn: document.getElementById('format-mp4'),
  formatMp3Btn: document.getElementById('format-mp3'),
  qualityOptionsDiv: document.getElementById('quality-options'),
  audioFormatRow: document.getElementById('audio-format-row'),
  includeSubtitlesCheckbox: document.getElementById('includeSubtitles'),
  subtitleOption: document.getElementById('subtitle-option'),
  subtitleControls: document.getElementById('subtitle-controls'),
  quickSubtitleLangsInput: document.getElementById('quickSubtitleLangs'),
  quickEmbedSubtitlesCheckbox: document.getElementById('quickEmbedSubtitles'),
  quickSubtitlesStatus: document.getElementById('quickSubtitlesStatus'),
  quickSubtitlesChips: document.getElementById('quickSubtitlesChips'),
  playlistOption: document.getElementById('playlist-option'),
  downloadPlaylistCheckbox: document.getElementById('downloadPlaylist'),
  liveOption: document.getElementById('live-option'),
  enableLiveOptionsCheckbox: document.getElementById('enableLiveOptions'),
  liveControls: document.getElementById('live-controls'),
  liveFromStartCheckbox: document.getElementById('liveFromStart'),
  liveDurationInput: document.getElementById('liveDuration'),

  enableCroppingCheckbox: document.getElementById('enableCropping'),
  cropControls: document.getElementById('crop-controls'),
  cropStartInput: document.getElementById('cropStart'),
  cropEndInput: document.getElementById('cropEnd'),
  setCropStartNowBtn: document.getElementById('setCropStartNowBtn'),
  setCropEndNowBtn: document.getElementById('setCropEndNowBtn'),
  cropSliderWrap: document.getElementById('cropSliderWrap'),
  cropSelectionDuration: document.getElementById('cropSelectionDuration'),
  cropTotalDuration: document.getElementById('cropTotalDuration'),
  cropResetBtn: document.getElementById('cropResetBtn'),
  cropSliderFill: document.getElementById('cropSliderFill'),
  cropStartRange: document.getElementById('cropStartRange'),
  cropEndRange: document.getElementById('cropEndRange'),
  exactCutCheckbox: document.getElementById('exactCut'),

  downloadBtn: document.getElementById('downloadBtn'),
  downloadBtnLabel: document.getElementById('downloadBtnLabel'),
  frameRow: document.getElementById('frame-row'),
  screenshotBtn: document.getElementById('screenshotBtn'),
  copyScreenshotBtn: document.getElementById('copyScreenshotBtn'),
  liveRecBadge: document.getElementById('liveRecBadge'),
  activeJobBadge: document.getElementById('activeJobBadge'),
  activeJobTitle: document.getElementById('activeJobTitle'),
  playlistProgressBlock: document.getElementById('playlistProgressBlock'),
  playlistProgressLabel: document.getElementById('playlistProgressLabel'),
  playlistItemTitle: document.getElementById('playlistItemTitle'),
  playlistProgressBar: document.getElementById('playlistProgressBar'),
  playlistProgressText: document.getElementById('playlistProgressText'),
  itemProgressLabel: document.getElementById('itemProgressLabel'),
  activeJobsList: document.getElementById('activeJobsList'),
  stopSaveBtn: document.getElementById('stopSaveBtn'),
  skipBtn: document.getElementById('skipBtn'),
  pauseBtn: document.getElementById('pauseBtn'),
  stopBtn: document.getElementById('stopBtn'),
  stopBtnLabel: document.getElementById('stopBtnLabel'),
  downloadingLogsBtn: document.getElementById('downloadingLogsBtn'),
  pausedSection: document.getElementById('paused-section'),
  pausedTitle: document.getElementById('pausedTitle'),
  pausedList: document.getElementById('pausedList'),
  queueSection: document.getElementById('queue-section'),
  queueTitle: document.getElementById('queueTitle'),
  startQueueBtn: document.getElementById('startQueueBtn'),
  clearQueueBtn: document.getElementById('clearQueueBtn'),
  queueList: document.getElementById('queueList'),
  newDownloadBtn: document.getElementById('newDownloadBtn'),
  playBtn: document.getElementById('playBtn'),
  folderBtn: document.getElementById('folderBtn'),
  statusDiv: document.getElementById('status'),
  errorActions: document.getElementById('error-actions'),
  retryBtn: document.getElementById('retryBtn'),
  refreshResumeBtn: document.getElementById('refreshResumeBtn'),

  // History Elements
  toggleHistoryBtn: document.getElementById('toggleHistoryBtn'),
  historyToggleLabel: document.getElementById('historyToggleLabel'),
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  historyList: document.getElementById('history-list'),

  // Settings View Elements
  settingsTabsGroup: document.getElementById('settingsTabsGroup'),
  settingsTabGeneral: document.getElementById('settings-tab-general'),
  settingsTabAdvanced: document.getElementById('settings-tab-advanced'),
  settingsTabTools: document.getElementById('settings-tab-tools'),
  downloadDirInput: document.getElementById('downloadDirInput'),
  browseDirBtn: document.getElementById('browseDirBtn'),
  resetDirBtn: document.getElementById('resetDirBtn'),
  generalStatus: document.getElementById('generalStatus'),
  skipSponsorsCheckbox: document.getElementById('skipSponsors'),
  sponsorBlockCategoriesPanel: document.getElementById('sponsorblock-categories-panel'),
  embedChaptersCheckbox: document.getElementById('embedChapters'),
  preferH264Checkbox: document.getElementById('preferH264'),
  desktopNotificationsCheckbox: document.getElementById('desktopNotifications'),
  autoFillUrlCheckbox: document.getElementById('autoFillUrl'),
  useBrowserCookiesCheckbox: document.getElementById('useBrowserCookies'),
  useYouTubeCookiesCheckbox: document.getElementById('useYouTubeCookies'),
  forceIpv4Checkbox: document.getElementById('forceIpv4'),
  domainProfilesMeta: document.getElementById('domainProfilesMeta'),
  clearDomainProfilesBtn: document.getElementById('clearDomainProfilesBtn'),
  concurrentFragmentsGroup: document.getElementById('concurrentFragmentsGroup'),
  maxConcurrentGroup: document.getElementById('maxConcurrentGroup'),
  subtitleLangsInput: document.getElementById('subtitleLangs'),
  embedSubtitlesCheckbox: document.getElementById('embedSubtitles'),
  defaultExactCutCheckbox: document.getElementById('defaultExactCut'),
  toolYtdlpMeta: document.getElementById('toolYtdlpMeta'),
  toolYtdlpBtn: document.getElementById('toolYtdlpBtn'),
  toolFfmpegMeta: document.getElementById('toolFfmpegMeta'),
  toolFfmpegBtn: document.getElementById('toolFfmpegBtn'),
  toolAria2cMeta: document.getElementById('toolAria2cMeta'),
  toolAria2cBtn: document.getElementById('toolAria2cBtn'),
  autoUpdateYtDlpCheckbox: document.getElementById('autoUpdateYtDlp'),
  updateStatusDiv: document.getElementById('updateStatus'),
  settingsLogsBtn: document.getElementById('settingsLogsBtn'),
  runDiagnosticsBtn: document.getElementById('runDiagnosticsBtn'),
  appUpdateBox: document.getElementById('app-update'),
  appUpdateText: document.getElementById('appUpdateText'),
  appUpdateGetBtn: document.getElementById('appUpdateGetBtn'),
  appUpdateDismissBtn: document.getElementById('appUpdateDismissBtn'),
  diagHostStatus: document.getElementById('diagHostStatus'),
  diagGpuStatus: document.getElementById('diagGpuStatus'),
  diagJsStatus: document.getElementById('diagJsStatus')
});
