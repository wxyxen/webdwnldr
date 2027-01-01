let injectionTimer = null;
let injectionAttempts = 0;
const MAX_INJECTION_ATTEMPTS = 20;
let activeCloseHandler = null;

function getOverlayRoot() {
  return document.fullscreenElement || document.body;
}

function findBestActiveVideo() {
  const videos = Array.from(document.querySelectorAll('video')).filter(
    (v) => v.videoWidth > 0 && v.videoHeight > 0 && v.readyState >= 2
  );
  if (videos.length === 0) return null;

  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;

  let bestVideo = null;
  let bestScore = -1;

  for (const v of videos) {
    const style = window.getComputedStyle ? window.getComputedStyle(v) : null;
    if (style && (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0)) {
      continue;
    }
    const rect = v.getBoundingClientRect();
    const visibleW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const visibleH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const area = visibleW * visibleH;
    const isVisible = area > 0;
    const isPlaying = !v.paused && !v.ended;
    const isPrimaryYouTubeVideo = Boolean(
      v.classList?.contains('html5-main-video') &&
      v.closest('#movie_player, #shorts-player, #c4-player')
    );

    let score = 0;
    if (isVisible) score += 1e9;
    if (isPrimaryYouTubeVideo && isVisible && area >= 40000) score += 5e8;
    if (isPlaying && (!isVisible || area >= 90000)) score += 1e7;
    else if (isPlaying) score += 1e4;
    score += area;

    if (score > bestScore) {
      bestScore = score;
      bestVideo = v;
    }
  }

  return bestVideo || videos[0];
}

function copyCurrentFrameToClipboard() {
  const video = findBestActiveVideo();
  if (!video) {
    showNotification('No active video found on current tab');
    return;
  }

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;

  try {
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(async (blob) => {
      if (!blob) {
        showNotification('Failed to capture video frame.');
        return;
      }
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showNotification('Frame copied to clipboard!');
      } catch (err) {
        showNotification(`Clipboard error: ${err?.message || 'Permission denied'}`);
      }
    }, 'image/png');
  } catch (err) {
    showNotification('Cannot capture frame from protected video');
  }
}

function isDirectYouTubeVideoUrl(urlStr) {
  if (!urlStr) return false;
  let parsed;
  try {
    parsed = new URL(urlStr, window.location.origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || '';
  if (host === 'youtu.be') {
    return path.length > 1;
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    return Boolean(
      (path === '/watch' && parsed.searchParams.get('v')) ||
      /^\/(shorts|live|embed)\/[^/?#]+/i.test(path)
    );
  }
  return false;
}

function hasNonZeroBox(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isUsablePlayer(el) {
  return Boolean(el && el.isConnected && el.querySelector('.ytp-right-controls'));
}

function findTargetPlayer() {
  const path = window.location.pathname || '';
  const isWatchOrLive = path === '/watch' || /^\/live\//i.test(path);
  const moviePlayer = document.getElementById('movie_player');

  if (isWatchOrLive) {
    return isUsablePlayer(moviePlayer) ? moviePlayer : null;
  }

  if (isUsablePlayer(moviePlayer) && hasNonZeroBox(moviePlayer)) {
    return moviePlayer;
  }

  const channelPlayer = document.getElementById('c4-player');
  if (isUsablePlayer(channelPlayer) && hasNonZeroBox(channelPlayer)) {
    return channelPlayer;
  }

  return null;
}

function resolveCurrentVideoUrl(playerEl) {
  const titleHref = playerEl?.querySelector('a.ytp-title-link[href]')?.href || '';

  if (playerEl && playerEl.id !== 'movie_player' && isDirectYouTubeVideoUrl(titleHref)) {
    return titleHref;
  }

  if (isDirectYouTubeVideoUrl(window.location.href)) {
    return window.location.href;
  }

  if (isDirectYouTubeVideoUrl(titleHref)) {
    return titleHref;
  }

  if (playerEl?.id === 'movie_player') {
    const flexy = document.querySelector('ytd-watch-flexy[video-id]');
    if (flexy && !flexy.hidden && flexy.offsetParent !== null) {
      const vid = (flexy.getAttribute('video-id') || '').trim();
      if (/^[A-Za-z0-9_-]{6,}$/.test(vid)) {
        return `https://www.youtube.com/watch?v=${vid}`;
      }
    }
  }

  const canonicalHref = document.querySelector('link[rel="canonical"]')?.href || '';
  if (isDirectYouTubeVideoUrl(canonicalHref)) {
    return canonicalHref;
  }

  return null;
}

function scheduleButtonInjection() {
  if (!chrome?.runtime?.id) return; // Replaced by a newer copy of this script
  if (injectionTimer) {
    clearTimeout(injectionTimer);
    injectionTimer = null;
  }
  injectionAttempts = 0;

  const tryInject = () => {
    const targetPlayer = findTargetPlayer();
    const controlsRight = targetPlayer?.querySelector('.ytp-right-controls');
    if (controlsRight) {
      if (controlsRight.querySelector('#ytdwnldr-container')) {
        injectionTimer = null;
        return;
      }
      const staleContainer = document.getElementById('ytdwnldr-container');
      if (staleContainer) {
        staleContainer.remove();
      }
      createYTDWNLDRButtons(controlsRight);
      injectionTimer = null;
      return;
    }

    injectionAttempts += 1;
    if (injectionAttempts < MAX_INJECTION_ATTEMPTS) {
      injectionTimer = setTimeout(tryInject, 500);
    } else {
      injectionTimer = null;
    }
  };

  tryInject();
}

function createYTDWNLDRButtons(controlsRightParam) {
  const controlsRight = controlsRightParam || findTargetPlayer()?.querySelector('.ytp-right-controls');
  if (!controlsRight) {
    return;
  }

  if (controlsRight.querySelector('#ytdwnldr-container')) {
    return;
  }

  const staleContainer = document.getElementById('ytdwnldr-container');
  if (staleContainer) {
    staleContainer.remove();
  }

  const container = document.createElement('div');
  container.id = 'ytdwnldr-container';
  container.style.cssText = 'display: inline-flex; align-items: center; height: 100%; vertical-align: top;';

  const baseButtonStyle = `
    cursor: pointer;
    width: 48px;
    height: 100%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    background: transparent;
    border: none;
  `;

  const screenshotBtn = document.createElement('button');
  screenshotBtn.className = 'ytp-button ytdwnldr-btn';
  screenshotBtn.id = 'ytdwnldr-screenshot-btn';
  screenshotBtn.title = 'Take Screenshot (Shift+Click to copy)';
  screenshotBtn.innerHTML = `
    <svg viewBox="0 0 24 24" style="width: 24px; height: 24px; pointer-events: none;">
      <g style="fill: none; stroke: #fff; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;">
        <path style="fill: none;" d="M8.5 4h7l1.5 3h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3z"/>
        <circle style="fill: none;" cx="12" cy="13" r="3.5"/>
      </g>
    </svg>
  `;
  screenshotBtn.style.cssText = baseButtonStyle;

  const downloadBtn = document.createElement('button');
  downloadBtn.className = 'ytp-button ytdwnldr-btn';
  downloadBtn.id = 'ytdwnldr-download-btn';
  downloadBtn.title = 'Download Video (WEBDWNLDR)';
  downloadBtn.innerHTML = `
    <svg viewBox="0 0 24 24" style="width: 24px; height: 24px; pointer-events: none;">
      <g style="fill: none; stroke: #fff; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;">
        <path style="fill: none;" d="M12 4v11M7 10.5l5 5 5-5M3 15v3a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3"/>
      </g>
    </svg>
  `;
  downloadBtn.style.cssText = baseButtonStyle;

  screenshotBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.shiftKey) {
      copyCurrentFrameToClipboard();
    } else {
      if (!chrome?.runtime?.id) {
        showNotification('Extension was reloaded — please refresh this YouTube tab.');
        return;
      }
      try {
        chrome.runtime.sendMessage({ action: 'take_screenshot' });
        showNotification('Taking screenshot...');
      } catch {
        showNotification('Extension was reloaded — please refresh this YouTube tab.');
      }
    }
  });

  downloadBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!chrome?.runtime?.id) {
      showNotification('Extension was updated — please refresh this YouTube tab.');
      return;
    }
    const activePlayer = downloadBtn.closest('.html5-video-player') || findTargetPlayer();
    const resolvedUrl = resolveCurrentVideoUrl(activePlayer);
    if (!resolvedUrl) {
      showNotification('Could not detect a video URL for this player. Open the video or use the extension popup.');
      return;
    }
    showDownloadOptions(resolvedUrl);
  });

  container.appendChild(screenshotBtn);
  container.appendChild(downloadBtn);

  if (controlsRight.firstChild) {
    controlsRight.insertBefore(container, controlsRight.firstChild);
  } else {
    controlsRight.appendChild(container);
  }
}

function showNotification(message) {
  const existing = document.getElementById('ytdwnldr-notification');
  if (existing) existing.remove();

  const notification = document.createElement('div');
  notification.id = 'ytdwnldr-notification';
  notification.textContent = message;
  notification.style.cssText = `
    position: fixed;
    top: 80px;
    right: 20px;
    background: rgba(0, 0, 0, 0.9);
    color: white;
    padding: 12px 20px;
    border-radius: 4px;
    z-index: 10000;
    font-family: "YouTube Sans", "Roboto", sans-serif;
    font-size: 14px;
    box-shadow: 0 2px 10px rgba(0,0,0,0.3);
  `;

  getOverlayRoot().appendChild(notification);
  setTimeout(() => notification.remove(), 3500);
}

function closeDownloadPopup() {
  const existing = document.getElementById('ytdwnldr-popup');
  if (existing) {
    existing.remove();
  }
  if (activeCloseHandler) {
    document.removeEventListener('click', activeCloseHandler);
    activeCloseHandler = null;
  }
}

function showDownloadOptions(videoUrl) {
  if (document.getElementById('ytdwnldr-popup')) {
    closeDownloadPopup();
    return;
  }

  chrome.storage.sync.get(['lastFormat', 'lastAudioFormat', 'lastQuality', 'lastMp4Quality', 'lastMp3Quality', 'lastSkipSponsors'], (prefs) => {
    if (document.getElementById('ytdwnldr-popup')) return;

    let selectedFormat = prefs?.lastFormat === 'mp3' ? 'mp3' : 'mp4';
    const savedAudioFormat = ['mp3', 'original', 'flac', 'wav'].includes(prefs?.lastAudioFormat)
      ? prefs.lastAudioFormat
      : 'mp3';
    const mp4Qualities = ['4k', '1080p', '720p'];
    const mp3Qualities = ['320kbps', '256kbps', '192kbps'];
    const skipSponsors = Boolean(prefs?.lastSkipSponsors);

    let selectedMp4Quality = mp4Qualities.includes(prefs?.lastMp4Quality)
      ? prefs.lastMp4Quality
      : (mp4Qualities.includes(prefs?.lastQuality) ? prefs.lastQuality : '1080p');
    let selectedMp3Quality = mp3Qualities.includes(prefs?.lastMp3Quality)
      ? prefs.lastMp3Quality
      : (mp3Qualities.includes(prefs?.lastQuality) ? prefs.lastQuality : '320kbps');
    let selectedQuality = selectedFormat === 'mp3' ? selectedMp3Quality : selectedMp4Quality;

    const popup = document.createElement('div');
    popup.id = 'ytdwnldr-popup';
    popup.style.cssText = `
      position: fixed;
      top: 80px;
      right: 20px;
      background: #1a1a1a;
      color: white;
      padding: 20px;
      border-radius: 8px;
      z-index: 10000;
      font-family: "YouTube Sans", "Roboto", sans-serif;
      box-shadow: 0 4px 20px rgba(0,0,0,0.5);
      min-width: 300px;
    `;

    const buildQualityButtons = (format, active) => {
      const options = format === 'mp3'
        ? [
          { value: '320kbps', label: '320kbps' },
          { value: '256kbps', label: '256kbps' },
          { value: '192kbps', label: '192kbps' }
        ]
        : [
          { value: '4k', label: '4K' },
          { value: '1080p', label: '1080p' },
          { value: '720p', label: '720p' }
        ];
      return options
        .map((opt) => {
          const isActive = opt.value === active;
          const bg = isActive ? '#a40a69' : '#2d2d2d';
          const cls = isActive ? 'ytdwnldr-quality-btn active' : 'ytdwnldr-quality-btn';
          return `<button class="${cls}" data-quality="${opt.value}" style="flex: 1; padding: 8px; background: ${bg}; border: none; color: white; cursor: pointer; border-radius: 4px;">${opt.label}</button>`;
        })
        .join('');
    };

    const mp4Bg = selectedFormat === 'mp4' ? '#a40a69' : '#2d2d2d';
    const mp3Bg = selectedFormat === 'mp3' ? '#a40a69' : '#2d2d2d';

    popup.innerHTML = `
      <div style="margin-bottom: 15px; font-weight: bold; font-size: 16px;">Download Video</div>
      <div style="margin-bottom: 10px;">
        <label style="font-size: 12px; color: #b0b0b0;">Format:</label>
        <div style="display: flex; gap: 5px; margin-top: 5px;">
          <button class="ytdwnldr-format-btn ${selectedFormat === 'mp4' ? 'active' : ''}" data-format="mp4" style="flex: 1; padding: 8px; background: ${mp4Bg}; border: none; color: white; cursor: pointer; border-radius: 4px;">MP4</button>
          <button class="ytdwnldr-format-btn ${selectedFormat === 'mp3' ? 'active' : ''}" data-format="mp3" style="flex: 1; padding: 8px; background: ${mp3Bg}; border: none; color: white; cursor: pointer; border-radius: 4px;">MP3</button>
        </div>
      </div>
      <div style="margin-bottom: 15px;">
        <label style="font-size: 12px; color: #b0b0b0;">Quality:</label>
        <div id="ytdwnldr-quality-container" style="display: flex; gap: 5px; margin-top: 5px;">
          ${buildQualityButtons(selectedFormat, selectedQuality)}
        </div>
      </div>
      <button id="ytdwnldr-start-download" style="width: 100%; padding: 12px; background: #a40a69; border: none; color: white; cursor: pointer; border-radius: 4px; font-weight: bold; font-size: 14px;">Start Download</button>
      <button id="ytdwnldr-close" style="width: 100%; padding: 8px; background: transparent; border: 1px solid #3a3a3a; color: white; cursor: pointer; border-radius: 4px; margin-top: 8px;">Close</button>
    `;

    getOverlayRoot().appendChild(popup);

    const attachQualityHandlers = () => {
      popup.querySelectorAll('.ytdwnldr-quality-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          popup.querySelectorAll('.ytdwnldr-quality-btn').forEach((b) => {
            b.style.background = '#2d2d2d';
            b.classList.remove('active');
          });
          btn.style.background = '#a40a69';
          btn.classList.add('active');
          selectedQuality = btn.dataset.quality;
          if (selectedFormat === 'mp3') {
            selectedMp3Quality = selectedQuality;
          } else {
            selectedMp4Quality = selectedQuality;
          }
        });
      });
    };

    popup.querySelectorAll('.ytdwnldr-format-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        popup.querySelectorAll('.ytdwnldr-format-btn').forEach((b) => {
          b.style.background = '#2d2d2d';
          b.classList.remove('active');
        });
        btn.style.background = '#a40a69';
        btn.classList.add('active');
        selectedFormat = btn.dataset.format;
        selectedQuality = selectedFormat === 'mp3' ? selectedMp3Quality : selectedMp4Quality;

        const qualityContainer = popup.querySelector('#ytdwnldr-quality-container');
        qualityContainer.innerHTML = buildQualityButtons(selectedFormat, selectedQuality);
        attachQualityHandlers();
      });
    });

    attachQualityHandlers();

    popup.querySelector('#ytdwnldr-start-download').addEventListener('click', () => {
      chrome.runtime.sendMessage(
        {
          action: 'download',
          url: videoUrl,
          format: selectedFormat,
          audioFormat: savedAudioFormat,
          quality: selectedQuality,
          downloadPlaylist: false,
          skipSponsors,
          enableCropping: false,
          exactCut: false,
          cropStart: '',
          cropEnd: '',
          fromQuickAction: true
        },
        (response) => {
          if (chrome.runtime.lastError) {
            showNotification('Could not communicate with extension.');
          } else if (response && response.success && response.queued) {
            showNotification(`Added to queue (#${response.position})!`);
          } else if (response && response.success) {
            showNotification('Download started! Check extension popup for progress.');
          } else {
            showNotification(response?.error || 'Download already in progress.');
          }
        }
      );

      closeDownloadPopup();
    });

    popup.querySelector('#ytdwnldr-close').addEventListener('click', closeDownloadPopup);

    setTimeout(() => {
      if (!document.getElementById('ytdwnldr-popup')) return;
      activeCloseHandler = (e) => {
        if (!popup.contains(e.target)) {
          closeDownloadPopup();
        }
      };
      document.addEventListener('click', activeCloseHandler);
    }, 100);
  });
}

// Re-parent overlay elements when entering or exiting fullscreen
document.addEventListener('fullscreenchange', () => {
  const root = getOverlayRoot();
  const popup = document.getElementById('ytdwnldr-popup');
  if (popup && popup.parentElement !== root) {
    root.appendChild(popup);
  }
  const notification = document.getElementById('ytdwnldr-notification');
  if (notification && notification.parentElement !== root) {
    root.appendChild(notification);
  }
});

// Listen for messages from background script
chrome.runtime.onMessage.addListener((message) => {
  if (message.action === 'status_update') {
    if (message.toast) {
      showNotification(message.toast);
    } else if (message.state?.status?.includes('Screenshot saved')) {
      showNotification(message.state.status);
    } else if (message.state?.isComplete) {
      showNotification(message.state.status || 'Download complete!');
    }
  }
});

// Remove anything left behind by an older copy of this script (see background/reinject.js)
['ytdwnldr-container', 'ytdwnldr-popup', 'ytdwnldr-notification'].forEach((id) => {
  document.getElementById(id)?.remove();
});

// Initialize player controls and re-check on YouTube SPA navigation
scheduleButtonInjection();
window.addEventListener('yt-navigate-finish', scheduleButtonInjection);
window.addEventListener('yt-page-data-updated', scheduleButtonInjection);
window.addEventListener('yt-player-updated', scheduleButtonInjection);
window.addEventListener('popstate', scheduleButtonInjection);
