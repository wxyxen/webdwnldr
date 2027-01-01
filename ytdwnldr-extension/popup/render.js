import { applyAdaptiveUi } from './adaptive.js';
import { runDiagnostics } from './diagnostics.js';
import { loadHistory, renderPausedJobs, renderQueue } from './queueHistory.js';
import { uiState } from './state.js';
import { updateStatusColor } from './utils.js';

export const updateUI = (dom, state) => {
  if (!state) return;
  uiState.cachedState = state;
  const statusText = state.status || 'Ready';
  const pct = typeof state.percentage === 'number' ? state.percentage : 0;
  const isLive = Boolean(state.isLiveRecording);
  const queueItems = Array.isArray(state.queue) ? state.queue : [];

  dom.statusDiv.textContent = statusText;
  if (isLive && (state.percentage === null || state.percentage === undefined)) {
    dom.progressBar.classList.add('live-indeterminate');
    dom.progressBar.value = 100;
    dom.progressText.textContent = state.liveElapsed || 'LIVE';
  } else {
    dom.progressBar.classList.remove('live-indeterminate');
    dom.progressBar.value = pct;
    dom.progressText.textContent = `${Math.round(pct)}%`;
  }

  uiState.currentFormat = state.format || 'mp4';
  uiState.currentAudioFormat = state.audioFormat || 'mp3';

  dom.downloadForm.classList.add('hidden');
  dom.downloadingControls.classList.add('hidden');
  dom.postDownloadControls.classList.add('hidden');

  const toolsDisabled = Boolean(state.isUpdating || state.isDownloading);
  dom.toolYtdlpBtn.disabled = toolsDisabled;
  dom.toolFfmpegBtn.disabled = toolsDisabled;
  dom.toolAria2cBtn.disabled = toolsDisabled;
  dom.downloadBtn.disabled = Boolean(state.isUpdating);

  dom.errorActions.classList.toggle(
    'hidden',
    Boolean(state.isDownloading || !state.canRetry)
  );
  if (dom.retryBtn) {
    dom.retryBtn.textContent = state.canResume ? 'Resume Download' : 'Retry Download';
  }
  if (dom.refreshResumeBtn) {
    dom.refreshResumeBtn.classList.toggle(
      'hidden',
      Boolean(state.isDownloading || !state.canResume || !state.needsTokenRefresh)
    );
  }

  const toolStatus = typeof state.toolUpdateStatus === 'string' ? state.toolUpdateStatus.trim() : '';
  if (toolStatus && toolStatus !== uiState.lastToolUpdateStatus) {
    uiState.lastToolUpdateStatus = toolStatus;
    dom.updateStatusDiv.textContent = toolStatus;
    const lowerToolStatus = toolStatus.toLowerCase();
    if (toolStatus.includes('✓')) {
      dom.updateStatusDiv.style.color = 'var(--success)';
    } else if (lowerToolStatus.includes('error') || lowerToolStatus.includes('failed')) {
      dom.updateStatusDiv.style.color = 'var(--error)';
    } else {
      dom.updateStatusDiv.style.color = 'var(--text-secondary)';
    }
  }

  if (uiState.lastWasUpdating && !state.isUpdating && uiState.isSettingsOpen) {
    runDiagnostics(dom);
  }
  uiState.lastWasUpdating = Boolean(state.isUpdating);

  if (state.isComplete && !uiState.lastWasComplete) {
    loadHistory(dom);
  }
  uiState.lastWasComplete = Boolean(state.isComplete);

  // Sync settings view controls regardless of active download state
  if (document.activeElement !== dom.downloadDirInput) {
    dom.downloadDirInput.value = state.downloadDir || '';
  }
  const skipSponsors = Boolean(state.skipSponsors);
  dom.skipSponsorsCheckbox.checked = skipSponsors;
  dom.sponsorBlockCategoriesPanel.classList.toggle('hidden', !skipSponsors);
  const activeSbCats = Array.isArray(state.sponsorBlockCategories) && state.sponsorBlockCategories.length > 0
    ? state.sponsorBlockCategories
    : ['sponsor'];
  dom.sponsorBlockCategoriesPanel.querySelectorAll('.sb-chip').forEach((chip) => {
    chip.classList.toggle('active', activeSbCats.includes(chip.dataset.sbCat));
  });

  dom.embedChaptersCheckbox.checked = Boolean(state.embedChapters);
  dom.preferH264Checkbox.checked = Boolean(state.preferH264);
  if (dom.desktopNotificationsCheckbox) {
    dom.desktopNotificationsCheckbox.checked = state.desktopNotifications !== false;
  }
  dom.autoFillUrlCheckbox.checked = state.autoFillUrl !== false;
  dom.useBrowserCookiesCheckbox.checked = state.useBrowserCookies !== false;
  dom.useYouTubeCookiesCheckbox.checked = Boolean(state.useYouTubeCookies);
  dom.useYouTubeCookiesCheckbox.disabled = state.useBrowserCookies === false;
  if (dom.forceIpv4Checkbox) {
    dom.forceIpv4Checkbox.checked = Boolean(state.forceIpv4);
  }
  const profilesCount = Number(state.domainProfilesCount) || 0;
  if (dom.domainProfilesMeta) {
    dom.domainProfilesMeta.textContent = profilesCount > 0
      ? `${profilesCount} site${profilesCount === 1 ? '' : 's'} cached`
      : 'None cached';
  }
  if (dom.clearDomainProfilesBtn) {
    dom.clearDomainProfilesBtn.disabled = profilesCount === 0;
  }
  const activeFragVal = (
    state.concurrentFragments === 'auto' ||
    ![1, 2, 4, 8].includes(Number(state.concurrentFragments))
  )
    ? 'auto'
    : String(state.concurrentFragments);
  dom.concurrentFragmentsGroup.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.fragments === activeFragVal);
  });
  const activeMaxConcVal = [1, 2, 3].includes(Number(state.maxConcurrentDownloads))
    ? String(state.maxConcurrentDownloads)
    : '1';
  dom.maxConcurrentGroup.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.concurrent === activeMaxConcVal);
  });
  dom.defaultExactCutCheckbox.checked = Boolean(state.defaultExactCut);
  dom.autoUpdateYtDlpCheckbox.checked = Boolean(state.autoUpdateYtDlp);
  if (document.activeElement !== dom.subtitleLangsInput) {
    dom.subtitleLangsInput.value = state.subtitleLangs || 'en';
  }
  dom.embedSubtitlesCheckbox.checked = Boolean(state.embedSubtitles);

  renderQueue(dom, queueItems, state.isDownloading);
  renderPausedJobs(dom, state.pausedJobs);

  if (state.isDownloading) {
    dom.downloadingControls.classList.remove('hidden');
    const activeJobs = Array.isArray(state.activeJobs) ? state.activeJobs : [];

    if (activeJobs.length > 1) {
      dom.activeJobBadge.textContent = `${activeJobs.length}X`;
      dom.activeJobTitle.textContent = 'Simultaneous Downloads';
      dom.playlistProgressBlock.classList.add('hidden');
      dom.itemProgressLabel.classList.add('hidden');
      dom.liveRecBadge.classList.add('hidden');
      dom.downloadMetricsRow?.classList.add('hidden');
      dom.stopSaveBtn.classList.add('hidden');
      dom.skipBtn.classList.add('hidden');
      dom.pauseBtn?.classList.add('hidden');
      dom.stopBtnLabel.textContent = 'Stop All';

      dom.activeJobsList.classList.remove('hidden');
      const existingRows = new Map();
      for (const el of Array.from(dom.activeJobsList.children)) {
        const key = el.dataset?.jobId;
        if (key) existingRows.set(key, el);
      }

      const activeKeys = new Set();
      for (const job of activeJobs) {
        const key = String(job.jobId);
        activeKeys.add(key);
        const jFmt = job.format === 'mp3' ? (job.audioFormat || 'mp3') : (job.format || 'mp4');
        const jPct = typeof job.percentage === 'number' ? Math.round(job.percentage) : 0;
        const pctLabel = job.isLiveRecording && job.percentage == null ? (job.liveElapsed || 'LIVE') : `${jPct}%`;
        const metricParts = [];
        if (job.stalled) metricParts.push('Stalled — reconnecting...');
        if (job.speed) metricParts.push(job.speed);
        if (job.eta) metricParts.push(`ETA ${job.eta}`);
        if (typeof job.workers === 'number' && job.workers > 0) metricParts.push(`${job.workers}x`);
        if (job.fragProgress) metricParts.push(`Frag ${job.fragProgress}`);
        if (Number(job.skippedFragments) > 0) metricParts.push(`${job.skippedFragments} skipped`);
        const metricText = metricParts.join(' • ');

        let row = existingRows.get(key);
        const wantMode = job.isLiveRecording ? 'live' : 'vod';
        if (!row || row.dataset.jobMode !== wantMode) {
          if (row) row.remove();
          row = document.createElement('div');
          row.className = 'active-job-row';
          row.dataset.jobId = key;
          row.dataset.jobMode = wantMode;

          const top = document.createElement('div');
          top.className = 'active-job-row-top';

          const fmtBadge = document.createElement('span');
          fmtBadge.className = 'active-job-badge';

          const titleEl = document.createElement('span');
          titleEl.className = 'active-job-row-title';

          const pctEl = document.createElement('span');
          pctEl.className = 'active-job-row-pct';

          top.appendChild(fmtBadge);
          top.appendChild(titleEl);
          top.appendChild(pctEl);

          if (job.isLiveRecording) {
            const saveRowBtn = document.createElement('button');
            saveRowBtn.type = 'button';
            saveRowBtn.className = 'queue-icon-btn save-row-btn';
            saveRowBtn.textContent = '✓';
            saveRowBtn.title = 'Stop & Save recording';
            saveRowBtn.addEventListener('click', () => {
              chrome.runtime.sendMessage({ action: 'stop_download', jobId: job.jobId, saveRecording: true });
            });
            top.appendChild(saveRowBtn);
          } else {
            const pauseRowBtn = document.createElement('button');
            pauseRowBtn.type = 'button';
            pauseRowBtn.className = 'queue-icon-btn pause-row-btn';
            pauseRowBtn.textContent = '⏸';
            pauseRowBtn.title = 'Pause download (keep progress)';
            pauseRowBtn.addEventListener('click', () => {
              chrome.runtime.sendMessage({ action: 'pause_download', jobId: job.jobId });
            });
            top.appendChild(pauseRowBtn);
          }

          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'queue-icon-btn';
          cancelBtn.textContent = '×';
          cancelBtn.title = job.isLiveRecording ? 'Discard recording' : 'Stop this download';
          cancelBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'stop_download', jobId: job.jobId });
          });
          top.appendChild(cancelBtn);

          const metaRow = document.createElement('div');
          metaRow.className = 'active-job-row-meta hidden';

          const bar = document.createElement('progress');
          bar.className = 'active-job-row-bar';
          bar.max = 100;

          row.appendChild(top);
          row.appendChild(metaRow);
          row.appendChild(bar);
          dom.activeJobsList.appendChild(row);
        }

        const fmtBadge = row.querySelector('.active-job-badge');
        const titleEl = row.querySelector('.active-job-row-title');
        const pctEl = row.querySelector('.active-job-row-pct');
        const metaRow = row.querySelector('.active-job-row-meta');
        const bar = row.querySelector('.active-job-row-bar');

        if (fmtBadge) fmtBadge.textContent = String(jFmt).toUpperCase();
        if (titleEl) {
          titleEl.textContent = job.title || job.url || 'Downloading...';
          titleEl.title = job.url || job.title || '';
        }
        if (pctEl) pctEl.textContent = pctLabel;
        if (metaRow) {
          metaRow.textContent = metricText;
          metaRow.className = job.stalled
            ? 'active-job-row-meta stalled'
            : (metricText ? 'active-job-row-meta' : 'active-job-row-meta hidden');
        }
        if (bar) bar.value = jPct;
      }

      for (const [key, el] of existingRows.entries()) {
        if (!activeKeys.has(key)) el.remove();
      }
    } else {
      dom.activeJobsList.classList.add('hidden');
      dom.activeJobsList.textContent = '';
      const activeFmtRaw = state.activeJob?.format === 'mp3'
        ? (state.activeJob?.audioFormat || 'mp3')
        : (state.activeJob?.format || state.format || 'mp4');
      dom.activeJobBadge.textContent = String(activeFmtRaw).toUpperCase();
      dom.activeJobTitle.textContent = state.activeJob?.title || state.activeJob?.url || 'Downloading...';

      const hasSpeed = Boolean(state.speed);
      const hasEta = Boolean(state.eta);
      const hasWorkers = typeof state.workers === 'number' && state.workers > 0;
      const hasFrags = Boolean(state.fragProgress);
      const skippedCount = Number(state.skippedFragments) || 0;
      const hasSkipped = skippedCount > 0;
      const isStalled = Boolean(state.stalled);
      if (dom.downloadMetricsRow) {
        const showMetrics = !isLive && (hasSpeed || hasEta || hasWorkers || hasFrags || hasSkipped || isStalled);
        dom.downloadMetricsRow.classList.toggle('hidden', !showMetrics);
        if (dom.metricSpeed) {
          dom.metricSpeed.classList.toggle('hidden', !hasSpeed);
          dom.metricSpeed.textContent = hasSpeed ? state.speed : '';
        }
        if (dom.metricEta) {
          dom.metricEta.classList.toggle('hidden', !hasEta);
          dom.metricEta.textContent = hasEta ? `ETA ${state.eta}` : '';
        }
        if (dom.metricWorkers) {
          dom.metricWorkers.classList.toggle('hidden', !hasWorkers);
          dom.metricWorkers.textContent = hasWorkers ? `${state.workers}x` : '';
        }
        if (dom.metricFrags) {
          dom.metricFrags.classList.toggle('hidden', !hasFrags);
          dom.metricFrags.textContent = hasFrags ? `Frag ${state.fragProgress}` : '';
        }
        if (dom.metricSkipped) {
          dom.metricSkipped.classList.toggle('hidden', !hasSkipped);
          dom.metricSkipped.textContent = hasSkipped ? `${skippedCount} skipped` : '';
        }
        if (dom.metricStallBadge) {
          dom.metricStallBadge.classList.toggle('hidden', !isStalled);
        }
      }

      const plProg = state.playlistProgress;
      if (plProg && plProg.total > 0) {
        const overallPct = typeof plProg.overallPercentage === 'number' ? plProg.overallPercentage : 0;
        dom.playlistProgressBlock.classList.remove('hidden');
        dom.itemProgressLabel.classList.remove('hidden');
        dom.playlistProgressLabel.textContent = `Video ${plProg.index} of ${plProg.total}`;
        dom.playlistProgressText.textContent = `${Math.round(overallPct)}%`;
        dom.playlistProgressBar.value = overallPct;
        dom.playlistItemTitle.textContent = plProg.itemTitle || plProg.playlistTitle || '';
        dom.playlistItemTitle.classList.toggle('hidden', !dom.playlistItemTitle.textContent);
      } else {
        dom.playlistProgressBlock.classList.add('hidden');
        dom.itemProgressLabel.classList.add('hidden');
      }

      dom.liveRecBadge.classList.toggle('hidden', !isLive);
      dom.stopSaveBtn.classList.toggle('hidden', !isLive);
      dom.skipBtn.classList.toggle('hidden', queueItems.length === 0);
      dom.pauseBtn?.classList.toggle('hidden', isLive);
      dom.stopBtnLabel.textContent = isLive ? 'Discard' : (queueItems.length > 0 ? 'Stop All' : 'Stop Download');
    }
  }

  if (state.isComplete && !state.isDownloading) {
    dom.postDownloadControls.classList.remove('hidden');
    updateStatusColor(dom.statusDiv, statusText, true);
  } else {
    dom.downloadForm.classList.remove('hidden');

    // Always keep format & audio-format active highlights accurate even while downloading
    dom.formatMp4Btn.classList.toggle('active', uiState.currentFormat !== 'mp3');
    dom.formatMp3Btn.classList.toggle('active', uiState.currentFormat === 'mp3');
    dom.audioFormatRow.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.audioFormat === uiState.currentAudioFormat);
    });

    if (!state.isDownloading || !uiState.hasSyncedFormOnce) {
      dom.includeSubtitlesCheckbox.checked = Boolean(state.includeSubtitles);
      dom.quickEmbedSubtitlesCheckbox.checked = Boolean(state.embedSubtitles);
      if (document.activeElement !== dom.quickSubtitleLangsInput) {
        dom.quickSubtitleLangsInput.value = state.subtitleLangs || 'en';
      }

      dom.downloadPlaylistCheckbox.checked = Boolean(state.downloadPlaylist);
      dom.enableCroppingCheckbox.checked = Boolean(state.enableCropping);
      dom.exactCutCheckbox.checked = Boolean(state.exactCut);
      dom.cropControls.classList.toggle('hidden', !dom.enableCroppingCheckbox.checked);

      if (document.activeElement !== dom.cropStartInput) {
        dom.cropStartInput.value = state.cropStart || '';
      }
      if (document.activeElement !== dom.cropEndInput) {
        dom.cropEndInput.value = state.cropEnd || '';
      }
      dom.liveFromStartCheckbox.checked = Boolean(state.liveFromStart);
      if (document.activeElement !== dom.liveDurationInput) {
        dom.liveDurationInput.value = state.liveDuration || '';
      }
      dom.enableLiveOptionsCheckbox.checked = Boolean(
        state.enableLiveOptions || state.liveFromStart || state.liveDuration
      );
      uiState.hasSyncedFormOnce = true;
    }

    applyAdaptiveUi(dom);
    if (state.isDownloading) {
      dom.statusDiv.style.color = 'var(--text-secondary)';
    } else {
      updateStatusColor(dom.statusDiv, statusText, false);
    }
  }
};
