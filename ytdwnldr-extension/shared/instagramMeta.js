const INSTAGRAM_SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const INSTAGRAM_RESERVED_PREFIX_SEGMENTS = new Set([
  'share',
  'stories',
  'explore',
  'direct',
  'accounts',
  'reels',
  'reel',
  'p',
  'tv',
  'api',
  'graphql',
  'static',
  'about',
  'legal',
  'developer',
  'developers'
]);

const INSTAGRAM_RESERVED_SHORTCODES = new Set([
  'audio',
  'videos',
  'video',
  'effect',
  'effects',
  'music',
  'recent',
  'popular',
  'trending',
  'saved',
  'tagged',
  'create',
  'edit',
  'share',
  'explore',
  'feed',
  'stories',
  'highlights',
  'reels',
  'reel',
  'p',
  'tv'
]);

export const parseInstagramPostUrl = (urlStr) => {
  if (!urlStr || typeof urlStr !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) {
    return null;
  }
  const match = parsed.pathname.match(/^\/(?:([^/]+)\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/i);
  if (!match) return null;
  const prefix = (match[1] || '').toLowerCase();
  if (prefix && INSTAGRAM_RESERVED_PREFIX_SEGMENTS.has(prefix)) {
    return null;
  }
  const kind = match[2].toLowerCase();
  const shortcode = match[3];
  if (!shortcode || INSTAGRAM_RESERVED_SHORTCODES.has(shortcode.toLowerCase())) {
    return null;
  }
  return { shortcode, kind };
};

export const parseInstagramStoryUrl = (urlStr) => {
  if (!urlStr || typeof urlStr !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) {
    return null;
  }
  const match = parsed.pathname.match(/^\/stories\/([^/?#]+)(?:\/(\d+))?(?:\/|$)/i);
  if (!match || !match[1]) return null;
  const username = match[1];
  const storyId = match[2] || '';
  const isHighlight = username.toLowerCase() === 'highlights';
  return { username, storyId, isHighlight };
};

export const shortcodeToMediaId = (shortcode) => {
  if (!shortcode || typeof shortcode !== 'string') return '';
  let code = shortcode.trim();
  if (code.length > 28) {
    code = code.slice(0, -28);
  }
  if (!code) return '';
  let id = 0n;
  for (let i = 0; i < code.length; i += 1) {
    const idx = INSTAGRAM_SHORTCODE_ALPHABET.indexOf(code[i]);
    if (idx < 0) return '';
    id = id * 64n + BigInt(idx);
  }
  return id.toString();
};

export const extractMediaTokenFromUrl = (urlStr) => {
  if (!urlStr || typeof urlStr !== 'string') return '';
  try {
    const parsed = new URL(urlStr.trim());
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length === 0) return '';
    const last = decodeURIComponent(segs[segs.length - 1]);
    return last.replace(/\.[A-Za-z0-9]{2,5}$/, '');
  } catch {
    return '';
  }
};

const isValidHttpUrl = (urlStr) => {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const parsed = new URL(urlStr.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

export const pickBestCandidateUrl = (candidates) => {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  let best = null;
  let bestScore = -1;
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object' || !isValidHttpUrl(cand.url)) continue;
    const w = Number(cand.width) || 0;
    const h = Number(cand.height) || 0;
    const score = w * h;
    if (!best || score > bestScore) {
      best = {
        url: cand.url.trim(),
        width: w > 0 ? w : null,
        height: h > 0 ? h : null
      };
      bestScore = score;
    }
  }
  return best;
};

const collectUniqueTokens = (urls) => {
  const out = [];
  const seen = new Set();
  for (const u of urls) {
    const tok = extractMediaTokenFromUrl(u);
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
};

const normalizeRestMediaItem = (node) => {
  if (!node || typeof node !== 'object') return null;
  const videoVersions = Array.isArray(node.video_versions) ? node.video_versions : [];
  const imageCandidates = Array.isArray(node.image_versions2?.candidates) ? node.image_versions2.candidates : [];
  const isVideo = node.media_type === 2 || videoVersions.length > 0;
  const allImgUrls = imageCandidates.map((c) => c?.url).filter(Boolean);
  const allVidUrls = videoVersions.map((v) => v?.url).filter(Boolean);

  if (isVideo && videoVersions.length > 0) {
    const bestVid = pickBestCandidateUrl(videoVersions);
    if (bestVid) {
      const matchTokens = collectUniqueTokens([...allImgUrls, bestVid.url, ...allVidUrls]);
      return {
        kind: 'video',
        url: bestVid.url,
        matchToken: matchTokens[0] || '',
        matchTokens,
        width: bestVid.width,
        height: bestVid.height
      };
    }
  }

  const bestImg = pickBestCandidateUrl(imageCandidates);
  if (bestImg) {
    const matchTokens = collectUniqueTokens([bestImg.url, ...allImgUrls]);
    return {
      kind: 'image',
      url: bestImg.url,
      matchToken: matchTokens[0] || '',
      matchTokens,
      width: bestImg.width,
      height: bestImg.height
    };
  }
  return null;
};

const normalizeGraphqlMediaNode = (node) => {
  if (!node || typeof node !== 'object') return null;
  const isVideo = Boolean(node.is_video || (typeof node.video_url === 'string' && isValidHttpUrl(node.video_url)));
  const resUrls = Array.isArray(node.display_resources) ? node.display_resources.map((r) => r?.src).filter(Boolean) : [];
  if (isVideo && isValidHttpUrl(node.video_url)) {
    const dims = node.dimensions || {};
    const matchTokens = collectUniqueTokens([node.display_url, ...resUrls, node.video_url]);
    return {
      kind: 'video',
      url: node.video_url.trim(),
      matchToken: matchTokens[0] || '',
      matchTokens,
      width: Number(dims.width) || null,
      height: Number(dims.height) || null
    };
  }

  const resources = Array.isArray(node.display_resources)
    ? node.display_resources.map((r) => ({ url: r?.src, width: r?.config_width, height: r?.config_height }))
    : [];
  if (isValidHttpUrl(node.display_url)) {
    resources.push({
      url: node.display_url,
      width: node.dimensions?.width,
      height: node.dimensions?.height
    });
  }
  const bestImg = pickBestCandidateUrl(resources);
  if (bestImg) {
    const matchTokens = collectUniqueTokens([bestImg.url, node.display_url, ...resUrls]);
    return {
      kind: 'image',
      url: bestImg.url,
      matchToken: matchTokens[0] || '',
      matchTokens,
      width: bestImg.width,
      height: bestImg.height
    };
  }
  return null;
};

const extractFromMediaRoot = (root, fallbackShortcode = '') => {
  if (!root || typeof root !== 'object') return null;
  const shortcode = String(root.code || root.shortcode || fallbackShortcode || '').trim();
  const username = String(root.user?.username || root.owner?.username || '').trim();
  const rawItems = [];

  if (Array.isArray(root.carousel_media) && root.carousel_media.length > 0) {
    for (const slide of root.carousel_media) {
      const normalized = normalizeRestMediaItem(slide);
      if (normalized) rawItems.push(normalized);
    }
  } else if (Array.isArray(root.edge_sidecar_to_children?.edges) && root.edge_sidecar_to_children.edges.length > 0) {
    for (const edge of root.edge_sidecar_to_children.edges) {
      const normalized = normalizeGraphqlMediaNode(edge?.node);
      if (normalized) rawItems.push(normalized);
    }
  } else {
    const single = normalizeRestMediaItem(root) || normalizeGraphqlMediaNode(root);
    if (single) rawItems.push(single);
  }

  if (rawItems.length === 0) return null;
  return {
    shortcode,
    username,
    items: rawItems.map((item, idx) => {
      const fallbackTok = extractMediaTokenFromUrl(item.url);
      const matchTokens = Array.isArray(item.matchTokens) && item.matchTokens.length > 0
        ? item.matchTokens
        : (fallbackTok ? [fallbackTok] : []);
      return {
        index: idx,
        kind: item.kind,
        url: item.url,
        matchToken: item.matchToken || matchTokens[0] || '',
        matchTokens,
        width: item.width ?? null,
        height: item.height ?? null
      };
    })
  };
};

const findMediaRootInObject = (obj) => {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj.items) && obj.items[0] && typeof obj.items[0] === 'object') {
    return obj.items[0];
  }
  if (obj.data?.xdt_api__v1__media__shortcode__web_info?.items?.[0]) {
    return obj.data.xdt_api__v1__media__shortcode__web_info.items[0];
  }
  if (obj.data?.xdt_shortcode_media && typeof obj.data.xdt_shortcode_media === 'object') {
    return obj.data.xdt_shortcode_media;
  }
  if (obj.graphql?.shortcode_media && typeof obj.graphql.shortcode_media === 'object') {
    return obj.graphql.shortcode_media;
  }
  if (obj.xdt_shortcode_media && typeof obj.xdt_shortcode_media === 'object') {
    return obj.xdt_shortcode_media;
  }
  return null;
};

const extractFromHtmlSjs = (htmlText, shortcode = '') => {
  if (!htmlText || typeof htmlText !== 'string') return null;
  const sjsRe = /<script\b[^>]*\bdata-sjs[^>]*>\s*(\{[\s\S]*?\})\s*<\/script>/gi;
  let match;
  while ((match = sjsRe.exec(htmlText)) !== null) {
    let parsed;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const stack = [parsed];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (!Array.isArray(node)) {
        const directKeys = ['xdt_api__v1__media__shortcode__web_info', 'xdt_shortcode_media', 'xig_polaris_media'];
        for (const k of directKeys) {
          const val = node[k];
          if (val && typeof val === 'object') {
            const candidateRoot = Array.isArray(val.items) ? val.items[0] : (val.if_not_gated_logged_out || val);
            const extracted = extractFromMediaRoot(candidateRoot, shortcode);
            if (extracted) return extracted;
          }
        }
        for (const val of Object.values(node)) {
          if (val && typeof val === 'object') stack.push(val);
        }
      } else {
        for (const item of node) {
          if (item && typeof item === 'object') stack.push(item);
        }
      }
    }
  }
  return null;
};

export const extractInstagramPostMedia = ({
  shortcode = '',
  apiJson = null,
  htmlText = '',
  domFallbackItems = []
} = {}) => {
  const cleanShortcode = String(shortcode || '').trim();

  // Tier 1: API JSON
  if (apiJson && typeof apiJson === 'object') {
    const root = findMediaRootInObject(apiJson);
    const extracted = extractFromMediaRoot(root, cleanShortcode);
    if (extracted) return extracted;
  }

  // Tier 2: Embedded <script data-sjs> HTML JSON
  const htmlExtracted = extractFromHtmlSjs(htmlText, cleanShortcode);
  if (htmlExtracted) return htmlExtracted;

  // Tier 3: DOM fallback (non-blob http/https items)
  const fallbackList = [];
  const seen = new Set();
  for (const raw of Array.isArray(domFallbackItems) ? domFallbackItems : []) {
    if (!raw || !isValidHttpUrl(raw.url)) continue;
    const cleanUrl = raw.url.trim();
    if (seen.has(cleanUrl)) continue;
    seen.add(cleanUrl);
    const matchTokens = collectUniqueTokens([raw.posterUrl, cleanUrl]);
    fallbackList.push({
      index: fallbackList.length,
      kind: raw.kind === 'video' ? 'video' : 'image',
      url: cleanUrl,
      matchToken: matchTokens[0] || '',
      matchTokens,
      width: Number(raw.width) || null,
      height: Number(raw.height) || null
    });
  }

  return {
    shortcode: cleanShortcode,
    username: '',
    items: fallbackList
  };
};

const sanitizeSegment = (raw, fallback) => {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t<>:"/\\|?*]+/g, '')
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return cleaned || fallback;
};

const collectReelsFromSjsHtml = (htmlText) => {
  const reels = [];
  if (!htmlText || typeof htmlText !== 'string') return reels;
  const sjsRe = /<script\b[^>]*\bdata-sjs[^>]*>\s*(\{[\s\S]*?\})\s*<\/script>/gi;
  let match;
  while ((match = sjsRe.exec(htmlText)) !== null) {
    let parsed;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const stack = [parsed];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (!Array.isArray(node)) {
        const rmWrap = node.xdt_api__v1__feed__reels_media;
        if (rmWrap && Array.isArray(rmWrap.reels_media)) {
          for (const r of rmWrap.reels_media) {
            if (r && typeof r === 'object') reels.push(r);
          }
        }
        const connWrap = node.xdt_api__v1__feed__reels_media__connection;
        if (connWrap && Array.isArray(connWrap.edges)) {
          for (const edge of connWrap.edges) {
            if (edge?.node && typeof edge.node === 'object') reels.push(edge.node);
          }
        }
        for (const val of Object.values(node)) {
          if (val && typeof val === 'object') stack.push(val);
        }
      } else {
        for (const item of node) {
          if (item && typeof item === 'object') stack.push(item);
        }
      }
    }
  }
  return reels;
};

const selectMatchingStoryReel = (reels, { username = '', storyId = '', isHighlight = false } = {}) => {
  const candidates = (Array.isArray(reels) ? reels : []).filter(
    (r) => r && typeof r === 'object' && Array.isArray(r.items) && r.items.length > 0
  );
  if (candidates.length === 0) return null;

  const targetStory = String(storyId || '').trim();
  const targetUser = String(username || '').trim().toLowerCase();

  if (isHighlight && targetStory) {
    const hlId = `highlight:${targetStory}`;
    const byHl = candidates.find((r) => String(r.id || '') === hlId || String(r.id || '') === targetStory);
    if (byHl) return byHl;
  }

  if (targetStory && !isHighlight) {
    const byItemPk = candidates.find((r) =>
      r.items.some((it) => it && String(it.pk || it.id || '').split('_')[0] === targetStory)
    );
    if (byItemPk) return byItemPk;
  }

  if (targetUser && !isHighlight) {
    const byUser = candidates.find(
      (r) => String(r.user?.username || '').trim().toLowerCase() === targetUser
    );
    if (byUser) return byUser;
  }

  return candidates[0];
};

export const extractInstagramStoryMedia = ({
  username = '',
  storyId = '',
  isHighlight = false,
  apiJson = null,
  gqlJson = null,
  htmlText = '',
  domFallbackItems = []
} = {}) => {
  const cleanUser = String(username || '').trim();
  const cleanStoryId = String(storyId || '').trim();
  const candidateReels = [];

  if (gqlJson && typeof gqlJson === 'object') {
    const rm = gqlJson.data?.xdt_api__v1__feed__reels_media?.reels_media;
    if (Array.isArray(rm)) {
      for (const r of rm) {
        if (r && typeof r === 'object') candidateReels.push(r);
      }
    }
    const edges = gqlJson.data?.xdt_api__v1__feed__reels_media__connection?.edges;
    if (Array.isArray(edges)) {
      for (const edge of edges) {
        if (edge?.node && typeof edge.node === 'object') candidateReels.push(edge.node);
      }
    }
  }

  if (htmlText) {
    candidateReels.push(...collectReelsFromSjsHtml(htmlText));
  }

  const matchedReel = selectMatchingStoryReel(candidateReels, {
    username: cleanUser,
    storyId: cleanStoryId,
    isHighlight: Boolean(isHighlight)
  });

  const normalizedItems = [];
  let resolvedUsername = isHighlight ? '' : cleanUser;

  if (matchedReel) {
    resolvedUsername = String(matchedReel.user?.username || resolvedUsername || '').trim();
    for (const rawItem of matchedReel.items) {
      const normalized = normalizeRestMediaItem(rawItem);
      if (!normalized) continue;
      const pk = String(rawItem?.pk || rawItem?.id || '').split('_')[0];
      const fallbackTok = extractMediaTokenFromUrl(normalized.url);
      const matchTokens = Array.isArray(normalized.matchTokens) && normalized.matchTokens.length > 0
        ? normalized.matchTokens
        : (fallbackTok ? [fallbackTok] : []);
      normalizedItems.push({
        index: normalizedItems.length,
        pk,
        kind: normalized.kind,
        url: normalized.url,
        matchToken: normalized.matchToken || matchTokens[0] || '',
        matchTokens,
        width: normalized.width ?? null,
        height: normalized.height ?? null
      });
    }
  } else if (apiJson && typeof apiJson === 'object') {
    const root = findMediaRootInObject(apiJson);
    if (root) {
      resolvedUsername = String(root.user?.username || root.owner?.username || resolvedUsername || '').trim();
      const single = normalizeRestMediaItem(root) || normalizeGraphqlMediaNode(root);
      if (single) {
        const pk = String(root.pk || root.id || cleanStoryId || '').split('_')[0];
        const fallbackTok = extractMediaTokenFromUrl(single.url);
        const matchTokens = Array.isArray(single.matchTokens) && single.matchTokens.length > 0
          ? single.matchTokens
          : (fallbackTok ? [fallbackTok] : []);
        normalizedItems.push({
          index: 0,
          pk,
          kind: single.kind,
          url: single.url,
          matchToken: single.matchToken || matchTokens[0] || '',
          matchTokens,
          width: single.width ?? null,
          height: single.height ?? null
        });
      }
    }
  }

  if (normalizedItems.length === 0) {
    const seen = new Set();
    for (const raw of Array.isArray(domFallbackItems) ? domFallbackItems : []) {
      if (!raw || !isValidHttpUrl(raw.url)) continue;
      const cleanUrl = raw.url.trim();
      if (seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      const matchTokens = collectUniqueTokens([raw.posterUrl, cleanUrl]);
      normalizedItems.push({
        index: normalizedItems.length,
        pk: normalizedItems.length === 0 && !isHighlight ? cleanStoryId : '',
        kind: raw.kind === 'video' ? 'video' : 'image',
        url: cleanUrl,
        matchToken: matchTokens[0] || '',
        matchTokens,
        width: Number(raw.width) || null,
        height: Number(raw.height) || null
      });
    }
  }

  let activeIndex = -1;
  if (!isHighlight && cleanStoryId && normalizedItems.length > 0) {
    activeIndex = normalizedItems.findIndex((it) => it.pk && it.pk === cleanStoryId);
  }

  return {
    shortcode: cleanStoryId || cleanUser,
    username: resolvedUsername,
    isStory: true,
    isHighlight: Boolean(isHighlight),
    activeIndex,
    items: normalizedItems
  };
};

export const matchSlideIndexByTokens = (visibleTokens, items, urlImgIndex = null) => {
  if (!Array.isArray(items) || items.length <= 1) return 0;
  for (const tok of Array.isArray(visibleTokens) ? visibleTokens : []) {
    if (!tok) continue;
    const idx = items.findIndex(
      (it) => it && (it.matchToken === tok || (Array.isArray(it.matchTokens) && it.matchTokens.includes(tok)))
    );
    if (idx >= 0) return idx;
  }
  const parsedIdx = Number(urlImgIndex);
  if (Number.isInteger(parsedIdx) && parsedIdx >= 1 && parsedIdx <= items.length) {
    return parsedIdx - 1;
  }
  return 0;
};

export const buildInstagramDownloadItems = (postMeta, selectedIndices = null) => {
  const items = Array.isArray(postMeta?.items) ? postMeta.items : [];
  if (items.length === 0) return [];

  const userPart = sanitizeSegment(postMeta?.username, 'instagram');
  const codePart = sanitizeSegment(postMeta?.shortcode, 'post');
  const basePrefix = `${userPart}_${codePart}`;

  const indices = Array.isArray(selectedIndices) && selectedIndices.length > 0
    ? selectedIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < items.length)
    : items.map((_, i) => i);

  return indices.map((idx) => {
    const item = items[idx];
    let filename;
    if (postMeta?.isStory) {
      if (postMeta?.isHighlight) {
        const hlPrefix = postMeta?.username ? `${userPart}_highlight_${codePart}` : `highlight_${codePart}`;
        filename = items.length === 1 ? hlPrefix : `${hlPrefix}_${idx + 1}`;
      } else {
        const itemId = sanitizeSegment(item.pk, String(idx + 1));
        filename = `${userPart}_story_${itemId}`;
      }
    } else {
      filename = items.length === 1 ? basePrefix : `${basePrefix}_${idx + 1}`;
    }
    return {
      url: item.url,
      filename,
      kind: item.kind === 'video' ? 'video' : 'image'
    };
  });
};
