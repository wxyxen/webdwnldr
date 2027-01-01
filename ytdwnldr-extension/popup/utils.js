import {
  detectNativeSiteLabel,
  isSupportedYouTubeUrl,
  isYouTubePageUrl as isAnyYouTubeUrl
} from '../shared/sitesMeta.js';

export { detectNativeSiteLabel, isAnyYouTubeUrl, isSupportedYouTubeUrl };

export const formatVideoDuration = (totalSeconds) => {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
  const sec = Math.round(totalSeconds);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
};

export const formatTrimTimestamp = (totalSeconds) => {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00';
  const sec = Math.round(totalSeconds);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
};

export const clampTrimRange = (startSec, endSec, totalDuration, changedThumb = 'start') => {
  const max = Math.max(1, Math.floor(Number(totalDuration) || 0));
  let start = Number.isFinite(Number(startSec)) ? Math.round(Number(startSec)) : 0;
  let end = Number.isFinite(Number(endSec)) ? Math.round(Number(endSec)) : max;

  start = Math.max(0, Math.min(max - 1, start));
  end = Math.max(1, Math.min(max, end));

  if (end <= start) {
    if (changedThumb === 'start') {
      end = Math.min(max, start + 1);
      start = Math.max(0, end - 1);
    } else {
      start = Math.max(0, end - 1);
      end = Math.min(max, start + 1);
    }
  }

  return { start, end };
};

export const formatBytesCompact = (bytes) => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

export const estimateDownloadTimeLabel = (bytes, bytesPerSec = 500 * 1024) => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (typeof bytesPerSec !== 'number' || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  const totalSec = Math.max(1, Math.round(bytes / bytesPerSec));
  if (totalSec < 60) return `~${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return `~${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `~${hrs}h ${remMins}m` : `~${hrs}h`;
};

export const formatRelativeTime = (timestamp) => {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
};

export const validateTimeFormat = (timeStr) => {
  const trimmed = timeStr.trim();
  if (!trimmed) return true;
  return (
    /^\d+$/.test(trimmed) ||
    /^\d{1,3}:[0-5]?\d$/.test(trimmed) ||
    /^\d{1,2}:[0-5]?\d:[0-5]?\d$/.test(trimmed)
  );
};

export const timeToSeconds = (timeStr) => {
  const trimmed = timeStr.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
};

export const isFetchableUrl = (url) => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

export const parseBatchUrls = (rawText) => {
  const lines = String(rawText || '').split(/\r?\n/);
  const urls = [];
  const seen = new Set();
  let invalidCount = 0;
  let duplicateCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const tokens = line.split(/\s+/);
    for (const tok of tokens) {
      const cleaned = tok.replace(/^[\s"'`<\[\(]+/, '').replace(/[\s"'`>\].,;)]+$/, '');
      if (!cleaned) continue;
      if (isFetchableUrl(cleaned)) {
        if (seen.has(cleaned)) {
          duplicateCount += 1;
        } else {
          seen.add(cleaned);
          urls.push(cleaned);
        }
      } else {
        invalidCount += 1;
      }
    }
  }

  return { urls, invalidCount, duplicateCount };
};

export const toggleSubtitleLangToken = (currentValue, clickedLang, availableLangs = []) => {
  const lang = String(clickedLang || '').trim();
  const rawTokens = String(currentValue || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set();
  const tokens = [];
  for (const tok of rawTokens) {
    if (!seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }

  if (!lang) {
    return { value: tokens.join(', ') || 'en', added: false };
  }

  if (seen.has(lang)) {
    const nextTokens = tokens.filter((t) => t !== lang);
    return { value: nextTokens.join(', ') || 'en', added: false };
  }

  const availableSet = new Set((Array.isArray(availableLangs) ? availableLangs : []).filter(Boolean));
  const base = availableSet.size > 0
    ? tokens.filter((t) => availableSet.has(t))
    : tokens;
  const nextTokens = [...base, lang];
  return { value: nextTokens.join(', '), added: true };
};

export const formatSubtitleChipLabel = (rawLang) => {
  const cleaned = String(rawLang || '').trim();
  if (!cleaned) return '';
  const parts = cleaned.split('-');
  const seg0 = parts[0] || '';
  if (!/^[a-z]{2,3}$/i.test(seg0)) return cleaned;
  const base = seg0.toLowerCase();
  if (parts.length === 1) return base;
  const seg1 = parts[1] || '';
  if (seg1.toLowerCase() === 'orig') return `${base}-orig`;
  if (/^[A-Z][a-z]{3}$/.test(seg1)) return `${base}-${seg1}`;
  if (/^([A-Z]{2}|\d{3})$/.test(seg1)) {
    if (seg1.toLowerCase() === base) return base;
    return `${base}-${seg1}`;
  }
  return base;
};

export const buildSubtitleChipDisplayMap = (subtitleLangs, subtitleNames = {}) => {
  const list = Array.isArray(subtitleLangs) ? subtitleLangs : [];
  const rawItems = list.map((lang) => ({
    lang,
    baseLabel: formatSubtitleChipLabel(lang) || String(lang || '')
  }));
  const counts = new Map();
  for (const item of rawItems) {
    counts.set(item.baseLabel, (counts.get(item.baseLabel) || 0) + 1);
  }
  const seenPerLabel = new Map();
  return rawItems.map(({ lang, baseLabel }) => {
    const total = counts.get(baseLabel) || 0;
    let label = baseLabel;
    if (total > 1) {
      const idx = (seenPerLabel.get(baseLabel) || 0) + 1;
      seenPerLabel.set(baseLabel, idx);
      label = `${baseLabel} #${idx}`;
    }
    const cleanName = subtitleNames && typeof subtitleNames === 'object' ? subtitleNames[lang] : '';
    const tooltip = cleanName ? `${cleanName} (${lang})` : lang;
    return { lang, label, tooltip };
  });
};

export const updateStatusColor = (statusDiv, statusText, isComplete) => {
  const lower = statusText.toLowerCase();
  if (lower.includes('error') || lower.includes('failed')) {
    statusDiv.style.color = 'var(--error)';
  } else if (
    isComplete ||
    statusText.startsWith('Screenshot saved:') ||
    statusText.includes('✓') ||
    statusText.includes('copied to clipboard')
  ) {
    statusDiv.style.color = 'var(--success)';
  } else {
    statusDiv.style.color = 'var(--text-secondary)';
  }
};
