import { uiState } from './state.js';
import { formatVideoDuration } from './utils.js';

export const destroyInlineHls = (dom) => {
  if (uiState.inlineHlsInstance) {
    try {
      uiState.inlineHlsInstance.destroy();
    } catch {}
    uiState.inlineHlsInstance = null;
  }
  dom.inlinePreviewVideo.pause();
  dom.inlinePreviewVideo.removeAttribute('src');
  dom.inlinePreviewVideo.load();
};

export const showInlinePreviewMsg = (dom, text) => {
  dom.inlinePreviewMsg.textContent = text;
  dom.inlinePreviewMsg.classList.remove('hidden');
};

export const updatePreviewButtonsActiveState = (dom) => {
  const activeUrl = uiState.activePreviewStream?.url || '';
  dom.detectedStreamsSection.querySelectorAll('.stream-preview-btn').forEach((btn) => {
    btn.classList.toggle('active', Boolean(activeUrl && btn.dataset.url === activeUrl));
  });
};

export const closeInlinePreview = (dom) => {
  destroyInlineHls(dom);
  dom.inlinePreviewMsg.classList.add('hidden');
  dom.streamPreviewCard.classList.add('hidden');
  uiState.activePreviewStream = null;
  updatePreviewButtonsActiveState(dom);
  if (uiState.previewPort) {
    try {
      uiState.previewPort.disconnect();
    } catch {}
    uiState.previewPort = null;
  }
  chrome.runtime.sendMessage({ action: 'clear_stream_preview', slot: 'popup' }, () => {
    void chrome.runtime.lastError;
  });
};

export const updateInlinePreviewHeader = (dom, stream) => {
  if (!stream) return;
  const isAudio = stream.kind === 'audio' || stream.meta?.role === 'audio';
  const parts = [];
  if (dom.inlinePreviewVideo.videoWidth > 0 && dom.inlinePreviewVideo.videoHeight > 0) {
    parts.push(`${dom.inlinePreviewVideo.videoWidth}x${dom.inlinePreviewVideo.videoHeight}`);
  } else if (stream.meta?.maxQualityLabel) {
    parts.push(stream.meta.maxQualityLabel);
  }
  const dur = formatVideoDuration(dom.inlinePreviewVideo.duration) || stream.meta?.durationText;
  if (dur) parts.push(dur);
  parts.push(isAudio ? 'MP3' : 'MP4');
  if (stream.sourceName) parts.push(stream.sourceName);
  dom.inlinePreviewMeta.textContent = parts.join(' • ');
};

export const openInlinePreview = (dom, stream) => {
  if (!stream || !stream.url) return;
  destroyInlineHls(dom);
  uiState.activePreviewStream = stream;
  updatePreviewButtonsActiveState(dom);

  if (!uiState.previewPort) {
    try {
      uiState.previewPort = chrome.runtime.connect({ name: 'popup-preview' });
    } catch {}
  }

  dom.streamPreviewCard.classList.remove('hidden');
  updateInlinePreviewHeader(dom, stream);
  showInlinePreviewMsg(dom, 'Loading preview...');

  if (stream.kind === 'dash') {
    showInlinePreviewMsg(dom, 'DASH preview is not supported in popup, but Download MP4 works via yt-dlp.');
    return;
  }

  const startPlayback = () => {
    if (!uiState.activePreviewStream || uiState.activePreviewStream.url !== stream.url) return;
    if (stream.kind === 'hls') {
      if (typeof Hls !== 'undefined' && Hls.isSupported()) {
        uiState.inlineHlsInstance = new Hls({ maxBufferLength: 12, maxMaxBufferLength: 24, enableWorker: true });
        uiState.inlineHlsInstance.loadSource(stream.url);
        uiState.inlineHlsInstance.attachMedia(dom.inlinePreviewVideo);
        uiState.inlineHlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
          dom.inlinePreviewMsg.classList.add('hidden');
          dom.inlinePreviewVideo.play().catch(() => {});
        });
        uiState.inlineHlsInstance.on(Hls.Events.ERROR, (_ev, errData) => {
          if (!errData?.fatal) return;
          if (errData.type === Hls.ErrorTypes.MEDIA_ERROR) {
            uiState.inlineHlsInstance.recoverMediaError();
            return;
          }
          showInlinePreviewMsg(dom, 'Preview blocked by CDN (CORS/token) — Download MP4 via yt-dlp still works.');
        });
      } else if (dom.inlinePreviewVideo.canPlayType('application/vnd.apple.mpegurl')) {
        dom.inlinePreviewVideo.src = stream.url;
      } else {
        showInlinePreviewMsg(dom, 'HLS player unavailable.');
      }
    } else {
      dom.inlinePreviewVideo.src = stream.url;
    }
  };

  chrome.runtime.sendMessage(
    { action: 'prepare_stream_preview', tabId: uiState.activeTabId, url: stream.url, slot: 'popup' },
    () => startPlayback()
  );
};

export const bindPreviewEvents = (dom) => {
  dom.inlinePreviewVideo.addEventListener('loadedmetadata', () => {
    dom.inlinePreviewMsg.classList.add('hidden');
    if (uiState.activePreviewStream) {
      updateInlinePreviewHeader(dom, uiState.activePreviewStream);
    }
  });

  dom.inlinePreviewVideo.addEventListener('error', () => {
    if (uiState.activePreviewStream && uiState.activePreviewStream.kind !== 'hls') {
      showInlinePreviewMsg(dom, 'Preview blocked by CDN — Download via yt-dlp still passes full headers.');
    }
  });
};
