import { parseInstagramPostUrl, parseInstagramStoryUrl } from './instagramMeta.js';

export const YOUTUBE_DOMAINS = ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com', 'ggpht.com'];

export const matchesDomainSuffix = (host, domain) => host === domain || host.endsWith('.' + domain);

export const isYouTubeDomain = (url) => {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return YOUTUBE_DOMAINS.some((domain) => matchesDomainSuffix(host, domain));
  } catch {
    return false;
  }
};

export const isYouTubePageUrl = (url) => {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return matchesDomainSuffix(host, 'youtube.com') || host === 'youtu.be';
  } catch {
    return false;
  }
};

export const isSupportedYouTubeUrl = (url) => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;
    if (host === 'youtu.be') {
      return path.length > 1;
    }
    if (
      host === 'www.youtube.com' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com'
    ) {
      return (
        (path === '/watch' && parsed.searchParams.has('v')) ||
        path.startsWith('/shorts/') ||
        path.startsWith('/live/') ||
        path.startsWith('/embed/') ||
        (path === '/playlist' && parsed.searchParams.has('list'))
      );
    }
    return false;
  } catch {
    return false;
  }
};

export const getNativeYtDlpSiteInfo = (urlStr) => {
  const empty = { isNativeSite: false, siteName: '', isAutoFillable: false };
  if (!urlStr) return empty;

  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return empty;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return empty;
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || '';

  if (host === 'youtu.be') {
    return { isNativeSite: true, siteName: 'YouTube', isAutoFillable: path.length > 1 };
  }
  if (matchesDomainSuffix(host, 'youtube.com')) {
    const isAuto = Boolean(
      (path === '/watch' && parsed.searchParams.has('v')) ||
      /^\/(shorts|live|embed)\//i.test(path) ||
      (path === '/playlist' && parsed.searchParams.has('list'))
    );
    return { isNativeSite: true, siteName: 'YouTube', isAutoFillable: isAuto };
  }
  if (matchesDomainSuffix(host, 'reddit.com') || matchesDomainSuffix(host, 'redd.it')) {
    const isAuto = host === 'v.redd.it' || /(\/comments\/|\/s\/)/i.test(path);
    return { isNativeSite: true, siteName: 'Reddit', isAutoFillable: isAuto };
  }
  if (matchesDomainSuffix(host, 'x.com') || matchesDomainSuffix(host, 'twitter.com')) {
    return {
      isNativeSite: true,
      siteName: 'X',
      isAutoFillable: /\/status\/\d+|\/i\/(broadcasts|spaces)\//i.test(path)
    };
  }
  if (matchesDomainSuffix(host, 'instagram.com')) {
    return {
      isNativeSite: true,
      siteName: 'Instagram',
      isAutoFillable: Boolean(parseInstagramPostUrl(urlStr) || parseInstagramStoryUrl(urlStr))
    };
  }
  if (matchesDomainSuffix(host, 'tiktok.com')) {
    return {
      isNativeSite: true,
      siteName: 'TikTok',
      isAutoFillable: /\/video\/\d+/i.test(path)
    };
  }
  if (matchesDomainSuffix(host, 'twitch.tv')) {
    return {
      isNativeSite: true,
      siteName: 'Twitch',
      isAutoFillable: host === 'clips.twitch.tv' || /\/(videos|clip)\//i.test(path)
    };
  }
  if (matchesDomainSuffix(host, 'vimeo.com')) {
    return {
      isNativeSite: true,
      siteName: 'Vimeo',
      isAutoFillable: /\/\d+/.test(path)
    };
  }
  if (matchesDomainSuffix(host, 'dailymotion.com') || host === 'dai.ly') {
    return {
      isNativeSite: true,
      siteName: 'Dailymotion',
      isAutoFillable: host === 'dai.ly' || /\/video\//i.test(path)
    };
  }
  if (matchesDomainSuffix(host, 'bilibili.com')) {
    return {
      isNativeSite: true,
      siteName: 'Bilibili',
      isAutoFillable: /\/video\//i.test(path)
    };
  }
  if (matchesDomainSuffix(host, 'facebook.com') || host === 'fb.watch') {
    return {
      isNativeSite: true,
      siteName: 'Facebook',
      isAutoFillable: host === 'fb.watch' || /\/(watch|reel|videos)\b/i.test(path)
    };
  }
  if (matchesDomainSuffix(host, 'soundcloud.com')) {
    return {
      isNativeSite: true,
      siteName: 'SoundCloud',
      isAutoFillable: path.split('/').filter(Boolean).length >= 2
    };
  }
  if (matchesDomainSuffix(host, 'kick.com')) {
    return {
      isNativeSite: true,
      siteName: 'Kick',
      isAutoFillable: /\/(video|clips)\//i.test(path)
    };
  }

  return empty;
};

export const detectNativeSiteLabel = (urlStr) => getNativeYtDlpSiteInfo(urlStr).siteName;
