import { YOUTUBE_DOMAINS } from '../shared/sitesMeta.js';
export { YOUTUBE_DOMAINS };

export const NATIVE_HOST_NAME = "com.webdwnldr.host";

export const MP4_QUALITIES = ['4k', '1080p', '720p'];
export const MP3_QUALITIES = ['320kbps', '256kbps', '192kbps'];
export const AUDIO_FORMATS = ['mp3', 'original', 'flac', 'wav'];
export const SPONSORBLOCK_CATEGORIES = ['sponsor', 'intro', 'outro', 'selfpromo', 'interaction'];
export const CONCURRENT_FRAGMENT_OPTIONS = ['auto', 1, 2, 4, 8];
export const MAX_CONCURRENT_DOWNLOAD_OPTIONS = [1, 2, 3];
export const AUTO_UPDATE_ALARM_NAME = 'ytdlp_auto_update';
export const AUTO_UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const COMPLETION_DISMISS_MS = 10 * 1000;
export const DOMAIN_PROFILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TRANSIENT_URL_PARAMS = new Set([
  't', 'time', 'start', 'time_continue', 'fbclid', 'gclid', 'ref', 'si', 'feature', 'autoplay'
]);

export const DEFAULT_STATE = {
  isDownloading: false,
  isComplete: false,
  isUpdating: false,
  updatingTool: '',
  toolUpdateStatus: '',
  canRetry: false,
  canResume: false,
  needsTokenRefresh: false,
  status: "Ready",
  percentage: 0,
  speed: '',
  eta: '',
  workers: null,
  stalled: false,
  fragProgress: '',
  skippedFragments: 0,
  downloadedFilePath: null,
  originTabId: null,
  activeJob: null,
  activeJobs: [],
  pausedJobs: [],
  playlistProgress: null,
  isLiveRecording: false,
  liveElapsed: '',
  liveSize: '',
  enableLiveOptions: false,
  liveFromStart: false,
  liveDuration: '',
  queue: [],
  domainProfilesCount: 0,
  format: 'mp4',
  audioFormat: 'mp3',
  quality: '1080p',
  mp4Quality: '1080p',
  mp3Quality: '320kbps',
  includeSubtitles: false,
  subtitleLangs: 'en',
  embedSubtitles: false,
  downloadPlaylist: false,
  skipSponsors: false,
  sponsorBlockCategories: ['sponsor'],
  embedChapters: false,
  preferH264: false,
  downloadDir: '',
  autoFillUrl: true,
  useBrowserCookies: true,
  useYouTubeCookies: false,
  forceIpv4: false,
  desktopNotifications: true,
  concurrentFragments: 'auto',
  maxConcurrentDownloads: 1,
  autoUpdateYtDlp: false,
  defaultExactCut: false,
  enableCropping: false,
  exactCut: false,
  cropStart: '',
  cropEnd: ''
};

export const MAX_LOG_ENTRIES = 2000;
export const PERSISTED_LOG_ENTRIES = 400;
export const MAX_STREAMS_PER_TAB = 15;
export const MAX_QUEUE_LENGTH = 50;
export const SNIFF_RESOURCE_TYPES = new Set(['media', 'xmlhttprequest', 'other', 'object', 'sub_frame']);
export const PREVIEW_POPUP_DNR_RULE_ID = 7001;
export const PREVIEW_WINDOW_DNR_RULE_ID = 7002;
export const INSPECT_DNR_RULE_BASE = 7100;
export const PROGRESS_BROADCAST_INTERVAL_MS = 200;

export const RELATED_COOKIE_DOMAINS = {
  'youtube.com': ['youtube.com', 'google.com'],
  'youtu.be': ['youtube.com', 'google.com'],
  'reddit.com': ['reddit.com', 'redd.it'],
  'redd.it': ['reddit.com', 'redd.it'],
  'x.com': ['x.com', 'twitter.com'],
  'twitter.com': ['x.com', 'twitter.com'],
  'instagram.com': ['instagram.com'],
  'instagr.am': ['instagram.com'],
  'tiktok.com': ['tiktok.com'],
  'twitch.tv': ['twitch.tv'],
  'vimeo.com': ['vimeo.com']
};

export const MULTI_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk',
  'com.tr', 'org.tr', 'edu.tr',
  'com.au', 'net.au',
  'co.jp', 'com.br', 'co.kr', 'com.mx', 'co.in'
]);
