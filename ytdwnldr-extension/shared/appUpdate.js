// Tells the user when a newer WEBDWNLDR release is on GitHub. Nothing is downloaded or installed.
export const RELEASES_URL = 'https://github.com/wxyxen/webdwnldr/releases/latest';
const LATEST_RELEASE_API = 'https://api.github.com/repos/wxyxen/webdwnldr/releases/latest';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const parseVersion = (value) => {
  const match = /^v?(\d+(?:\.\d+){0,3})$/.exec(String(value ?? '').trim());
  return match ? match[1] : null;
};

export const isNewerVersion = (candidate, current) => {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
};

// Returns the newer version number, or null. Asks GitHub at most once a day.
export const getAvailableAppUpdate = async ({ now = Date.now(), fetchFn = fetch } = {}) => {
  const { appUpdate = {} } = await chrome.storage.local.get('appUpdate');
  let info = appUpdate;
  const age = now - (Number(info.checkedAt) || 0);
  if (age < 0 || age >= CHECK_INTERVAL_MS) {
    let latest = info.latest || null;
    try {
      const res = await fetchFn(LATEST_RELEASE_API, { credentials: 'omit', signal: AbortSignal.timeout(10000) });
      if (res.ok) latest = parseVersion((await res.json())?.tag_name) || latest;
    } catch {}
    info = { ...info, latest, checkedAt: now };
    await chrome.storage.local.set({ appUpdate: info });
  }
  const current = chrome.runtime.getManifest().version;
  return isNewerVersion(info.latest, current) && info.latest !== info.dismissed ? info.latest : null;
};

export const dismissAppUpdate = async (version) => {
  const { appUpdate = {} } = await chrome.storage.local.get('appUpdate');
  await chrome.storage.local.set({ appUpdate: { ...appUpdate, dismissed: version } });
};
