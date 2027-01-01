document.addEventListener('DOMContentLoaded', () => {
  const previewBadge = document.getElementById('previewBadge');
  const previewTitle = document.getElementById('previewTitle');
  const previewMeta = document.getElementById('previewMeta');
  const previewCopyFrameBtn = document.getElementById('previewCopyFrameBtn');
  const previewSaveFrameBtn = document.getElementById('previewSaveFrameBtn');
  const previewDownloadBtn = document.getElementById('previewDownloadBtn');
  const previewVideo = document.getElementById('previewVideo');
  const previewOverlay = document.getElementById('previewOverlay');
  const previewStatus = document.getElementById('previewStatus');

  let previewPort = null;
  try {
    previewPort = chrome.runtime.connect({ name: 'window-preview' });
  } catch { }

  let hlsInstance = null;
  let currentData = null;
  let retriedWithoutCors = false;

  const formatTime = (totalSeconds) => {
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
    const sec = Math.round(totalSeconds);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  };

  const formatTimestampFilename = (totalSeconds) => {
    const sec = Math.max(0, Math.floor(totalSeconds || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h > 0
      ? `${h}-${String(m).padStart(2, '0')}-${String(s).padStart(2, '0')}`
      : `${m}-${String(s).padStart(2, '0')}`;
  };

  const setStatus = (text, colorVar = 'var(--text-secondary)') => {
    previewStatus.textContent = text;
    previewStatus.style.color = colorVar;
  };

  const showOverlay = (text) => {
    previewOverlay.textContent = text;
    previewOverlay.classList.remove('hidden');
  };

  const hideOverlay = () => {
    previewOverlay.classList.add('hidden');
  };

  const destroyPlayer = () => {
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch { }
      hlsInstance = null;
    }
    previewVideo.pause();
    previewVideo.removeAttribute('src');
    previewVideo.load();
  };

  const updateLiveMetadata = () => {
    const stream = currentData?.stream;
    if (!stream) return;

    const parts = [];
    if (previewVideo.videoWidth > 0 && previewVideo.videoHeight > 0) {
      parts.push(`${previewVideo.videoWidth}x${previewVideo.videoHeight}`);
    } else if (stream.meta?.maxResolution) {
      parts.push(stream.meta.maxResolution);
    }

    const durText = formatTime(previewVideo.duration) || stream.meta?.durationText;
    if (durText) parts.push(durText);

    const isAudio = stream.kind === 'audio' || stream.meta?.role === 'audio';
    parts.push(isAudio ? 'Saves as MP3' : 'Saves as MP4');
    if (stream.sourceName) parts.push(stream.sourceName);

    previewMeta.textContent = parts.join(' • ');
  };

  const loadPreviewData = (data) => {
    destroyPlayer();
    currentData = data || null;
    retriedWithoutCors = false;
    previewVideo.setAttribute('crossorigin', 'anonymous');

    const stream = data?.stream;
    if (!stream || !stream.url) {
      previewTitle.textContent = 'No stream selected';
      previewMeta.textContent = '';
      showOverlay('Select a detected stream in WEBDWNLDR and click Pop Out to preview.');
      previewDownloadBtn.disabled = true;
      return;
    }

    const isAudio = stream.kind === 'audio' || stream.meta?.role === 'audio';
    previewBadge.textContent = stream.badgeText || (stream.kind || 'VIDEO').toUpperCase();
    previewBadge.className = `stream-badge ${stream.badgeClass || 'badge-video'}`;
    previewTitle.textContent = data.pageTitle || stream.displayTitle || 'Stream Preview';
    previewDownloadBtn.textContent = isAudio ? 'Download MP3' : 'Download MP4';
    previewDownloadBtn.disabled = false;
    previewCopyFrameBtn.classList.toggle('hidden', isAudio);
    previewSaveFrameBtn.classList.toggle('hidden', isAudio);

    updateLiveMetadata();
    showOverlay('Loading stream preview...');
    setStatus('Buffering preview...');

    if (stream.kind === 'dash') {
      showOverlay('DASH (.mpd) streams cannot be previewed directly here, but Download MP4 works cleanly via yt-dlp.');
      setStatus('Ready to download');
      return;
    }

    const attachPlayback = () => {
      if (stream.kind === 'hls') {
        if (typeof Hls !== 'undefined' && Hls.isSupported()) {
          hlsInstance = new Hls({ maxBufferLength: 20, maxMaxBufferLength: 40, enableWorker: true });
          hlsInstance.loadSource(stream.url);
          hlsInstance.attachMedia(previewVideo);
          hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
            hideOverlay();
            setStatus('Playing preview');
            previewVideo.play().catch(() => { });
          });
          hlsInstance.on(Hls.Events.ERROR, (_event, errData) => {
            if (!errData?.fatal) return;
            if (errData.type === Hls.ErrorTypes.MEDIA_ERROR) {
              hlsInstance.recoverMediaError();
              return;
            }
            if (errData.type === Hls.ErrorTypes.NETWORK_ERROR) {
              showOverlay('Stream blocked browser preview (CORS or expired token) — Download via yt-dlp still passes full browser headers & cookies.');
            } else {
              showOverlay('Preview playback error — Download via yt-dlp still works.');
            }
            setStatus('Preview unavailable (download still works)', 'var(--error)');
          });
        } else if (previewVideo.canPlayType('application/vnd.apple.mpegurl')) {
          previewVideo.src = stream.url;
        } else {
          showOverlay('HLS playback library unavailable.');
        }
      } else {
        previewVideo.src = stream.url;
      }
    };

    chrome.runtime.sendMessage(
      { action: 'prepare_stream_preview', tabId: data.tabId, url: stream.url, slot: 'window' },
      () => attachPlayback()
    );
  };

  previewVideo.addEventListener('loadedmetadata', () => {
    hideOverlay();
    updateLiveMetadata();
    setStatus('Playing preview');
  });

  previewVideo.addEventListener('error', () => {
    if (currentData?.stream && currentData.stream.kind !== 'hls') {
      if (!retriedWithoutCors && previewVideo.hasAttribute('crossorigin')) {
        retriedWithoutCors = true;
        previewVideo.removeAttribute('crossorigin');
        previewVideo.src = currentData.stream.url;
        previewVideo.load();
        return;
      }
      showOverlay('Stream blocked browser preview — Download via yt-dlp still passes full browser headers & cookies.');
      setStatus('Preview blocked by CDN', 'var(--error)');
    }
  });

  const captureFrameCanvas = (mimeType = 'image/png') => {
    if (!previewVideo.videoWidth || !previewVideo.videoHeight || previewVideo.readyState < 2) {
      return { error: 'Wait for a video frame to load first.' };
    }
    const canvas = document.createElement('canvas');
    canvas.width = previewVideo.videoWidth;
    canvas.height = previewVideo.videoHeight;
    const ctx = canvas.getContext('2d');
    try {
      ctx.drawImage(previewVideo, 0, 0, canvas.width, canvas.height);
      const imageData = mimeType === 'image/png'
        ? canvas.toDataURL('image/png')
        : canvas.toDataURL('image/jpeg', 0.95);
      return { imageData, timestamp: formatTimestampFilename(previewVideo.currentTime) };
    } catch {
      return { error: 'Cannot capture frame (stream CDN lacks CORS permission).' };
    }
  };

  previewCopyFrameBtn.addEventListener('click', async () => {
    const cap = captureFrameCanvas('image/png');
    if (cap.error) {
      setStatus(cap.error, 'var(--error)');
      return;
    }
    try {
      const resp = await fetch(cap.imageData);
      const blob = await resp.blob();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      setStatus('Frame copied to clipboard!', 'var(--success)');
    } catch (err) {
      setStatus(`Clipboard error: ${err?.message || 'Failed'}`, 'var(--error)');
    }
  });

  previewSaveFrameBtn.addEventListener('click', () => {
    const cap = captureFrameCanvas('image/jpeg');
    if (cap.error) {
      setStatus(cap.error, 'var(--error)');
      return;
    }
    setStatus('Saving frame...');
    chrome.runtime.sendMessage(
      {
        action: 'save_preview_frame',
        imageData: cap.imageData,
        timestamp: cap.timestamp,
        title: currentData?.pageTitle || currentData?.stream?.displayTitle || 'Stream Preview'
      },
      (res) => {
        if (chrome.runtime.lastError || !res?.success) {
          setStatus(res?.error || 'Failed to save frame', 'var(--error)');
        } else {
          setStatus(`Saved: ${res.filename}`, 'var(--success)');
        }
      }
    );
  });

  previewDownloadBtn.addEventListener('click', () => {
    const stream = currentData?.stream;
    if (!stream) return;
    const isAudio = stream.kind === 'audio' || stream.meta?.role === 'audio';
    previewDownloadBtn.disabled = true;
    setStatus('Starting download via WEBDWNLDR...');
    chrome.runtime.sendMessage(
      {
        action: 'download',
        url: stream.url,
        format: isAudio ? 'mp3' : 'mp4',
        quality: isAudio ? '320kbps' : '4k',
        includeSubtitles: false,
        downloadPlaylist: false,
        skipSponsors: false,
        isSniffedStream: true,
        sniffedStreamUrl: stream.url,
        sniffedStreamKind: stream.kind,
        suggestedTitle: currentData?.pageTitle || '',
        sourceTabId: currentData?.tabId,
        fromQuickAction: true
      },
      (res) => {
        if (chrome.runtime.lastError || res?.success === false) {
          previewDownloadBtn.disabled = false;
          setStatus(res?.error || 'Download failed to start', 'var(--error)');
        } else if (res?.queued) {
          setStatus(`Added to queue (#${res.position})!`, 'var(--success)');
          setTimeout(() => { previewDownloadBtn.disabled = false; }, 800);
        } else {
          setStatus('Download started! Check WEBDWNLDR for progress.', 'var(--success)');
          setTimeout(() => { previewDownloadBtn.disabled = false; }, 1500);
        }
      }
    );
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === 'load_preview_stream' && message.data) {
      loadPreviewData(message.data);
    }
  });

  window.addEventListener('beforeunload', () => {
    destroyPlayer();
    if (previewPort) {
      try { previewPort.disconnect(); } catch { }
    }
  });

  chrome.runtime.sendMessage({ action: 'get_preview_window_data' }, (data) => {
    if (!chrome.runtime.lastError) {
      loadPreviewData(data);
    }
  });
});
