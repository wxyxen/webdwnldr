import { TRANSIENT_URL_PARAMS } from './constants.js';
import {
  getNativeYtDlpSiteInfo,
  isYouTubeDomain,
  matchesDomainSuffix
} from '../shared/sitesMeta.js';

export { getNativeYtDlpSiteInfo, isYouTubeDomain, matchesDomainSuffix };

export const deriveTitleFromPath = (filepath) => {
  if (!filepath) return 'Downloaded file';
  const baseName = String(filepath).split(/[\\/]/).pop() || '';
  const withoutExt = baseName.replace(/\.[^.]+$/, '');
  const withoutId = withoutExt.replace(/\s*\[[A-Za-z0-9_-]{6,}\]\s*$/, '').trim();
  return withoutId || withoutExt || baseName || 'Downloaded file';
};

export const parseTotalSize = (contentRange, contentLength) => {
  if (contentRange) {
    const m = String(contentRange).match(/\/(\d+)\s*$/i);
    if (m) {
      const total = Number(m[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  if (contentLength !== undefined && contentLength !== null) {
    const trimmed = String(contentLength).trim();
    if (/^\d+$/.test(trimmed)) {
      const len = Number(trimmed);
      if (Number.isFinite(len) && len > 0) return len;
    }
  }
  return null;
};

export const classifyMediaCandidate = (url, contentType = '', totalSize = null) => {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (isYouTubeDomain(url)) {
    return null;
  }

  const lowerPath = parsed.pathname.toLowerCase();
  const lowerFull = (parsed.pathname + parsed.search).toLowerCase();
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();

  // Reject segments and subtitle files up front
  if (mime === 'video/mp2t' || /\.(ts|m4s|vtt|srt|ass)$/i.test(lowerPath)) {
    return null;
  }

  // Check HLS & DASH manifests before MIME/extension rejections (CDNs may serve manifests as text/html or .txt)
  if (mime.includes('mpegurl') || lowerPath.endsWith('.m3u8') || /\.m3u8(\b|[?#&/])/i.test(lowerFull)) {
    const isMaster = /(master|playlist|index)/i.test(lowerFull);
    return { kind: 'hls', priority: isMaster ? 0 : 1 };
  }

  if (mime.includes('dash+xml') || lowerPath.endsWith('.mpd') || /\.mpd(\b|[?#&/])/i.test(lowerFull)) {
    return { kind: 'dash', priority: 2 };
  }

  // Check explicit video/audio MIME types before extension rejections (handles disguised .png/.jpg/.txt URLs)
  if (mime.startsWith('video/')) {
    if (totalSize !== null && totalSize < 150 * 1024) {
      return null;
    }
    return { kind: 'video', priority: 3 };
  }

  if (mime.startsWith('audio/')) {
    if (totalSize !== null && totalSize < 100 * 1024) {
      return null;
    }
    return { kind: 'audio', priority: 4 };
  }

  // Reject images, scripts, stylesheets, fonts, and web pages
  if (/\.(jpg|jpeg|png|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|map)$/i.test(lowerPath)) {
    return null;
  }
  if (
    mime.startsWith('image/') ||
    mime.startsWith('font/') ||
    mime === 'text/html' ||
    mime === 'text/plain' ||
    mime === 'text/css' ||
    mime === 'application/javascript' ||
    mime === 'text/javascript' ||
    mime === 'application/json'
  ) {
    return null;
  }

  // Fallback to direct media extensions for octet-stream or missing MIME
  if (/\.(mp4|webm|mkv|mov|m4v)$/i.test(lowerPath)) {
    if (totalSize !== null && totalSize < 150 * 1024) {
      return null;
    }
    return { kind: 'video', priority: 3 };
  }

  if (/\.(mp3|m4a|aac|ogg|flac|wav|opus)$/i.test(lowerPath)) {
    if (totalSize !== null && totalSize < 100 * 1024) {
      return null;
    }
    return { kind: 'audio', priority: 4 };
  }

  return null;
};

export const buildStreamLabel = (url, kind, totalSize = null) => {
  let filename = 'stream';
  let extTag = '';
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    filename = parts.length > 0 ? decodeURIComponent(parts[parts.length - 1]) : parsed.hostname;
    const extMatch = filename.match(/\.([a-z0-9]{2,5})$/i);
    if (extMatch) {
      extTag = extMatch[1].toUpperCase();
    }
  } catch {}

  if (filename.length > 42) {
    filename = filename.slice(0, 39) + '...';
  }

  let tag = 'VIDEO';
  if (kind === 'hls') tag = 'HLS';
  else if (kind === 'dash') tag = 'DASH';
  else if (kind === 'audio') tag = extTag || 'AUDIO';
  else if (extTag && ['MP4', 'WEBM', 'MKV', 'MOV', 'M4V'].includes(extTag)) tag = extTag;

  let sizeText = '';
  if (typeof totalSize === 'number' && totalSize > 0) {
    if (totalSize >= 1024 * 1024 * 1024) {
      sizeText = ` (${(totalSize / (1024 * 1024 * 1024)).toFixed(2)} GB)`;
    } else if (totalSize >= 1024 * 1024) {
      sizeText = ` (${(totalSize / (1024 * 1024)).toFixed(1)} MB)`;
    } else {
      sizeText = ` (${Math.round(totalSize / 1024)} KB)`;
    }
  }

  return `${tag} • ${filename}${sizeText}`;
};

export const formatDurationHms = (totalSeconds) => {
  if (typeof totalSeconds !== 'number' || !Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return '';
  }
  const total = Math.round(totalSeconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
};

export const heightToQualityLabel = (height) => {
  const h = Number(height);
  if (!Number.isFinite(h) || h <= 0) return '';
  if (h >= 2160) return '4K';
  if (h >= 1440) return '1440p';
  if (h >= 1080) return '1080p';
  if (h >= 720) return '720p';
  if (h >= 480) return '480p';
  if (h >= 360) return '360p';
  return `${h}p`;
};

export const looksLikeAudioFilename = (url) => {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const name = parts[parts.length - 1] || '';
    return /(^|[_\-.])(aud|audio|sound|voice)\d*(\.|[_\-]|$)/i.test(name);
  } catch {
    return false;
  }
};

export const extractSourceFilename = (url) => {
  let name = 'stream';
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    name = parts.length > 0 ? decodeURIComponent(parts[parts.length - 1]) : parsed.hostname;
  } catch {}
  return name.length > 36 ? name.slice(0, 33) + '...' : name;
};

export const normalizeUrlPathKey = (url) => {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.toLowerCase();
  } catch {
    return String(url || '').toLowerCase();
  }
};

export const formatSizeCompact = (totalSize) => {
  if (typeof totalSize !== 'number' || totalSize <= 0) return '';
  if (totalSize >= 1024 * 1024 * 1024) return `${(totalSize / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (totalSize >= 1024 * 1024) return `${(totalSize / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(totalSize / 1024)} KB`;
};

export const parseHlsManifest = (text, baseUrl) => {
  if (!text || typeof text !== 'string' || !text.includes('#EXTM3U')) {
    return null;
  }

  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const hasStreamInf = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'));

  if (hasStreamInf) {
    const childUrls = [];
    const childVariantUrls = [];
    const childAudioUrls = [];
    const childSubtitleUrls = [];
    const variantResolutions = {};
    const heightList = [];
    let bestDim = null;
    let firstVariantUrl = null;
    let hasAudioGroup = false;
    let hasSubtitles = false;

    const pushUnique = (arr, val) => {
      if (val && !arr.includes(val)) arr.push(val);
    };

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;

      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        let variantInfo = null;
        if (resMatch) {
          const w = Number(resMatch[1]);
          const h = Number(resMatch[2]);
          if (Number.isFinite(h) && h > 0) {
            heightList.push(h);
            if (!bestDim || h > bestDim.h) {
              bestDim = { w, h };
            }
            variantInfo = { resolution: `${w}x${h}`, label: heightToQualityLabel(h) };
          }
        }

        for (let j = i + 1; j < lines.length; j += 1) {
          const nextLine = lines[j];
          if (!nextLine || nextLine.startsWith('#')) continue;
          try {
            const absUrl = new URL(nextLine, baseUrl).href;
            pushUnique(childVariantUrls, absUrl);
            pushUnique(childUrls, absUrl);
            if (!firstVariantUrl) firstVariantUrl = absUrl;
            if (variantInfo) {
              variantResolutions[normalizeUrlPathKey(absUrl)] = variantInfo;
            }
          } catch {}
          break;
        }
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const typeMatch = line.match(/TYPE=([A-Z-]+)/i);
        const mediaType = typeMatch ? typeMatch[1].toUpperCase() : '';
        const uriMatch = line.match(/URI="([^"]+)"/i);

        if (mediaType === 'AUDIO') hasAudioGroup = true;
        if (mediaType === 'SUBTITLES' || mediaType === 'CLOSED-CAPTIONS') hasSubtitles = true;

        if (uriMatch && uriMatch[1]) {
          try {
            const absUrl = new URL(uriMatch[1], baseUrl).href;
            pushUnique(childUrls, absUrl);
            if (mediaType === 'AUDIO') {
              pushUnique(childAudioUrls, absUrl);
            } else if (mediaType === 'SUBTITLES' || mediaType === 'CLOSED-CAPTIONS') {
              pushUnique(childSubtitleUrls, absUrl);
            }
          } catch {}
        }
      }
    }

    const uniqueHeightsDesc = Array.from(new Set(heightList)).sort((a, b) => b - a);
    const resolutions = Array.from(new Set(uniqueHeightsDesc.map(heightToQualityLabel).filter(Boolean)));
    const maxResolution = bestDim ? `${bestDim.w}x${bestDim.h}` : '';
    const maxQualityLabel = resolutions[0] || '';

    return {
      isMaster: true,
      role: 'master',
      resolutions,
      maxResolution,
      maxQualityLabel,
      hasAudioGroup,
      hasSubtitles,
      childUrls,
      childVariantUrls,
      childAudioUrls,
      childSubtitleUrls,
      variantResolutions,
      firstVariantUrl,
      durationSec: null,
      durationText: '',
      isLive: false
    };
  }

  if (text.includes('#EXTINF:')) {
    let totalDuration = 0;
    const regex = /#EXTINF:([\d.]+)/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const segDur = Number(match[1]);
      if (Number.isFinite(segDur) && segDur > 0) {
        totalDuration += segDur;
      }
    }

    const durationSec = totalDuration > 0 ? Math.round(totalDuration) : null;
    const durationText = durationSec ? formatDurationHms(durationSec) : '';
    const isLive = Boolean(!text.includes('#EXT-X-ENDLIST') && !/#EXT-X-PLAYLIST-TYPE\s*:\s*VOD/i.test(text));
    const role = looksLikeAudioFilename(baseUrl) ? 'audio' : 'video';

    return {
      isMaster: false,
      role,
      resolutions: [],
      maxResolution: '',
      maxQualityLabel: '',
      hasAudioGroup: false,
      hasSubtitles: false,
      childUrls: [],
      childVariantUrls: [],
      childAudioUrls: [],
      childSubtitleUrls: [],
      variantResolutions: {},
      firstVariantUrl: null,
      durationSec,
      durationText,
      isLive
    };
  }

  return null;
};

export const enrichStreamDisplayFields = (stream) => {
  const sourceName = extractSourceFilename(stream.url);
  const meta = stream.meta || {};
  const sizeCompact = formatSizeCompact(stream.totalSize);
  const role = meta.role || '';

  let badgeText = 'VIDEO';
  let badgeClass = 'badge-video';
  let displayTitle = sourceName;
  let displayMeta = '';

  if (stream.kind === 'hls') {
    if (role === 'master') {
      badgeText = 'MASTER';
      badgeClass = 'badge-hls';
      const parts = [meta.maxQualityLabel || 'HLS Video', meta.durationText || (meta.isLive ? 'LIVE' : '')].filter(Boolean);
      displayTitle = parts.length > 0 ? parts.join(' • ') : 'Master HLS Video';
      displayMeta = `Saves as MP4 • ${sourceName}`;
    } else if (role === 'audio') {
      badgeText = 'AUDIO';
      badgeClass = 'badge-audio';
      const parts = ['Audio Track', meta.durationText, sizeCompact].filter(Boolean);
      displayTitle = parts.join(' • ');
      displayMeta = meta.isSubTrack ? sourceName : `Saves as MP3/M4A • ${sourceName}`;
    } else if (role === 'subtitle') {
      badgeText = 'SUB';
      badgeClass = 'badge-sub';
      displayTitle = 'Subtitle Track';
      displayMeta = sourceName;
    } else if (meta.isSubTrack) {
      badgeText = 'VIDEO ONLY';
      badgeClass = 'badge-sub';
      const parts = ['Video Track', meta.maxQualityLabel, meta.durationText].filter(Boolean);
      displayTitle = parts.join(' • ');
      displayMeta = sourceName;
    } else {
      badgeText = 'HLS';
      badgeClass = 'badge-hls';
      const parts = [meta.maxQualityLabel || 'HLS Video', meta.durationText || (meta.isLive ? 'LIVE' : '')].filter(Boolean);
      displayTitle = parts.length > 0 ? parts.join(' • ') : 'HLS Video';
      displayMeta = `Saves as MP4 • ${sourceName}`;
    }
  } else if (stream.kind === 'dash') {
    badgeText = 'DASH';
    badgeClass = 'badge-dash';
    displayTitle = sizeCompact ? `DASH Stream • ${sizeCompact}` : 'DASH Stream';
    displayMeta = `Saves as MP4 • ${sourceName}`;
  } else if (stream.kind === 'audio' || role === 'audio') {
    badgeText = 'AUDIO';
    badgeClass = 'badge-audio';
    const parts = [meta.isSubTrack ? 'Audio Track' : 'Audio', meta.durationText, sizeCompact].filter(Boolean);
    displayTitle = (parts.length > 1 || meta.isSubTrack) ? parts.join(' • ') : `Audio • ${sourceName}`;
    displayMeta = meta.isSubTrack ? sourceName : `Saves as MP3/M4A • ${sourceName}`;
  } else {
    const extMatch = sourceName.match(/\.([a-z0-9]{2,5})$/i);
    const extTag = extMatch ? extMatch[1].toUpperCase() : 'VIDEO';
    badgeText = ['MP4', 'WEBM', 'MKV', 'MOV', 'M4V'].includes(extTag) ? extTag : 'VIDEO';
    badgeClass = 'badge-video';
    displayTitle = sizeCompact ? `${sourceName} • ${sizeCompact}` : sourceName;
    displayMeta = 'Direct Video';
  }

  stream.sourceName = sourceName;
  stream.badgeText = badgeText;
  stream.badgeClass = badgeClass;
  stream.displayTitle = displayTitle;
  stream.displayMeta = displayMeta;
  stream.label = `${badgeText} • ${displayTitle} (${sourceName})`;
  return stream;
};

export const normalizePageUrlKey = (urlStr) => {
  if (!urlStr) return '';
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }

  const normPath = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
  const keptParams = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lowerKey = k.toLowerCase();
    if (TRANSIENT_URL_PARAMS.has(lowerKey) || lowerKey.startsWith('utm_')) {
      continue;
    }
    keptParams.push([k, v]);
  }
  keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const query = new URLSearchParams(keptParams).toString();
  return `${parsed.origin.toLowerCase()}${normPath}${query ? '?' + query : ''}`;
};

export const isSameOrExpandedPage = (prevKey, nextKey, changeStatus) => {
  if (!prevKey || !nextKey) return false;
  if (prevKey === nextKey) return true;
  if (changeStatus !== 'loading' && !prevKey.includes('?') && !nextKey.includes('?')) {
    return nextKey.startsWith(prevKey + '/') || nextKey.startsWith(prevKey + '-');
  }
  return false;
};

export const roleSortRank = (s) => {
  const role = s.meta?.role || '';
  if (role === 'master') return 0;
  if (s.kind === 'hls' && role !== 'audio' && role !== 'subtitle') return 1;
  if (s.kind === 'dash') return 2;
  if (s.kind === 'video') return 3;
  if (s.kind === 'audio' || role === 'audio') return 4;
  if (role === 'subtitle') return 5;
  return 6;
};
