import { createSvgIcon } from './dom.js';
import { uiState } from './state.js';
import { formatBytesCompact, formatRelativeTime } from './utils.js';

export const updateHistoryHeader = (dom) => {
  dom.historyToggleLabel.textContent = `Recent Downloads (${uiState.historyItemsCount})`;
  dom.toggleHistoryBtn.classList.toggle('expanded', uiState.historyExpanded);
  dom.clearHistoryBtn.classList.toggle('hidden', uiState.historyItemsCount === 0);
};

export const renderHistory = (dom, items) => {
  const list = Array.isArray(items) ? items : [];
  uiState.historyItemsCount = list.length;
  updateHistoryHeader(dom);
  dom.historyList.textContent = '';

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'No recent downloads yet.';
    dom.historyList.appendChild(empty);
    return;
  }

  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'history-item';

    const info = document.createElement('div');
    info.className = 'history-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'history-title';
    titleEl.textContent = item.title || 'Downloaded file';
    titleEl.title = item.filepath || item.title || '';

    const metaEl = document.createElement('div');
    metaEl.className = 'history-meta';
    const isAudio = item.format === 'mp3';
    const audioFmt = item.audioFormat || 'mp3';
    const fmtLabel = isAudio ? audioFmt.toUpperCase() : (item.format || 'mp4').toUpperCase();
    const metaParts = [fmtLabel];
    if (item.quality && (!isAudio || audioFmt === 'mp3')) {
      metaParts.push(item.quality);
    }
    const sizeLabel = formatBytesCompact(item.filesize);
    if (sizeLabel) metaParts.push(sizeLabel);
    const ageLabel = formatRelativeTime(item.timestamp);
    if (ageLabel) metaParts.push(ageLabel);
    metaEl.textContent = metaParts.join(' • ');

    info.appendChild(titleEl);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'history-actions';

    const playItemBtn = document.createElement('button');
    playItemBtn.type = 'button';
    playItemBtn.className = 'history-btn';
    playItemBtn.title = 'Play File';
    playItemBtn.appendChild(createSvgIcon('play'));
    playItemBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'play_file', filepath: item.filepath });
    });

    const folderItemBtn = document.createElement('button');
    folderItemBtn.type = 'button';
    folderItemBtn.className = 'history-btn';
    folderItemBtn.title = 'Open Folder';
    folderItemBtn.appendChild(createSvgIcon('folder'));
    folderItemBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'open_folder', filepath: item.filepath });
    });

    const removeItemBtn = document.createElement('button');
    removeItemBtn.type = 'button';
    removeItemBtn.className = 'history-btn history-btn-remove';
    removeItemBtn.title = 'Remove from list';
    removeItemBtn.appendChild(createSvgIcon('remove'));
    removeItemBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage(
        { action: 'remove_history_item', filepath: item.filepath, timestamp: item.timestamp },
        (res) => {
          if (!chrome.runtime.lastError && res?.success && Array.isArray(res.items)) {
            renderHistory(dom, res.items);
          }
        }
      );
    });

    actions.appendChild(playItemBtn);
    actions.appendChild(folderItemBtn);
    actions.appendChild(removeItemBtn);

    row.appendChild(info);
    row.appendChild(actions);
    dom.historyList.appendChild(row);
  }
};

export const loadHistory = (dom) => {
  chrome.runtime.sendMessage({ action: 'get_history' }, (items) => {
    if (chrome.runtime.lastError) return;
    renderHistory(dom, items);
  });
};

export const renderQueue = (dom, queueItems, isDownloading) => {
  const items = Array.isArray(queueItems) ? queueItems : [];
  const signature = JSON.stringify({ items, isDownloading: Boolean(isDownloading) });
  if (signature === uiState.lastQueueJson) {
    return;
  }
  uiState.lastQueueJson = signature;

  if (items.length === 0) {
    dom.queueSection.classList.add('hidden');
    dom.queueList.textContent = '';
    return;
  }

  dom.queueSection.classList.remove('hidden');
  dom.queueTitle.textContent = `Up Next (${items.length})`;
  dom.startQueueBtn.classList.toggle('hidden', Boolean(isDownloading));
  dom.queueList.textContent = '';

  items.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'queue-item';

    const pos = document.createElement('span');
    pos.className = 'queue-pos';
    pos.textContent = `#${idx + 1}`;

    const info = document.createElement('div');
    info.className = 'queue-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'queue-title';
    titleEl.textContent = item.title || item.url || 'Queued download';
    titleEl.title = item.url || item.title || '';

    const isAudio = item.format === 'mp3';
    const audioFmt = item.audioFormat || 'mp3';
    const fmtLabel = isAudio ? audioFmt.toUpperCase() : (item.format || 'mp4').toUpperCase();
    const metaParts = [fmtLabel];
    if (item.quality && (!isAudio || audioFmt === 'mp3')) {
      metaParts.push(item.quality);
    }
    if (item.downloadPlaylist) metaParts.push('Playlist');
    if (item.enableCropping) metaParts.push('Trim');

    const metaEl = document.createElement('div');
    metaEl.className = 'queue-meta';
    metaEl.textContent = metaParts.join(' • ');

    info.appendChild(titleEl);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'queue-actions';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'queue-icon-btn';
    upBtn.textContent = '↑';
    upBtn.title = 'Move up';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'move_queue_item', id: item.id, direction: 'up' });
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'queue-icon-btn';
    removeBtn.textContent = '×';
    removeBtn.title = 'Remove from queue';
    removeBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'remove_queue_item', id: item.id });
    });

    actions.appendChild(upBtn);
    actions.appendChild(removeBtn);

    row.appendChild(pos);
    row.appendChild(info);
    row.appendChild(actions);
    dom.queueList.appendChild(row);
  });
};

export const renderPausedJobs = (dom, pausedItems) => {
  if (!dom.pausedSection || !dom.pausedList) return;
  const items = Array.isArray(pausedItems) ? pausedItems : [];
  const signature = JSON.stringify(items);
  if (signature === uiState.lastPausedJson) {
    return;
  }
  uiState.lastPausedJson = signature;

  if (items.length === 0) {
    dom.pausedSection.classList.add('hidden');
    dom.pausedList.textContent = '';
    return;
  }

  dom.pausedSection.classList.remove('hidden');
  dom.pausedTitle.textContent = `Paused (${items.length})`;
  dom.pausedList.textContent = '';

  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'queue-item';

    const pctBadge = document.createElement('span');
    pctBadge.className = 'queue-pos';
    pctBadge.textContent = `${Math.round(item.percentage || 0)}%`;

    const info = document.createElement('div');
    info.className = 'queue-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'queue-title';
    titleEl.textContent = item.title || item.url || 'Paused download';
    titleEl.title = item.url || item.title || '';

    const isAudio = item.format === 'mp3';
    const audioFmt = item.audioFormat || 'mp3';
    const fmtLabel = isAudio ? audioFmt.toUpperCase() : (item.format || 'mp4').toUpperCase();
    const metaParts = [fmtLabel];
    if (item.quality && (!isAudio || audioFmt === 'mp3')) {
      metaParts.push(item.quality);
    }
    metaParts.push('Paused');

    const metaEl = document.createElement('div');
    metaEl.className = 'queue-meta';
    metaEl.textContent = metaParts.join(' • ');

    info.appendChild(titleEl);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'queue-actions';

    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'queue-icon-btn queue-resume-btn';
    resumeBtn.textContent = 'Resume';
    resumeBtn.title = 'Resume download';
    resumeBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'resume_paused_job', id: item.id });
    });

    const discardBtn = document.createElement('button');
    discardBtn.type = 'button';
    discardBtn.className = 'queue-icon-btn';
    discardBtn.textContent = '×';
    discardBtn.title = 'Discard partial files';
    discardBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'discard_paused_job', id: item.id });
    });

    actions.appendChild(resumeBtn);
    actions.appendChild(discardBtn);

    row.appendChild(pctBadge);
    row.appendChild(info);
    row.appendChild(actions);
    dom.pausedList.appendChild(row);
  }
};
