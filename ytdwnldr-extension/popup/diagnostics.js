import { uiState } from './state.js';

const setDiagCell = (el, text, levelClass = '') => {
  if (!el) return;
  el.textContent = text;
  el.className = levelClass ? `diag-val ${levelClass}` : 'diag-val';
};

const setToolRow = (metaEl, btnEl, { found, metaText, metaClass = '' }) => {
  if (metaEl) {
    metaEl.textContent = metaText;
    metaEl.className = metaClass ? `tool-meta ${metaClass}` : 'tool-meta';
  }
  if (btnEl) {
    btnEl.textContent = found ? 'Update' : 'Download';
    btnEl.classList.toggle('download-style', !found);
  }
};

export const runDiagnostics = (dom) => {
  uiState.diagnosticsLoaded = true;
  setDiagCell(dom.diagHostStatus, 'Checking...');
  setDiagCell(dom.diagGpuStatus, '-');
  setDiagCell(dom.diagJsStatus, '-');

  chrome.runtime.sendMessage({ action: 'health_check' }, (res) => {
    if (chrome.runtime.lastError || !res?.success || !res.diagnostics) {
      setDiagCell(dom.diagHostStatus, 'Disconnected', 'err');
      setToolRow(dom.toolYtdlpMeta, dom.toolYtdlpBtn, { found: false, metaText: 'Host offline', metaClass: 'err' });
      setToolRow(dom.toolFfmpegMeta, dom.toolFfmpegBtn, { found: false, metaText: 'Host offline', metaClass: 'err' });
      setToolRow(dom.toolAria2cMeta, dom.toolAria2cBtn, { found: false, metaText: 'Host offline', metaClass: 'err' });
      return;
    }

    const d = res.diagnostics;
    setDiagCell(dom.diagHostStatus, `Connected (Py ${d.pythonVersion || '?'})`, 'ok');
    setDiagCell(dom.diagGpuStatus, d.gpuEncoder || 'CPU (Software)', d.gpuEncoder ? 'ok' : 'warn');
    setDiagCell(dom.diagJsStatus, d.jsRuntime || 'Not found', d.jsRuntime ? 'ok' : 'warn');

    setToolRow(dom.toolYtdlpMeta, dom.toolYtdlpBtn, {
      found: Boolean(d.ytDlpFound),
      metaText: d.ytDlpFound ? (d.ytDlpVersion ? `Installed • v${d.ytDlpVersion}` : 'Installed') : 'Missing (Required)',
      metaClass: d.ytDlpFound ? 'ok' : 'err'
    });

    setToolRow(dom.toolFfmpegMeta, dom.toolFfmpegBtn, {
      found: Boolean(d.ffmpegFound),
      metaText: d.ffmpegFound ? (d.ffmpegVersion ? `Installed • v${d.ffmpegVersion}` : 'Installed') : 'Missing (Required)',
      metaClass: d.ffmpegFound ? 'ok' : 'err'
    });

    const ariaLocal = Boolean(d.aria2cLocal);
    const ariaFound = Boolean(d.aria2cFound);
    let ariaMeta = 'Optional • Faster direct HTTP';
    if (ariaFound) {
      const verStr = d.aria2cVersion ? `v${d.aria2cVersion}` : 'Installed';
      ariaMeta = ariaLocal ? `Installed • ${verStr}` : `On PATH • ${verStr}`;
    }
    setToolRow(dom.toolAria2cMeta, dom.toolAria2cBtn, {
      found: ariaLocal,
      metaText: ariaMeta,
      metaClass: ariaFound ? 'ok' : ''
    });
  });
};
