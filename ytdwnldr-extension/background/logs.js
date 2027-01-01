import { MAX_LOG_ENTRIES, PERSISTED_LOG_ENTRIES } from './constants.js';
import { store } from './store.js';

export const formatLogTime = () => {
  const now = new Date();
  return now.toTimeString().slice(0, 8);
};

export const classifyLogLevel = (text, fallback = 'info') => {
  const str = String(text || '');
  const lower = str.toLowerCase();
  if (str.includes('ERROR:') || lower.startsWith('error:') || lower.includes('failed')) {
    return 'error';
  }
  if (str.includes('WARNING:')) {
    return 'warn';
  }
  if (str.includes('✓') || lower.startsWith('download complete') || lower.startsWith('downloaded ')) {
    return 'success';
  }
  if ((str.includes('[download]') && str.includes('%')) || str.includes('frame=') || str.includes('time=')) {
    return 'progress';
  }
  return fallback;
};

export const persistLogBufferNow = () => {
  if (store.logSaveTimer) {
    clearTimeout(store.logSaveTimer);
    store.logSaveTimer = null;
  }
  if (chrome.storage?.session) {
    chrome.storage.session.set({ logBuffer: store.logBuffer.slice(-PERSISTED_LOG_ENTRIES) }).catch(() => {});
  }
};

export const schedulePersistLogBuffer = () => {
  if (store.logSaveTimer) return;
  store.logSaveTimer = setTimeout(() => {
    store.logSaveTimer = null;
    if (chrome.storage?.session) {
      chrome.storage.session.set({ logBuffer: store.logBuffer.slice(-PERSISTED_LOG_ENTRIES) }).catch(() => {});
    }
  }, 400);
};

export const appendLog = (text, level = null, flushImmediately = false) => {
  if (!text) return;
  const entry = {
    time: formatLogTime(),
    text: String(text),
    level: level || classifyLogLevel(text)
  };
  store.logBuffer.push(entry);
  if (store.logBuffer.length > MAX_LOG_ENTRIES) {
    store.logBuffer = store.logBuffer.slice(-MAX_LOG_ENTRIES);
  }
  if (flushImmediately) {
    persistLogBufferNow();
  } else {
    schedulePersistLogBuffer();
  }
  chrome.runtime.sendMessage({ action: 'log_append', entry }).catch(() => {});
};

export const startNewLogSession = (headerText) => {
  store.logBuffer = [];
  persistLogBufferNow();
  chrome.runtime.sendMessage({ action: 'logs_cleared' }).catch(() => {});
  appendLog(headerText, 'header', true);
};
