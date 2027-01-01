import { RELATED_COOKIE_DOMAINS, MULTI_PART_TLDS } from './constants.js';
import { isYouTubeDomain } from './sites.js';
import { store } from './store.js';

export const removeScopedHeaderRule = async (ruleId) => {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch {}
};

export const applyScopedHeaderRule = async (ruleId, headers = {}, targetUrl = null, priority = 1) => {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  const requestHeaders = [];
  if (headers?.Referer) {
    requestHeaders.push({ header: 'Referer', operation: 'set', value: String(headers.Referer) });
  }
  if (headers?.Origin) {
    requestHeaders.push({ header: 'Origin', operation: 'set', value: String(headers.Origin) });
  } else {
    requestHeaders.push({ header: 'Origin', operation: 'remove' });
  }
  if (requestHeaders.length === 0) {
    await removeScopedHeaderRule(ruleId);
    return;
  }

  const condition = {
    initiatorDomains: [chrome.runtime.id],
    resourceTypes: ['xmlhttprequest', 'media', 'other']
  };
  if (targetUrl) {
    try {
      const regDomains = getRegistrableCookieDomains(targetUrl);
      const parsedHost = new URL(targetUrl).hostname.toLowerCase();
      const domainScope = regDomains[0] || parsedHost;
      if (domainScope) condition.requestDomains = [domainScope];
    } catch {}
  }

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority,
          action: { type: 'modifyHeaders', requestHeaders },
          condition
        }
      ]
    });
  } catch {}
};

export const getRegistrableCookieDomains = (urlStr) => {
  if (!urlStr) return [];
  let host = '';
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return [];
  }
  if (!host) return [];

  let rootDomain = host;
  const isIp = /^[\d.]+$/.test(host) || host.includes(':');
  if (!isIp && host.includes('.')) {
    const parts = host.split('.').filter(Boolean);
    if (parts.length >= 2) {
      const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
      if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
        rootDomain = `${parts[parts.length - 3]}.${lastTwo}`;
      } else {
        rootDomain = lastTwo;
      }
    }
  }

  const domains = [rootDomain];
  const extra = RELATED_COOKIE_DOMAINS[rootDomain];
  if (Array.isArray(extra)) {
    for (const d of extra) {
      if (!domains.includes(d)) domains.push(d);
    }
  }
  return domains;
};

export const formatCookiesNetscape = (cookies) => {
  if (!Array.isArray(cookies) || cookies.length === 0) return '';
  const sanitizeField = (val) => String(val ?? '').replace(/[\r\n\t]/g, '');
  const seen = new Set();
  const rows = [];

  for (const c of cookies) {
    if (!c) continue;
    const rawDomain = sanitizeField(c.domain).trim();
    const name = sanitizeField(c.name);
    if (!rawDomain || !name) continue;

    const cleanDomain = rawDomain.replace(/^\.+/, '');
    if (!cleanDomain) continue;

    const isHostOnly = c.hostOnly !== undefined ? Boolean(c.hostOnly) : !rawDomain.startsWith('.');
    const domainField = isHostOnly ? cleanDomain : `.${cleanDomain}`;
    const includeSub = isHostOnly ? 'FALSE' : 'TRUE';
    const pathField = sanitizeField(c.path).trim() || '/';
    const secureField = c.secure ? 'TRUE' : 'FALSE';
    const expField = (c.session || !Number.isFinite(c.expirationDate))
      ? '0'
      : String(Math.max(0, Math.floor(c.expirationDate)));
    const value = sanitizeField(c.value);

    const dedupKey = `${domainField}|${pathField}|${name}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    rows.push(`${domainField}\t${includeSub}\t${pathField}\t${secureField}\t${expField}\t${name}\t${value}`);
    if (rows.length >= 250) break;
  }

  if (rows.length === 0) return '';
  return `# Netscape HTTP Cookie File\n${rows.join('\n')}\n`;
};

const getCookieStoreOpt = async (sourceTabId) => {
  if (typeof sourceTabId === 'number' && chrome.cookies?.getAllCookieStores) {
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      const matchedStore = Array.isArray(stores)
        ? stores.find((st) => Array.isArray(st.tabIds) && st.tabIds.includes(sourceTabId))
        : null;
      if (matchedStore?.id) {
        return { storeId: matchedStore.id };
      }
    } catch {}
  }
  return {};
};

export const collectNetscapeCookiesForUrl = async (urlStr, sourceTabId = null) => {
  if (!chrome.cookies?.getAll || !urlStr) return '';

  const storeOpt = await getCookieStoreOpt(sourceTabId);
  const queries = [
    chrome.cookies.getAll({ url: urlStr, ...storeOpt }).catch(() => []),
    ...getRegistrableCookieDomains(urlStr).map((domain) =>
      chrome.cookies.getAll({ domain, ...storeOpt }).catch(() => [])
    )
  ];

  const batches = await Promise.all(queries);
  const merged = [];
  for (const batch of batches) {
    if (Array.isArray(batch)) merged.push(...batch);
  }

  return formatCookiesNetscape(merged);
};

export const buildEffectiveHeaders = async (stream, sourceTabId = null) => {
  const out = {};
  const captured = stream?.headers || {};
  if (captured.Referer) out.Referer = captured.Referer;
  if (captured.Origin) out.Origin = captured.Origin;
  if (captured['User-Agent']) out['User-Agent'] = captured['User-Agent'];

  if (captured.Cookie) {
    out.Cookie = captured.Cookie;
  } else if (chrome.cookies?.getAll && stream?.url) {
    try {
      const storeOpt = await getCookieStoreOpt(sourceTabId);
      const cookies = await chrome.cookies.getAll({ url: stream.url, ...storeOpt });
      if (Array.isArray(cookies) && cookies.length > 0) {
        out.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }
    } catch {}
  }

  return out;
};

export const prepareCookiesForPayload = async (payload, sourceTabId) => {
  const useCookies = payload.useBrowserCookies !== undefined
    ? Boolean(payload.useBrowserCookies)
    : (store.downloadState.useBrowserCookies !== false);
  const useYtCookies = payload.useYouTubeCookies !== undefined
    ? Boolean(payload.useYouTubeCookies)
    : Boolean(store.downloadState.useYouTubeCookies);
  const allowCookiesForUrl = useCookies && (!isYouTubeDomain(payload.url) || useYtCookies);
  if (allowCookiesForUrl && !payload.cookiesTxt) {
    const cookiesTxt = await collectNetscapeCookiesForUrl(payload.url, sourceTabId);
    if (cookiesTxt) {
      payload.cookiesTxt = cookiesTxt;
    }
  } else if (!allowCookiesForUrl && payload.cookiesTxt) {
    delete payload.cookiesTxt;
  }
};
