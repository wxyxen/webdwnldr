import { getPopupElements } from './popup/dom.js';
import { bindPopupEvents, resetDownloadForm } from './popup/events.js';
import { bindPreviewEvents, updateInlinePreviewHeader } from './popup/preview.js';
import { loadHistory } from './popup/queueHistory.js';
import { updateUI } from './popup/render.js';
import { uiState } from './popup/state.js';
import { loadDetectedStreams, renderDetectedStreams } from './popup/streams.js';
import { dismissAppUpdate, getAvailableAppUpdate, RELEASES_URL } from './shared/appUpdate.js';

const showAppUpdate = async (dom) => {
  const version = await getAvailableAppUpdate();
  if (!version) return;
  dom.appUpdateText.textContent = `New version ${version} is available`;
  dom.appUpdateBox.classList.remove('hidden');
  dom.appUpdateGetBtn.addEventListener('click', () => chrome.tabs.create({ url: RELEASES_URL }));
  dom.appUpdateDismissBtn.addEventListener('click', () => {
    dom.appUpdateBox.classList.add('hidden');
    dismissAppUpdate(version);
  });
};

document.addEventListener('DOMContentLoaded', () => {
  const dom = getPopupElements();

  bindPreviewEvents(dom);
  bindPopupEvents(dom);
  showAppUpdate(dom).catch(() => {});

  chrome.runtime.sendMessage({ action: 'get_status' }, (response) => {
    if (chrome.runtime.lastError || !response) {
      dom.statusDiv.textContent = 'Error connecting to service.';
      dom.statusDiv.style.color = 'var(--error)';
      return;
    }
    updateUI(dom, response);
    loadHistory(dom);
    loadDetectedStreams(dom);
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === 'status_update') {
      const wasComplete = uiState.lastWasComplete;
      updateUI(dom, message.state);
      const { isComplete, isDownloading, canRetry } = message.state || {};
      if (wasComplete && !isComplete && !isDownloading && !canRetry) {
        resetDownloadForm(dom);
      }
    } else if (message.action === 'screenshot_feedback') {
      dom.statusDiv.textContent = message.message;
      dom.statusDiv.style.color = message.isError ? 'var(--error)' : 'var(--success)';
    } else if (message.action === 'tab_streams_updated' && message.tabId === uiState.activeTabId) {
      const updatedList = Array.isArray(message.streams) ? message.streams : [];
      if (uiState.selectedSniffedStream) {
        const refreshed = updatedList.find((s) => s.url === uiState.selectedSniffedStream.url);
        if (refreshed) {
          uiState.selectedSniffedStream = refreshed;
        }
      }
      if (uiState.activePreviewStream) {
        const refreshedPrev = updatedList.find((s) => s.url === uiState.activePreviewStream.url);
        if (refreshedPrev) {
          uiState.activePreviewStream = refreshedPrev;
          updateInlinePreviewHeader(dom, refreshedPrev);
        }
      }
      renderDetectedStreams(dom, updatedList);
      if (
        !uiState.activeTabIsYouTube &&
        uiState.selectedSniffedStream &&
        dom.statusDiv.textContent.startsWith('Detected:')
      ) {
        dom.statusDiv.textContent = `Detected: ${uiState.selectedSniffedStream.displayTitle || uiState.selectedSniffedStream.sourceName}`;
      }
    }
  });
});
