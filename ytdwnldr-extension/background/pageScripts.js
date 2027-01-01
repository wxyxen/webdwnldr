// Functions injected via chrome.scripting.executeScript MUST stay self-contained
// with zero references to module-level variables or imports.

export const pickBestFrameResult = (frameResults) => {
  const valid = (Array.isArray(frameResults) ? frameResults : [])
    .map((r) => r?.result)
    .filter(Boolean);
  const successes = valid.filter((res) => !res.error);
  if (successes.length > 0) {
    successes.sort((a, b) => (b._score || 0) - (a._score || 0));
    const best = { ...successes[0] };
    delete best._score;
    return best;
  }
  const protectedErr = valid.find((res) => String(res.error || '').toLowerCase().includes('protected'));
  if (protectedErr) return { error: protectedErr.error };
  return valid[0] || { error: 'No active video found on current tab' };
};

export function detectVideoPresence() {
  const videos = Array.from(document.querySelectorAll('video')).filter(
    (v) => v.readyState >= 1 && (v.videoWidth > 0 || v.duration > 0)
  );
  return { hasVideo: videos.length > 0 };
}

// Injected into the active tab to capture the playing video frame
export function captureVideoFrame(outputMime = 'image/jpeg') {
  const videos = Array.from(document.querySelectorAll('video')).filter(
    (v) => v.videoWidth > 0 && v.videoHeight > 0 && v.readyState >= 2
  );

  if (videos.length === 0) {
    return { error: 'No active video found on current tab' };
  }

  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;

  let bestVideo = null;
  let bestScore = -1;

  for (const v of videos) {
    const style = window.getComputedStyle ? window.getComputedStyle(v) : null;
    if (style && (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0)) {
      continue;
    }
    const rect = v.getBoundingClientRect();
    const visibleW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const visibleH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const area = visibleW * visibleH;
    const isVisible = area > 0;
    const isPlaying = !v.paused && !v.ended;
    const isPrimaryYouTubeVideo = Boolean(
      v.classList?.contains('html5-main-video') &&
      v.closest('#movie_player, #shorts-player, #c4-player')
    );

    let score = 0;
    if (isVisible) score += 1e9;
    if (isPrimaryYouTubeVideo && isVisible && area >= 40000) score += 5e8;
    // Only let playback status break ties among substantial players, not tiny hover previews
    if (isPlaying && (!isVisible || area >= 90000)) score += 1e7;
    else if (isPlaying) score += 1e4;
    score += area;

    if (score > bestScore) {
      bestScore = score;
      bestVideo = v;
    }
  }

  if (!bestVideo) {
    bestVideo = videos[0];
  }

  const canvas = document.createElement('canvas');
  canvas.width = bestVideo.videoWidth;
  canvas.height = bestVideo.videoHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { error: 'Could not initialize canvas for screenshot capture' };
  }
  let imageData;
  try {
    ctx.drawImage(bestVideo, 0, 0, canvas.width, canvas.height);
    imageData = outputMime === 'image/png'
      ? canvas.toDataURL('image/png')
      : canvas.toDataURL('image/jpeg', 0.95);
  } catch (err) {
    return { error: 'Cannot capture frame from protected video' };
  }

  const titleElement =
    document.querySelector('ytd-watch-metadata h1 yt-formatted-string') ||
    document.querySelector('#title h1 yt-formatted-string') ||
    document.querySelector('yt-shorts-video-title-view-model h2') ||
    document.querySelector('ytd-reel-video-renderer[is-active] h2.title') ||
    document.querySelector('ytd-reel-video-renderer[is-active] h2') ||
    document.querySelector('h1.ytd-video-primary-info-renderer');

  let title = titleElement ? titleElement.textContent.trim() : '';
  if (!title) {
    title = document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, '').trim();
  }
  if (!title) {
    title = 'YouTube Video';
  }

  const currentTime = Math.floor(bestVideo.currentTime);
  const hours = Math.floor(currentTime / 3600);
  const minutes = Math.floor((currentTime % 3600) / 60);
  const seconds = currentTime % 60;

  let timestamp = '';
  if (hours > 0) {
    timestamp = `${hours}-${String(minutes).padStart(2, '0')}-${String(seconds).padStart(2, '0')}`;
  } else {
    timestamp = `${minutes}-${String(seconds).padStart(2, '0')}`;
  }

  return {
    imageData,
    timestamp,
    title,
    _score: bestScore
  };
}

// Injected into the active tab to read the current playback timestamp
export function getCurrentVideoTime() {
  const videos = Array.from(document.querySelectorAll('video')).filter(
    (v) => v.readyState >= 1
  );

  if (videos.length === 0) {
    return { error: 'No active video found on current tab' };
  }

  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;

  let bestVideo = null;
  let bestScore = -1;

  for (const v of videos) {
    const style = window.getComputedStyle ? window.getComputedStyle(v) : null;
    if (style && (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0)) {
      continue;
    }
    const rect = v.getBoundingClientRect();
    const visibleW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const visibleH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const area = visibleW * visibleH;
    const isVisible = area > 0;
    const isPlaying = !v.paused && !v.ended;
    const isPrimaryYouTubeVideo = Boolean(
      v.classList?.contains('html5-main-video') &&
      v.closest('#movie_player, #shorts-player, #c4-player')
    );

    let score = 0;
    if (v.videoWidth > 0 && v.videoHeight > 0) score += 1e10;
    if (isVisible) score += 1e9;
    if (isPrimaryYouTubeVideo && isVisible && area >= 40000) score += 5e8;
    if (isPlaying && (!isVisible || area >= 90000)) score += 1e7;
    else if (isPlaying) score += 1e4;
    score += area;

    if (score > bestScore) {
      bestScore = score;
      bestVideo = v;
    }
  }

  if (!bestVideo) {
    bestVideo = videos[0];
  }

  const totalSeconds = Math.max(0, Math.floor(bestVideo.currentTime));
  const rawDuration = Number(bestVideo.duration);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.floor(rawDuration) : null;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const formatted = hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;

  return {
    time: formatted,
    seconds: totalSeconds,
    duration: durationSec,
    _score: bestScore
  };
}
