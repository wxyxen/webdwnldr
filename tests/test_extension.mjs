import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectNativeSiteLabel,
  getNativeYtDlpSiteInfo,
  isSupportedYouTubeUrl
} from '../ytdwnldr-extension/shared/sitesMeta.js';
import {
  classifyMediaCandidate,
  normalizePageUrlKey,
  parseHlsManifest
} from '../ytdwnldr-extension/background/sites.js';
import { DEFAULT_STATE, DOMAIN_PROFILE_TTL_MS } from '../ytdwnldr-extension/background/constants.js';
import { applyScopedHeaderRule, formatCookiesNetscape } from '../ytdwnldr-extension/background/cookies.js';
import { resolveContextMenuTargetUrl } from '../ytdwnldr-extension/background/contextMenu.js';
import {
  discardPausedJob,
  fillConcurrentSlots,
  isExternalHostBusy,
  pauseActiveJob,
  resumePausedJob,
  shouldRunAutoUpdateCheck,
  startNativeDownload,
  startToolUpdate,
  stopActiveJob,
  stopAllActiveJobs,
  trackStartingJobUrl,
  untrackStartingJobUrl
} from '../ytdwnldr-extension/background/downloader.js';
import {
  dismissCompletion,
  getDomainProfileForUrl,
  normalizeConcurrentFragments,
  recordDomainProfileHint,
  sanitizeQueueForUi
} from '../ytdwnldr-extension/background/session.js';
import { store } from '../ytdwnldr-extension/background/store.js';
import {
  buildSubtitleChipDisplayMap,
  clampTrimRange,
  formatSubtitleChipLabel,
  formatTrimTimestamp,
  parseBatchUrls,
  toggleSubtitleLangToken
} from '../ytdwnldr-extension/popup/utils.js';
import {
  buildInstagramDownloadItems,
  extractInstagramPostMedia,
  extractInstagramStoryMedia,
  extractMediaTokenFromUrl,
  matchSlideIndexByTokens,
  parseInstagramPostUrl,
  parseInstagramStoryUrl,
  shortcodeToMediaId
} from '../ytdwnldr-extension/shared/instagramMeta.js';

import { dismissAppUpdate, getAvailableAppUpdate, isNewerVersion } from '../ytdwnldr-extension/shared/appUpdate.js';

test('parseHlsManifest parses master playlist variants, audio, and subtitles', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English",URI="subs/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="sub"',
    '1080p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="aud"',
    '720p/index.m3u8'
  ].join('\n');

  const parsed = parseHlsManifest(master, 'https://cdn.example.com/vod/master.m3u8');
  assert.equal(parsed.isMaster, true);
  assert.equal(parsed.role, 'master');
  assert.deepEqual(parsed.resolutions, ['1080p', '720p']);
  assert.equal(parsed.maxQualityLabel, '1080p');
  assert.equal(parsed.maxResolution, '1920x1080');
  assert.equal(parsed.hasAudioGroup, true);
  assert.equal(parsed.hasSubtitles, true);
  assert.deepEqual(parsed.childVariantUrls, [
    'https://cdn.example.com/vod/1080p/index.m3u8',
    'https://cdn.example.com/vod/720p/index.m3u8'
  ]);
  assert.deepEqual(parsed.childAudioUrls, ['https://cdn.example.com/vod/audio/en.m3u8']);
  assert.deepEqual(parsed.childSubtitleUrls, ['https://cdn.example.com/vod/subs/en.m3u8']);
});

test('parseHlsManifest distinguishes VOD, long sliding-window live, and VOD-tagged playlists', () => {
  const vodText = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:10.0,',
    'seg1.ts',
    '#EXTINF:15.0,',
    'seg2.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const vod = parseHlsManifest(vodText, 'https://cdn.example.com/vod.m3u8');
  assert.equal(vod.isLive, false);
  assert.equal(vod.durationSec, 25);

  // Sliding-window live stream > 120s without EXT-X-ENDLIST should still be marked live
  const longLiveLines = ['#EXTM3U', '#EXT-X-TARGETDURATION:10'];
  for (let i = 0; i < 30; i += 1) {
    longLiveLines.push('#EXTINF:10.0,', `live_${i}.ts`);
  }
  const longLive = parseHlsManifest(longLiveLines.join('\n'), 'https://cdn.example.com/live/stream.m3u8');
  assert.equal(longLive.durationSec, 300);
  assert.equal(longLive.isLive, true);

  // Playlist explicitly tagged PLAYLIST-TYPE:VOD without EXT-X-ENDLIST is not live
  const vodTagged = [
    '#EXTM3U',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXTINF:10.0,',
    'seg1.ts'
  ].join('\n');
  const tagged = parseHlsManifest(vodTagged, 'https://cdn.example.com/vod2.m3u8');
  assert.equal(tagged.isLive, false);
});

test('site detection handles YouTube and native yt-dlp platforms', () => {
  assert.equal(isSupportedYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(isSupportedYouTubeUrl('https://youtu.be/dQw4w9WgXcQ'), true);
  assert.equal(isSupportedYouTubeUrl('https://www.youtube.com/playlist?list=PL123'), true);
  assert.equal(isSupportedYouTubeUrl('https://www.youtube.com/'), false);

  assert.equal(detectNativeSiteLabel('https://www.reddit.com/r/videos/comments/abc/title/'), 'Reddit');
  assert.equal(detectNativeSiteLabel('https://x.com/user/status/123456'), 'X');
  assert.deepEqual(getNativeYtDlpSiteInfo('https://vimeo.com/987654'), {
    isNativeSite: true,
    siteName: 'Vimeo',
    isAutoFillable: true
  });
  assert.deepEqual(getNativeYtDlpSiteInfo('https://example.org/video'), {
    isNativeSite: false,
    siteName: '',
    isAutoFillable: false
  });
});

test('classifyMediaCandidate, normalizePageUrlKey, and formatCookiesNetscape', () => {
  assert.equal(classifyMediaCandidate('https://cdn.example.com/seg01.ts', 'video/mp2t', 500000), null);
  assert.equal(classifyMediaCandidate('https://www.youtube.com/video.mp4', 'video/mp4', 5000000), null);
  assert.deepEqual(classifyMediaCandidate('https://cdn.example.com/master.m3u8', 'application/vnd.apple.mpegurl'), {
    kind: 'hls',
    priority: 0
  });
  assert.equal(classifyMediaCandidate('https://cdn.example.com/tiny.mp4', 'video/mp4', 10000), null);
  assert.deepEqual(classifyMediaCandidate('https://cdn.example.com/movie.mp4', 'video/mp4', 5000000), {
    kind: 'video',
    priority: 3
  });
  assert.deepEqual(classifyMediaCandidate('https://media.example.net/master.m3u8?v=abc123', 'text/html'), {
    kind: 'hls',
    priority: 0
  });
  assert.deepEqual(classifyMediaCandidate('https://cdn.example.com/playlist.txt', 'application/vnd.apple.mpegurl'), {
    kind: 'hls',
    priority: 0
  });
  assert.deepEqual(classifyMediaCandidate('https://cdn.example.com/video.png', 'video/mp4', 5000000), {
    kind: 'video',
    priority: 3
  });
  assert.equal(classifyMediaCandidate('https://shows.example.org/series/sample-show-1/season-1/episode-632', 'text/html'), null);

  assert.equal(
    normalizePageUrlKey('https://Example.com/watch/?v=123&utm_source=x&fbclid=abc'),
    'https://example.com/watch?v=123'
  );

  const netscape = formatCookiesNetscape([
    {
      domain: '.example.com',
      hostOnly: false,
      path: '/',
      secure: true,
      session: false,
      expirationDate: 1900000000.5,
      name: 'sid',
      value: 'abc123'
    },
    {
      domain: 'example.com',
      hostOnly: true,
      path: '/app',
      secure: false,
      session: true,
      name: 'csrf',
      value: 'tok\n'
    }
  ]);
  assert.match(netscape, /^# Netscape HTTP Cookie File\n/);
  assert.match(netscape, /\.example\.com\tTRUE\t\/\tTRUE\t1900000000\tsid\tabc123/);
  assert.match(netscape, /example\.com\tFALSE\t\/app\tFALSE\t0\tcsrf\ttok/);
});

test('sanitizeQueueForUi preserves audioFormat and empty quality for lossless/original audio', () => {
  const sanitized = sanitizeQueueForUi([
    {
      id: 'q_1',
      url: 'https://www.youtube.com/watch?v=abc',
      title: 'Lossless Track',
      payload: {
        url: 'https://www.youtube.com/watch?v=abc',
        format: 'mp3',
        audioFormat: 'flac',
        quality: ''
      }
    },
    {
      id: 'q_2',
      url: 'https://www.youtube.com/watch?v=def',
      title: 'MP3 Track',
      payload: {
        url: 'https://www.youtube.com/watch?v=def',
        format: 'mp3',
        audioFormat: 'mp3',
        quality: '320kbps'
      }
    },
    {
      id: 'q_3',
      url: 'https://www.youtube.com/watch?v=ghi',
      title: 'Original Copy',
      payload: {
        url: 'https://www.youtube.com/watch?v=ghi',
        format: 'mp3',
        audioFormat: 'original',
        quality: ''
      }
    }
  ]);

  assert.equal(sanitized.length, 3);
  assert.equal(sanitized[0].format, 'mp3');
  assert.equal(sanitized[0].audioFormat, 'flac');
  assert.equal(sanitized[0].quality, '');
  assert.equal(sanitized[1].audioFormat, 'mp3');
  assert.equal(sanitized[1].quality, '320kbps');
  assert.equal(sanitized[2].audioFormat, 'original');
  assert.equal(sanitized[2].quality, '');
});

test('parseBatchUrls dedupes, ignores comments/blank lines, strips punctuation, and counts invalid items', () => {
  const raw = [
    '# Header comment',
    '',
    '  "https://www.youtube.com/watch?v=abc123", ',
    'https://www.youtube.com/watch?v=abc123',
    '(https://vimeo.com/998877); https://x.com/user/status/42.',
    'ftp://invalid.example.com/file.mp4',
    'not-a-url',
    '   # trailing comment'
  ].join('\n');

  const parsed = parseBatchUrls(raw);
  assert.deepEqual(parsed.urls, [
    'https://www.youtube.com/watch?v=abc123',
    'https://vimeo.com/998877',
    'https://x.com/user/status/42'
  ]);
  assert.equal(parsed.duplicateCount, 1);
  assert.equal(parsed.invalidCount, 2);
});

test('resolveContextMenuTargetUrl respects linkUrl > srcUrl > pageUrl > tab.url and ignores non-http schemes', () => {
  assert.equal(
    resolveContextMenuTargetUrl(
      {
        linkUrl: 'https://www.youtube.com/watch?v=1',
        srcUrl: 'https://cdn.example.com/v.mp4',
        pageUrl: 'https://example.com/'
      },
      { url: 'https://tab.example.com/' }
    ),
    'https://www.youtube.com/watch?v=1'
  );

  assert.equal(
    resolveContextMenuTargetUrl(
      {
        linkUrl: 'javascript:void(0)',
        srcUrl: 'https://cdn.example.com/stream.mp4',
        pageUrl: 'https://example.com/watch'
      },
      { url: 'https://tab.example.com/' }
    ),
    'https://cdn.example.com/stream.mp4'
  );

  assert.equal(
    resolveContextMenuTargetUrl(
      {
        srcUrl: 'blob:https://example.com/1234',
        pageUrl: 'chrome://settings'
      },
      { url: 'https://kick.com/streamer' }
    ),
    'https://kick.com/streamer'
  );

  assert.equal(
    resolveContextMenuTargetUrl(
      { linkUrl: 'chrome://extensions', pageUrl: 'about:blank' },
      { url: 'edge://settings' }
    ),
    ''
  );
});

const withMockChromeStore = async (fn) => {
  const hadChrome = Object.prototype.hasOwnProperty.call(globalThis, 'chrome');
  const prevChrome = globalThis.chrome;
  const ports = [];
  const localData = { downloadHistory: [] };

  const makePort = () => {
    const msgListeners = [];
    const discListeners = [];
    const port = {
      postedMessages: [],
      disconnected: false,
      onMessage: { addListener: (cb) => msgListeners.push(cb) },
      onDisconnect: { addListener: (cb) => discListeners.push(cb) },
      postMessage: (m) => port.postedMessages.push(m),
      disconnect: () => {
        port.disconnected = true;
      },
      _emitMessage: (resp) => {
        for (const cb of msgListeners) cb(resp);
      },
      _emitDisconnect: () => {
        for (const cb of discListeners) cb();
      }
    };
    ports.push(port);
    return port;
  };

  const dnrCalls = [];
  const notificationsCreated = [];

  globalThis.chrome = {
    runtime: {
      id: 'ext_test_id',
      lastError: null,
      connectNative: () => makePort(),
      sendMessage: () => Promise.resolve()
    },
    storage: {
      local: {
        get: (key) => Promise.resolve(typeof key === 'string' ? { [key]: localData[key] } : { ...localData }),
        set: (obj) => {
          Object.assign(localData, obj);
          return Promise.resolve();
        }
      },
      session: {
        get: () => Promise.resolve({}),
        set: () => Promise.resolve()
      },
      sync: {
        set: () => Promise.resolve()
      }
    },
    action: {
      setBadgeText: () => Promise.resolve(),
      setBadgeBackgroundColor: () => Promise.resolve(),
      setBadgeTextColor: () => Promise.resolve()
    },
    tabs: {
      sendMessage: () => Promise.resolve()
    },
    notifications: {
      create: (id, opts, cb) => {
        notificationsCreated.push({ id, opts });
        if (cb) cb(id);
      }
    },
    declarativeNetRequest: {
      updateSessionRules: (arg) => {
        dnrCalls.push(arg);
        return Promise.resolve();
      }
    }
  };

  const resetStore = () => {
    for (const job of store.activeJobs.values()) {
      if (job.stopFallbackTimer) {
        clearTimeout(job.stopFallbackTimer);
        job.stopFallbackTimer = null;
      }
    }
    if (store.logSaveTimer) {
      clearTimeout(store.logSaveTimer);
      store.logSaveTimer = null;
    }
    if (store.progressBroadcastTimer) {
      clearTimeout(store.progressBroadcastTimer);
      store.progressBroadcastTimer = null;
    }
    if (store.streamsSaveTimer) {
      clearTimeout(store.streamsSaveTimer);
      store.streamsSaveTimer = null;
    }
    store.activeJobs.clear();
    store.downloadQueue = [];
    store.pausedJobs = [];
    store.domainProfiles = {};
    store.downloadState = { ...DEFAULT_STATE };
    store.downloadPort = null;
    store.updatePort = null;
    store.isStopping = false;
    store.isStoppingAll = false;
    store.stopMode = 'all';
    store.isStartingDownload = false;
    store.startingCount = 0;
    store.pendingStartSignature = null;
    store.downloadJobId = 0;
    store.logBuffer = [];
    store.batchStats = { totalStarted: 0, completed: 0, failed: 0, lastFilepath: null };
    store.lastFailedJob = null;
    store.lastBadgeText = null;
    store.lastBadgeColor = null;
  };

  resetStore();
  try {
    await fn({ ports, resetStore, dnrCalls, notificationsCreated });
  } finally {
    resetStore();
    if (hadChrome) {
      globalThis.chrome = prevChrome;
    } else {
      delete globalThis.chrome;
    }
  }
};

test('downloader preserves Retry button and lastFailedJob on partial concurrent batch failure', async () => {
  await withMockChromeStore(async ({ ports }) => {
    store.downloadState.maxConcurrentDownloads = 2;
    store.batchStats = { totalStarted: 2, completed: 0, failed: 0, lastFilepath: null };

    const p1 = { action: 'download', url: 'https://example.com/fail.mp4', format: 'mp4', quality: '1080p' };
    const p2 = { action: 'download', url: 'https://example.com/ok.mp4', format: 'mp4', quality: '1080p' };

    startNativeDownload(p1, null, null, true, 1, { id: 'job_1', title: 'Job 1' }, false);
    startNativeDownload(p2, null, null, true, 2, { id: 'job_2', title: 'Job 2' }, false);

    assert.equal(ports.length, 2);
    ports[0]._emitMessage({ status: 'error', message: 'Network failed' });
    ports[1]._emitMessage({ status: 'success', filepath: 'C:\\Downloads\\ok.mp4', filesize: 1234 });

    await new Promise((r) => setTimeout(r, 0));

    assert.equal(store.downloadState.isComplete, true);
    assert.equal(store.downloadState.canRetry, true);
    assert.equal(store.lastFailedJob?.payload?.url, p1.url);
    assert.equal(store.downloadState.status, 'Queue finished: 1 completed, 1 failed');
  });
});

test('startToolUpdate isolates toolUpdateStatus from subsequent normal download status updates', async () => {
  await withMockChromeStore(async ({ ports }) => {
    startToolUpdate('ffmpeg');
    assert.equal(ports.length, 1);
    const updatePort = ports[0];

    updatePort._emitMessage({ status: 'progress', message: 'Downloading FFmpeg... 50%' });
    assert.equal(store.downloadState.toolUpdateStatus, 'Downloading FFmpeg... 50%');

    updatePort._emitMessage({ status: 'success', message: 'FFmpeg updated (v7.1.1) ✓' });
    assert.equal(store.downloadState.isUpdating, false);
    assert.equal(store.downloadState.toolUpdateStatus, 'FFmpeg updated (v7.1.1) ✓');

    store.batchStats = { totalStarted: 1, completed: 0, failed: 0, lastFilepath: null };
    startNativeDownload(
      { action: 'download', url: 'https://example.com/vid.mp4', format: 'mp4', quality: '1080p' },
      null,
      null,
      true,
      1,
      { id: 'job_1', title: 'Video' },
      false
    );
    const dlPort = ports[1];
    dlPort._emitMessage({ status: 'progress', message: 'Downloading 25%', percentage: 25 });
    dlPort._emitMessage({ status: 'success', filepath: 'C:\\Downloads\\vid.mp4', filesize: 5000 });
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(store.downloadState.isComplete, true);
    assert.equal(store.downloadState.toolUpdateStatus, 'FFmpeg updated (v7.1.1) ✓');
  });
});

test('stopAllActiveJobs clears queued items and sends stop_download to active job ports', async () => {
  await withMockChromeStore(async ({ ports }) => {
    store.downloadQueue = [
      { id: 'q_1', url: 'https://example.com/queued.mp4', title: 'Queued', payload: { url: 'https://example.com/queued.mp4', format: 'mp4', quality: '1080p' } }
    ];
    store.batchStats = { totalStarted: 1, completed: 0, failed: 0, lastFilepath: null };

    startNativeDownload(
      { action: 'download', url: 'https://example.com/active.mp4', format: 'mp4', quality: '1080p' },
      null,
      null,
      true,
      1,
      { id: 'job_1', title: 'Active' },
      false
    );

    stopAllActiveJobs();

    assert.equal(store.downloadQueue.length, 0);
    assert.equal(store.downloadState.queue.length, 0);
    assert.ok(ports[0].postedMessages.some((m) => m && m.action === 'stop_download'));

    ports[0]._emitMessage({ status: 'stopped', message: 'Download stopped by user' });
    assert.equal(store.activeJobs.size, 0);
    assert.equal(store.downloadState.status, 'Download stopped by user');
  });
});

test('normalizeConcurrentFragments defaults to auto and validates explicit speeds', () => {
  assert.equal(DEFAULT_STATE.concurrentFragments, 'auto');
  assert.equal(normalizeConcurrentFragments(undefined), 'auto');
  assert.equal(normalizeConcurrentFragments('auto'), 'auto');
  assert.equal(normalizeConcurrentFragments('AUTO'), 'auto');
  assert.equal(normalizeConcurrentFragments('bogus'), 'auto');
  assert.equal(normalizeConcurrentFragments(1), 1);
  assert.equal(normalizeConcurrentFragments('4'), 4);
  assert.equal(normalizeConcurrentFragments(8), 8);
  assert.equal(normalizeConcurrentFragments(16), 'auto');
});

test('formatTrimTimestamp formats zero, seconds, minutes, and hours cleanly', () => {
  assert.equal(formatTrimTimestamp(0), '0:00');
  assert.equal(formatTrimTimestamp(-5), '0:00');
  assert.equal(formatTrimTimestamp(Number.NaN), '0:00');
  assert.equal(formatTrimTimestamp(5), '0:05');
  assert.equal(formatTrimTimestamp(65), '1:05');
  assert.equal(formatTrimTimestamp(3661), '1:01:01');
});

test('clampTrimRange preserves minimum 1s gap and clamps within duration bounds', () => {
  assert.deepEqual(clampTrimRange(10, 50, 120, 'start'), { start: 10, end: 50 });
  assert.deepEqual(clampTrimRange(-10, 500, 120, 'end'), { start: 0, end: 120 });
  assert.deepEqual(clampTrimRange(60, 40, 120, 'start'), { start: 60, end: 61 });
  assert.deepEqual(clampTrimRange(60, 40, 120, 'end'), { start: 39, end: 40 });
  assert.deepEqual(clampTrimRange(120, 120, 120, 'start'), { start: 119, end: 120 });
  assert.deepEqual(clampTrimRange(0, 0, 120, 'end'), { start: 0, end: 1 });
});

test('toggleSubtitleLangToken drops unmatched default/stale tokens when adding and toggles cleanly', () => {
  const avail = ['en-nP7-2PuUl7o', 'tr-wWErvev6RUY'];
  assert.deepEqual(
    toggleSubtitleLangToken('en', 'tr-wWErvev6RUY', avail),
    { value: 'tr-wWErvev6RUY', added: true }
  );
  assert.deepEqual(
    toggleSubtitleLangToken('tr-wWErvev6RUY', 'en-nP7-2PuUl7o', avail),
    { value: 'tr-wWErvev6RUY, en-nP7-2PuUl7o', added: true }
  );
  assert.deepEqual(
    toggleSubtitleLangToken('tr-wWErvev6RUY, en-nP7-2PuUl7o', 'tr-wWErvev6RUY', avail),
    { value: 'en-nP7-2PuUl7o', added: false }
  );
  assert.deepEqual(
    toggleSubtitleLangToken('en-nP7-2PuUl7o', 'en-nP7-2PuUl7o', avail),
    { value: 'en', added: false }
  );
  assert.deepEqual(
    toggleSubtitleLangToken('tr-wWErvev6RUY', 'tr', ['en', 'tr']),
    { value: 'tr', added: true }
  );
});

test('formatSubtitleChipLabel and buildSubtitleChipDisplayMap produce clean unique labels and tooltips', () => {
  assert.equal(formatSubtitleChipLabel('tr-wWErvev6RUY'), 'tr');
  assert.equal(formatSubtitleChipLabel('en-nP7-2PuUl7o'), 'en');
  assert.equal(formatSubtitleChipLabel('de-DE-HJd8PVbqasI'), 'de');
  assert.equal(formatSubtitleChipLabel('fr-FR-FoKUcDSMMkM'), 'fr');
  assert.equal(formatSubtitleChipLabel('it-S-jgbSe8p-E'), 'it');
  assert.equal(formatSubtitleChipLabel('zh-Hans-xmBv0MfmNEY'), 'zh-Hans');
  assert.equal(formatSubtitleChipLabel('zh-Hant-ZY7cFeM9q7w'), 'zh-Hant');
  assert.equal(formatSubtitleChipLabel('pt-BR'), 'pt-BR');
  assert.equal(formatSubtitleChipLabel('en-orig'), 'en-orig');

  const mapped = buildSubtitleChipDisplayMap(
    ['en-nP7-2PuUl7o', 'tr-wWErvev6RUY', 'en-abc123456'],
    {
      'en-nP7-2PuUl7o': 'English',
      'tr-wWErvev6RUY': 'Turkish',
      'en-abc123456': 'English (CC)'
    }
  );
  assert.deepEqual(mapped, [
    { lang: 'en-nP7-2PuUl7o', label: 'en #1', tooltip: 'English (en-nP7-2PuUl7o)' },
    { lang: 'tr-wWErvev6RUY', label: 'tr', tooltip: 'Turkish (tr-wWErvev6RUY)' },
    { lang: 'en-abc123456', label: 'en #2', tooltip: 'English (CC) (en-abc123456)' }
  ]);
});

test('shouldRunAutoUpdateCheck enforces enablement, idle state, and interval unless forced', () => {
  const now = 1_000_000_000;
  const interval = 12 * 60 * 60 * 1000;
  assert.equal(shouldRunAutoUpdateCheck({ enabled: false, isDownloading: false, isUpdating: false, now }), false);
  assert.equal(shouldRunAutoUpdateCheck({ enabled: true, isDownloading: true, isUpdating: false, force: true, now }), false);
  assert.equal(shouldRunAutoUpdateCheck({ enabled: true, isDownloading: false, isUpdating: true, force: true, now }), false);
  assert.equal(
    shouldRunAutoUpdateCheck({ enabled: true, isDownloading: false, isUpdating: false, lastCheckAt: now - 1000, now, minIntervalMs: interval }),
    false
  );
  assert.equal(
    shouldRunAutoUpdateCheck({ enabled: true, isDownloading: false, isUpdating: false, lastCheckAt: now - 1000, now, force: true, minIntervalMs: interval }),
    true
  );
  assert.equal(
    shouldRunAutoUpdateCheck({ enabled: true, isDownloading: false, isUpdating: false, lastCheckAt: now - interval - 1, now, minIntervalMs: interval }),
    true
  );
});

test('fromQuickAction does not overwrite saved audioFormat, includeSubtitles, or subtitleLangs', async () => {
  await withMockChromeStore(async () => {
    store.downloadState.audioFormat = 'flac';
    store.downloadState.includeSubtitles = true;
    store.downloadState.subtitleLangs = 'tr';

    startNativeDownload(
      {
        action: 'download',
        url: 'https://www.youtube.com/watch?v=abc123',
        format: 'mp4',
        quality: '1080p',
        audioFormat: 'mp3',
        includeSubtitles: false,
        subtitleLangs: 'en',
        fromQuickAction: true
      },
      null,
      null,
      true,
      1,
      { id: 'job_1', title: 'Quick' },
      false
    );

    assert.equal(store.downloadState.audioFormat, 'flac');
    assert.equal(store.downloadState.includeSubtitles, true);
    assert.equal(store.downloadState.subtitleLangs, 'tr');
  });
});

test('stopActiveJob with saveRecording sends stop_and_save only to the targeted jobId', async () => {
  await withMockChromeStore(async ({ ports }) => {
    startNativeDownload(
      { action: 'download', url: 'https://www.youtube.com/live/stream1', format: 'mp4', quality: '1080p', isLiveStream: true },
      null,
      null,
      true,
      1,
      { id: 'job_1', title: 'Live' },
      false
    );
    startNativeDownload(
      { action: 'download', url: 'https://example.com/other.mp4', format: 'mp4', quality: '1080p' },
      null,
      null,
      true,
      2,
      { id: 'job_2', title: 'Other' },
      false
    );

    const ok = stopActiveJob(1, { saveRecording: true, advanceQueue: true });
    assert.equal(ok, true);
    assert.ok(ports[0].postedMessages.some((m) => m && m.action === 'stop_and_save'));
    assert.equal(ports[1].postedMessages.some((m) => m && (m.action === 'stop_download' || m.action === 'stop_and_save')), false);
  });
});

test('fillConcurrentSlots serializes same external domain while allowing distinct domains in parallel', async () => {
  await withMockChromeStore(async ({ ports }) => {
    store.downloadState.maxConcurrentDownloads = 2;
    store.downloadQueue = [
      { id: 'q_1', url: 'https://hosta.example/v1.mp4', title: 'A1', payload: { action: 'download', url: 'https://hosta.example/v1.mp4', format: 'mp4', quality: '1080p' } },
      { id: 'q_2', url: 'https://hosta.example/v2.mp4', title: 'A2', payload: { action: 'download', url: 'https://hosta.example/v2.mp4', format: 'mp4', quality: '1080p' } },
      { id: 'q_3', url: 'https://hostb.example/v3.mp4', title: 'B1', payload: { action: 'download', url: 'https://hostb.example/v3.mp4', format: 'mp4', quality: '1080p' } }
    ];

    fillConcurrentSlots();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(store.activeJobs.size, 2);
    const activeUrls = Array.from(store.activeJobs.values()).map((j) => j.url);
    assert.deepEqual(activeUrls, ['https://hosta.example/v1.mp4', 'https://hostb.example/v3.mp4']);
    assert.equal(store.downloadQueue.length, 1);
    assert.equal(store.downloadQueue[0].url, 'https://hosta.example/v2.mp4');

    // Completing hosta/v1 unblocks hosta/v2 automatically
    ports[0]._emitMessage({ status: 'success', filepath: 'C:\\Downloads\\v1.mp4', filesize: 100 });
    await new Promise((r) => setTimeout(r, 15));
    const activeUrlsAfter = Array.from(store.activeJobs.values()).map((j) => j.url);
    assert.ok(activeUrlsAfter.includes('https://hosta.example/v2.mp4'));
  });
});

test('pause, resume, discard lifecycle and resumable token-refresh failure', async () => {
  await withMockChromeStore(async ({ ports }) => {
    startNativeDownload(
      {
        action: 'download',
        url: 'https://cdn.example.com/video.mp4',
        format: 'mp4',
        quality: '1080p',
        isSniffedStream: true,
        sniffedStreamKind: 'video'
      },
      null,
      10,
      false,
      1,
      { id: 'job_1', title: 'Video' },
      false
    );

    assert.equal(pauseActiveJob(1), true);
    assert.ok(ports[0].postedMessages.some((m) => m && m.action === 'pause_download'));
    ports[0]._emitMessage({ status: 'paused', tempDir: 'C:\\Downloads\\.yt_123', percentage: 42 });

    assert.equal(store.activeJobs.size, 0);
    assert.equal(store.pausedJobs.length, 1);
    assert.equal(store.downloadState.pausedJobs[0].percentage, 42);

    const resumed = await resumePausedJob(store.pausedJobs[0].id);
    assert.equal(resumed.success, true);
    assert.equal(store.pausedJobs.length, 0);
    assert.equal(ports.length, 2);
    assert.equal(ports[1].postedMessages[0].resumeTempDir, 'C:\\Downloads\\.yt_123');

    // Pause again and discard -> sends cleanup_partial
    pauseActiveJob(2);
    ports[1]._emitMessage({ status: 'paused', tempDir: 'C:\\Downloads\\.yt_123', percentage: 60 });
    assert.equal(store.pausedJobs.length, 1);
    const discarded = discardPausedJob(store.pausedJobs[0].id);
    assert.equal(discarded, true);
    assert.equal(store.pausedJobs.length, 0);
    assert.ok(ports.some((p) => p.postedMessages.some((m) => m?.action === 'cleanup_partial' && m.tempDir === 'C:\\Downloads\\.yt_123')));

    // Resumable error with needsTokenRefresh flags
    startNativeDownload(
      { action: 'download', url: 'https://cdn.example.com/v2.mp4', format: 'mp4', isSniffedStream: true },
      null,
      10,
      false,
      3,
      { id: 'job_3', title: 'Expiring' },
      false
    );
    const errPort = ports[ports.length - 1];
    errPort._emitMessage({
      status: 'error',
      message: 'Stream link expired (HTTP 403)',
      resumableTempDir: 'C:\\Downloads\\.yt_exp',
      needsTokenRefresh: true
    });
    assert.equal(store.downloadState.canResume, true);
    assert.equal(store.downloadState.needsTokenRefresh, true);
    assert.equal(store.lastFailedJob?.resumeTempDir, 'C:\\Downloads\\.yt_exp');
  });
});

test('per-domain network profile records hints, honors 7-day TTL, and ignores YouTube', async () => {
  await withMockChromeStore(async () => {
    const t0 = 1_700_000_000_000;
    assert.equal(recordDomainProfileHint({ host: 'www.youtube.com', maxSpeed: 2 }, t0), false);
    assert.equal(recordDomainProfileHint({ host: 'slowcdn.example', maxSpeed: 2, forceIpv4: true, impersonate: true }, t0), true);
    assert.equal(store.downloadState.domainProfilesCount, 1);
    assert.deepEqual(getDomainProfileForUrl('https://slowcdn.example/clip.mp4', t0 + 1000), {
      maxSpeed: 2,
      forceIpv4: true,
      impersonate: true
    });
    assert.equal(getDomainProfileForUrl('https://www.youtube.com/watch?v=123', t0 + 1000), null);
    assert.equal(getDomainProfileForUrl('https://slowcdn.example/clip.mp4', t0 + DOMAIN_PROFILE_TTL_MS + 1), null);
    assert.equal(store.downloadState.domainProfilesCount, 0);
  });
});

test('silent auto-update preserves completed download status and existing log session', async () => {
  await withMockChromeStore(async ({ ports }) => {
    store.downloadState.isComplete = true;
    store.downloadState.status = 'Download complete!';
    store.downloadState.downloadedFilePath = 'C:\\Downloads\\finished.mp4';
    store.logBuffer = [{ time: '12:00:00', text: 'Existing download log', level: 'info' }];

    startToolUpdate('yt-dlp', { silent: true });
    assert.equal(ports.length, 1);
    ports[0]._emitMessage({ status: 'progress', message: 'Updating yt-dlp...' });
    ports[0]._emitMessage({ status: 'success', message: 'yt-dlp updated ✓' });

    assert.equal(store.downloadState.isComplete, true);
    assert.equal(store.downloadState.status, 'Download complete!');
    assert.equal(store.downloadState.downloadedFilePath, 'C:\\Downloads\\finished.mp4');
    assert.equal(store.downloadState.toolUpdateStatus, 'yt-dlp updated ✓');
    assert.ok(store.logBuffer.some((entry) => entry.text === 'Existing download log'));
  });
});

test('applyScopedHeaderRule scopes requestDomains to registrable domain', async () => {
  await withMockChromeStore(async ({ dnrCalls }) => {
    await applyScopedHeaderRule(
      7001,
      { Referer: 'https://player.example/' },
      'https://edge2.cdn-stream.example/master.m3u8'
    );
    assert.equal(dnrCalls.length, 1);
    const added = dnrCalls[0].addRules[0];
    assert.deepEqual(added.condition.requestDomains, ['cdn-stream.example']);
  });
});

test('instagramMeta parses post URLs, converts shortcodes, and extracts single/carousel media', () => {
  assert.deepEqual(parseInstagramPostUrl('https://www.instagram.com/p/DBx123_abC/'), {
    shortcode: 'DBx123_abC',
    kind: 'p'
  });
  assert.deepEqual(parseInstagramPostUrl('https://www.instagram.com/natgeo/reel/C9xyz987/'), {
    shortcode: 'C9xyz987',
    kind: 'reel'
  });
  assert.deepEqual(parseInstagramPostUrl('https://instagram.com/reels/AbCd123/'), {
    shortcode: 'AbCd123',
    kind: 'reels'
  });
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/stories/natgeo/12345/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/stories/reel/12345/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/explore/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/reels/audio/123456789012345/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/reels/videos/123456/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/reels/effect/123456/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/reels/recent/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/reels/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/share/reel/BAc12345/'), null);
  assert.equal(parseInstagramPostUrl('https://www.instagram.com/share/p/BAc12345/'), null);
  assert.equal(parseInstagramPostUrl('https://example.com/p/DBx123_abC/'), null);

  assert.equal(getNativeYtDlpSiteInfo('https://www.instagram.com/reels/audio/1234567890/').isAutoFillable, false);
  assert.equal(getNativeYtDlpSiteInfo('https://www.instagram.com/reels/').isAutoFillable, false);
  assert.equal(getNativeYtDlpSiteInfo('https://www.instagram.com/natgeo/reel/C9xyz987/').isAutoFillable, true);
  assert.equal(getNativeYtDlpSiteInfo('https://www.instagram.com/reels/AbCd123/').isAutoFillable, true);
  assert.equal(getNativeYtDlpSiteInfo('https://www.instagram.com/stories/natgeo/4040037897416550214/').isAutoFillable, true);

  assert.equal(shortcodeToMediaId('aye83DjauH'), '482584233761418119');
  assert.equal(shortcodeToMediaId('aye83DjauH' + 'A'.repeat(28)), '482584233761418119');
  assert.equal(shortcodeToMediaId(''), '');

  assert.equal(
    extractMediaTokenFromUrl('https://scontent.cdninstagram.com/v/t51.2885-15/468123456_999_n.jpg?stp=dst-jpg'),
    '468123456_999_n'
  );

  // REST single image picks highest resolution
  const restImg = extractInstagramPostMedia({
    shortcode: 'IMG1',
    apiJson: {
      items: [{
        code: 'IMG1',
        media_type: 1,
        user: { username: 'creator' },
        image_versions2: {
          candidates: [
            { url: 'https://cdn.example.com/low.jpg', width: 640, height: 640 },
            { url: 'https://cdn.example.com/high.jpg', width: 1080, height: 1350 }
          ]
        }
      }]
    }
  });
  assert.equal(restImg.username, 'creator');
  assert.equal(restImg.items.length, 1);
  assert.equal(restImg.items[0].kind, 'image');
  assert.equal(restImg.items[0].url, 'https://cdn.example.com/high.jpg');

  // REST single video picks highest resolution and poster token
  const restVid = extractInstagramPostMedia({
    shortcode: 'VID1',
    apiJson: {
      items: [{
        code: 'VID1',
        media_type: 2,
        user: { username: 'viduser' },
        image_versions2: {
          candidates: [{ url: 'https://cdn.example.com/poster_tok_n.jpg', width: 1080, height: 1920 }]
        },
        video_versions: [
          { url: 'https://cdn.example.com/vid_sd.mp4', width: 720, height: 1280 },
          { url: 'https://cdn.example.com/vid_hd.mp4', width: 1080, height: 1920 }
        ]
      }]
    }
  });
  assert.equal(restVid.items.length, 1);
  assert.equal(restVid.items[0].kind, 'video');
  assert.equal(restVid.items[0].url, 'https://cdn.example.com/vid_hd.mp4');
  assert.equal(restVid.items[0].matchToken, 'poster_tok_n');

  // REST mixed carousel preserves order & builds 1-based filenames
  const restCarousel = extractInstagramPostMedia({
    shortcode: 'CAR1',
    apiJson: {
      items: [{
        code: 'CAR1',
        user: { username: 'caruser' },
        carousel_media: [
          {
            media_type: 1,
            image_versions2: { candidates: [{ url: 'https://cdn.example.com/slide1.jpg', width: 1080, height: 1080 }] }
          },
          {
            media_type: 2,
            image_versions2: { candidates: [{ url: 'https://cdn.example.com/slide2_poster.jpg', width: 1080, height: 1350 }] },
            video_versions: [{ url: 'https://cdn.example.com/slide2.mp4', width: 1080, height: 1350 }]
          }
        ]
      }]
    }
  });
  assert.equal(restCarousel.items.length, 2);
  assert.deepEqual(buildInstagramDownloadItems(restCarousel, [1]), [
    { url: 'https://cdn.example.com/slide2.mp4', filename: 'caruser_CAR1_2', kind: 'video' }
  ]);
  assert.deepEqual(buildInstagramDownloadItems(restCarousel, null), [
    { url: 'https://cdn.example.com/slide1.jpg', filename: 'caruser_CAR1_1', kind: 'image' },
    { url: 'https://cdn.example.com/slide2.mp4', filename: 'caruser_CAR1_2', kind: 'video' }
  ]);
  assert.deepEqual(buildInstagramDownloadItems(restImg, [0]), [
    { url: 'https://cdn.example.com/high.jpg', filename: 'creator_IMG1', kind: 'image' }
  ]);

  // HTML <script data-sjs> fallback (xdt_shortcode_media sidecar)
  const htmlFallback = extractInstagramPostMedia({
    shortcode: 'HTML1',
    htmlText: `<script type="application/json" data-sjs>${JSON.stringify({
      require: [['Relay', [], {
        __bbox: {
          result: {
            data: {
              xdt_shortcode_media: {
                shortcode: 'HTML1',
                owner: { username: 'html_user' },
                edge_sidecar_to_children: {
                  edges: [
                    { node: { is_video: false, display_url: 'https://cdn.example.com/h1.jpg' } },
                    { node: { is_video: true, video_url: 'https://cdn.example.com/h2.mp4', display_url: 'https://cdn.example.com/h2p.jpg' } }
                  ]
                }
              }
            }
          }
        }
      }]]
    })}</script>`
  });
  assert.equal(htmlFallback.username, 'html_user');
  assert.equal(htmlFallback.items.length, 2);
  assert.equal(htmlFallback.items[0].kind, 'image');
  assert.equal(htmlFallback.items[1].kind, 'video');

  // DOM fallback ignores blob: URLs
  const domFallback = extractInstagramPostMedia({
    shortcode: 'DOM1',
    domFallbackItems: [
      { kind: 'video', url: 'blob:https://www.instagram.com/123' },
      { kind: 'image', url: 'https://cdn.example.com/dom1.jpg' }
    ]
  });
  assert.equal(domFallback.items.length, 1);
  assert.equal(domFallback.items[0].url, 'https://cdn.example.com/dom1.jpg');
});

test('instagramMeta parses story URLs, extracts user/highlight stories, and builds story filenames', () => {
  assert.deepEqual(parseInstagramStoryUrl('https://www.instagram.com/stories/natgeo/4040037897416550214/'), {
    username: 'natgeo',
    storyId: '4040037897416550214',
    isHighlight: false
  });
  assert.deepEqual(parseInstagramStoryUrl('https://www.instagram.com/stories/natgeo/'), {
    username: 'natgeo',
    storyId: '',
    isHighlight: false
  });
  assert.deepEqual(parseInstagramStoryUrl('https://www.instagram.com/stories/highlights/18090946048123978/'), {
    username: 'highlights',
    storyId: '18090946048123978',
    isHighlight: true
  });
  assert.equal(parseInstagramStoryUrl('https://www.instagram.com/p/DBx123_abC/'), null);

  // Embedded <script data-sjs> reels_media extraction & exact activeIndex matching
  const sjsHtml = `<script type="application/json" data-sjs>${JSON.stringify({
    require: [['Relay', [], {
      __bbox: {
        result: {
          data: {
            xdt_api__v1__feed__reels_media: {
              reels_media: [{
                id: '987654321',
                user: { pk: '987654321', username: 'storyuser' },
                items: [
                  {
                    pk: '111111111111',
                    media_type: 1,
                    image_versions2: { candidates: [{ url: 'https://cdn.example.com/s1.jpg', width: 1080, height: 1920 }] }
                  },
                  {
                    pk: '222222222222',
                    media_type: 2,
                    image_versions2: { candidates: [{ url: 'https://cdn.example.com/s2_poster.jpg', width: 1080, height: 1920 }] },
                    video_versions: [{ url: 'https://cdn.example.com/s2.mp4', width: 1080, height: 1920 }]
                  }
                ]
              }]
            }
          }
        }
      }
    }]]
  })}</script>`;

  const extractedStory = extractInstagramStoryMedia({
    username: 'storyuser',
    storyId: '222222222222',
    isHighlight: false,
    htmlText: sjsHtml
  });
  assert.equal(extractedStory.isStory, true);
  assert.equal(extractedStory.isHighlight, false);
  assert.equal(extractedStory.username, 'storyuser');
  assert.equal(extractedStory.activeIndex, 1);
  assert.equal(extractedStory.items.length, 2);
  assert.equal(extractedStory.items[0].kind, 'image');
  assert.equal(extractedStory.items[1].kind, 'video');
  assert.deepEqual(buildInstagramDownloadItems(extractedStory, [1]), [
    { url: 'https://cdn.example.com/s2.mp4', filename: 'storyuser_story_222222222222', kind: 'video' }
  ]);
  assert.deepEqual(buildInstagramDownloadItems(extractedStory, null), [
    { url: 'https://cdn.example.com/s1.jpg', filename: 'storyuser_story_111111111111', kind: 'image' },
    { url: 'https://cdn.example.com/s2.mp4', filename: 'storyuser_story_222222222222', kind: 'video' }
  ]);

  // Highlight via gqlJson connection keeps activeIndex = -1 for DOM slide matching
  const hlStory = extractInstagramStoryMedia({
    username: 'highlights',
    storyId: '18090946048123978',
    isHighlight: true,
    gqlJson: {
      data: {
        xdt_api__v1__feed__reels_media__connection: {
          edges: [{
            node: {
              id: 'highlight:18090946048123978',
              user: { username: 'hl_creator' },
              items: [
                { pk: '9001', media_type: 1, image_versions2: { candidates: [{ url: 'https://cdn.example.com/hl1.jpg', width: 1080, height: 1920 }] } },
                { pk: '9002', media_type: 1, image_versions2: { candidates: [{ url: 'https://cdn.example.com/hl2.jpg', width: 1080, height: 1920 }] } }
              ]
            }
          }]
        }
      }
    }
  });
  assert.equal(hlStory.isHighlight, true);
  assert.equal(hlStory.activeIndex, -1);
  assert.equal(hlStory.username, 'hl_creator');
  assert.deepEqual(buildInstagramDownloadItems(hlStory, null), [
    { url: 'https://cdn.example.com/hl1.jpg', filename: 'hl_creator_highlight_18090946048123978_1', kind: 'image' },
    { url: 'https://cdn.example.com/hl2.jpg', filename: 'hl_creator_highlight_18090946048123978_2', kind: 'image' }
  ]);

  // REST /api/v1/media/{storyId}/info/ fallback & DOM fallback
  const restStory = extractInstagramStoryMedia({
    username: 'storyuser',
    storyId: '333333333333',
    isHighlight: false,
    apiJson: {
      items: [{
        pk: '333333333333',
        media_type: 1,
        user: { username: 'storyuser' },
        image_versions2: { candidates: [{ url: 'https://cdn.example.com/rest_story.jpg', width: 1080, height: 1920 }] }
      }]
    }
  });
  assert.equal(restStory.items.length, 1);
  assert.equal(restStory.activeIndex, 0);

  const domStory = extractInstagramStoryMedia({
    username: 'storyuser',
    storyId: '444444444444',
    isHighlight: false,
    domFallbackItems: [
      { kind: 'video', url: 'blob:https://www.instagram.com/abc' },
      { kind: 'image', url: 'https://cdn.example.com/dom_story.jpg' }
    ]
  });
  assert.equal(domStory.items.length, 1);
  assert.equal(domStory.items[0].url, 'https://cdn.example.com/dom_story.jpg');
  assert.equal(domStory.activeIndex, 0);
});

test('instagramMeta tracks all candidate matchTokens and resolves active slide index accurately', () => {
  const carousel = extractInstagramPostMedia({
    shortcode: 'SLIDEFIX',
    apiJson: {
      items: [{
        code: 'SLIDEFIX',
        user: { username: 'creator' },
        carousel_media: [
          {
            media_type: 1,
            image_versions2: {
              candidates: [
                { url: 'https://cdn.example.com/first_1080_n.jpg', width: 1080, height: 1350 },
                { url: 'https://cdn.example.com/first_640_s.jpg', width: 640, height: 800 }
              ]
            }
          },
          {
            media_type: 1,
            image_versions2: {
              candidates: [
                { url: 'https://cdn.example.com/second_1080_n.jpg', width: 1080, height: 1350 }
              ]
            }
          },
          {
            media_type: 2,
            image_versions2: {
              candidates: [{ url: 'https://cdn.example.com/third_poster_n.jpg', width: 1080, height: 1350 }]
            },
            video_versions: [
              { url: 'https://cdn.example.com/third_vid_hd.mp4', width: 1080, height: 1350 }
            ]
          }
        ]
      }]
    }
  });

  assert.deepEqual(carousel.items[0].matchTokens, ['first_1080_n', 'first_640_s']);
  assert.deepEqual(carousel.items[2].matchTokens, ['third_poster_n', 'third_vid_hd']);

  // Slide 1 matches even if DOM rendered lower-res candidate variant
  assert.equal(matchSlideIndexByTokens(['first_640_s', 'second_1080_n'], carousel.items), 0);
  // Slide 2 matches when slide 2 is visible
  assert.equal(matchSlideIndexByTokens(['second_1080_n'], carousel.items), 1);
  // Slide 3 video matches via poster token
  assert.equal(matchSlideIndexByTokens(['third_poster_n'], carousel.items), 2);
  // Falls back to 1-based img_index query param when tokens don't match
  assert.equal(matchSlideIndexByTokens(['unknown_tok'], carousel.items, 2), 1);
  // Defaults to slide 0 when nothing matches
  assert.equal(matchSlideIndexByTokens([], carousel.items, null), 0);
});

test('isExternalHostBusy tracks active and starting external hosts while allowing YouTube in parallel', async () => {
  await withMockChromeStore(async () => {
    trackStartingJobUrl(101, 'https://cdn-a.example.com/clip1.mp4');
    assert.equal(isExternalHostBusy('https://cdn-a.example.com/clip2.mp4'), true);
    assert.equal(isExternalHostBusy('https://cdn-b.example.com/clip2.mp4'), false);
    assert.equal(isExternalHostBusy('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
    untrackStartingJobUrl(101);
    assert.equal(isExternalHostBusy('https://cdn-a.example.com/clip2.mp4'), false);
  });
});

test('startNativeDownload and startToolUpdate handle synchronous connectNative errors cleanly', async () => {
  await withMockChromeStore(async () => {
    globalThis.chrome.runtime.connectNative = () => {
      throw new Error('Native host not registered');
    };

    startNativeDownload(
      { action: 'download', url: 'https://example.com/v.mp4', format: 'mp4', quality: '1080p' },
      null,
      null,
      true,
      1,
      { id: 'job_1', title: 'Test' },
      false
    );
    assert.equal(store.activeJobs.size, 0);
    assert.equal(store.downloadState.isDownloading, false);
    assert.match(store.downloadState.status, /Native host not registered/);

    startToolUpdate('yt-dlp');
    assert.equal(store.downloadState.isUpdating, false);
    assert.equal(store.updatePort, null);
    assert.match(store.downloadState.toolUpdateStatus, /Native host not registered/);
  });
});

test('dismissCompletion clears a finished download but keeps failures and running jobs', async () => {
  const savedState = store.downloadState;
  const savedChrome = globalThis.chrome;
  const savedInit = store.initPromise;
  const savedJobs = store.activeJobs;
  globalThis.chrome = {
    runtime: { sendMessage: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} }
  };
  store.initPromise = Promise.resolve();
  store.activeJobs = new Map();
  store.startingCount = 0;
  try {
    const done = { ...DEFAULT_STATE, isComplete: true, status: 'Download complete!', percentage: 100 };

    store.downloadState = { ...done, downloadDir: 'D:\\Videos' };
    await dismissCompletion();
    assert.equal(store.downloadState.isComplete, false);
    assert.equal(store.downloadState.status, 'Ready');
    assert.equal(store.downloadState.downloadDir, 'D:\\Videos');

    store.downloadState = { ...done, canRetry: true, status: 'Queue finished: 1 completed, 1 failed' };
    await dismissCompletion();
    assert.equal(store.downloadState.isComplete, false);
    assert.equal(store.downloadState.canRetry, true);
    assert.equal(store.downloadState.status, 'Queue finished: 1 completed, 1 failed');

    store.downloadState = { ...DEFAULT_STATE, isDownloading: true, status: 'Downloading...' };
    await dismissCompletion();
    assert.equal(store.downloadState.status, 'Downloading...');
  } finally {
    clearTimeout(store.progressBroadcastTimer);
    store.downloadState = savedState;
    store.initPromise = savedInit;
    store.activeJobs = savedJobs;
    globalThis.chrome = savedChrome;
  }
});

test('app update notice compares versions, checks once a day, and can be dismissed', async () => {
  assert.equal(isNewerVersion('v1.10', '1.9'), true);
  assert.equal(isNewerVersion('v1.2.0', '1.2'), false);
  assert.equal(isNewerVersion('1.1.1', '1.2'), false);
  assert.equal(isNewerVersion('nightly', '1.2'), false);

  const savedChrome = globalThis.chrome;
  const data = {};
  let calls = 0;
  let tag = 'v1.3';
  const fetchFn = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ tag_name: tag }) };
  };
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: '1.2' }) },
    storage: { local: { get: async () => ({ ...data }), set: async (v) => Object.assign(data, v) } }
  };
  try {
    const day = 24 * 60 * 60 * 1000;
    const now = 10 * day;
    assert.equal(await getAvailableAppUpdate({ now, fetchFn }), '1.3');
    assert.equal(await getAvailableAppUpdate({ now: now + 1000, fetchFn }), '1.3');
    assert.equal(calls, 1);

    await dismissAppUpdate('1.3');
    assert.equal(await getAvailableAppUpdate({ now: now + 2000, fetchFn }), null);

    tag = 'v1.4';
    assert.equal(await getAvailableAppUpdate({ now: now + day, fetchFn }), '1.4');
    assert.equal(calls, 2);

    const offline = async () => { throw new Error('offline'); };
    assert.equal(await getAvailableAppUpdate({ now: now + 3 * day, fetchFn: offline }), '1.4');
  } finally {
    globalThis.chrome = savedChrome;
  }
});
