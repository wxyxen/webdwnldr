document.addEventListener('DOMContentLoaded', () => {
  const logOutput = document.getElementById('log-output');
  const logStatus = document.getElementById('logStatus');
  const logProgressBar = document.getElementById('logProgressBar');
  const logProgressText = document.getElementById('logProgressText');
  const autoScrollCheckbox = document.getElementById('autoScrollCheckbox');
  const copyLogsBtn = document.getElementById('copyLogsBtn');
  const clearLogsBtn = document.getElementById('clearLogsBtn');

  const MAX_DOM_LINES = 2000;
  let plainLines = [];

  const updateStatusBar = (state) => {
    if (!state) return;
    logStatus.textContent = state.status || 'Ready';
    const plProg = state.playlistProgress;
    if (plProg && plProg.total > 0) {
      const overallPct = typeof plProg.overallPercentage === 'number' ? plProg.overallPercentage : 0;
      logProgressBar.value = overallPct;
      logProgressText.textContent = `${plProg.index}/${plProg.total} • ${Math.round(overallPct)}%`;
    } else if (state.isLiveRecording && (state.percentage === null || state.percentage === undefined)) {
      logProgressBar.value = 100;
      logProgressText.textContent = state.liveElapsed ? `LIVE • ${state.liveElapsed}` : 'LIVE';
    } else {
      const pct = typeof state.percentage === 'number' ? state.percentage : 0;
      logProgressBar.value = pct;
      logProgressText.textContent = `${Math.round(pct)}%`;
    }

    if (state.isComplete) {
      logStatus.style.color = '#4ade80';
    } else if ((state.status || '').toLowerCase().includes('error') || (state.status || '').toLowerCase().includes('failed')) {
      logStatus.style.color = '#f87171';
    } else {
      logStatus.style.color = '#9a9a9a';
    }
  };

  const scrollToBottomIfEnabled = () => {
    if (autoScrollCheckbox.checked) {
      logOutput.scrollTop = logOutput.scrollHeight;
    }
  };

  const showEmptyPlaceholder = () => {
    logOutput.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = 'Waiting for download or update logs...';
    logOutput.appendChild(empty);
  };

  const buildEntryRow = (entry) => {
    const row = document.createElement('div');
    const level = entry.level || 'info';
    row.className = `log-line log-${level}`;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-time';
    timeSpan.textContent = `[${entry.time || '--:--:--'}]`;

    const textSpan = document.createElement('span');
    textSpan.textContent = entry.text;

    row.appendChild(timeSpan);
    row.appendChild(textSpan);
    return row;
  };

  const appendEntry = (entry) => {
    if (!entry || !entry.text) return;

    const placeholder = logOutput.querySelector('.log-empty');
    if (placeholder) {
      placeholder.remove();
    }

    logOutput.appendChild(buildEntryRow(entry));
    plainLines.push(`[${entry.time || '--:--:--'}] ${entry.text}`);

    while (logOutput.children.length > MAX_DOM_LINES) {
      logOutput.removeChild(logOutput.firstElementChild);
    }
    if (plainLines.length > MAX_DOM_LINES) {
      plainLines = plainLines.slice(-MAX_DOM_LINES);
    }

    scrollToBottomIfEnabled();
  };

  const renderAllLogs = (logs) => {
    plainLines = [];
    if (!Array.isArray(logs) || logs.length === 0) {
      showEmptyPlaceholder();
      return;
    }
    logOutput.textContent = '';
    const slice = logs.length > MAX_DOM_LINES ? logs.slice(-MAX_DOM_LINES) : logs;
    const frag = document.createDocumentFragment();
    for (const entry of slice) {
      if (!entry || !entry.text) continue;
      frag.appendChild(buildEntryRow(entry));
      plainLines.push(`[${entry.time || '--:--:--'}] ${entry.text}`);
    }
    if (plainLines.length === 0) {
      showEmptyPlaceholder();
      return;
    }
    logOutput.appendChild(frag);
    scrollToBottomIfEnabled();
  };

  chrome.runtime.sendMessage({ action: 'get_logs' }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    renderAllLogs(res.logs);
    updateStatusBar(res.state);
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === 'log_append') {
      appendEntry(message.entry);
    } else if (message.action === 'logs_cleared') {
      plainLines = [];
      showEmptyPlaceholder();
    } else if (message.action === 'status_update') {
      updateStatusBar(message.state);
    }
  });

  copyLogsBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(plainLines.join('\n'));
      copyLogsBtn.textContent = 'Copied!';
      setTimeout(() => {
        copyLogsBtn.textContent = 'Copy';
      }, 1500);
    } catch {
      copyLogsBtn.textContent = 'Failed';
      setTimeout(() => {
        copyLogsBtn.textContent = 'Copy';
      }, 1500);
    }
  });

  clearLogsBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'clear_logs' });
  });
});
