(() => {
  'use strict';

  if (window.__webdwnldrIgLoaded) return;
  window.__webdwnldrIgLoaded = true;

  const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const POST_CACHE_TTL_MS = 5 * 60 * 1000;
  const MAX_CACHE_ENTRIES = 50;
  const MAX_STORY_CACHE_ENTRIES = 30;
  const postCache = new Map();
  const storyCache = new Map();
  let activePopover = null;
  let activePopoverCleanup = null;
  let activeToastTimer = null;
  let injectTimer = null;
  let lastSeenHref = window.location.href;

  const parseStoryLocation = () => {
    const m = (window.location.pathname || '').match(/^\/stories\/([^/?#]+)(?:\/(\d+))?(?:\/|$)/i);
    if (!m || !m[1]) return null;
    const username = m[1];
    const storyId = m[2] || '';
    const isHighlight = username.toLowerCase() === 'highlights';
    return { username, storyId, isHighlight };
  };

  const isStoriesRoute = () => Boolean(parseStoryLocation());

  const getCookie = (name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : '';
  };

  const buildIgHeaders = () => {
    const headers = {
      'X-IG-App-ID': '936619743392459',
      'X-ASBD-ID': '359341',
      'X-Requested-With': 'XMLHttpRequest',
      'X-IG-WWW-Claim': sessionStorage.getItem('www-claim-v2') || '0'
    };
    const csrf = getCookie('csrftoken');
    if (csrf) headers['X-CSRFToken'] = csrf;
    return headers;
  };

  const shortcodeToMediaId = (shortcode) => {
    if (!shortcode || typeof shortcode !== 'string') return '';
    let code = shortcode.trim();
    if (code.length > 28) code = code.slice(0, -28);
    if (!code) return '';
    let id = 0n;
    for (let i = 0; i < code.length; i += 1) {
      const idx = SHORTCODE_ALPHABET.indexOf(code[i]);
      if (idx < 0) return '';
      id = id * 64n + BigInt(idx);
    }
    return id.toString();
  };

  const extractMediaTokenFromUrl = (urlStr) => {
    if (!urlStr || typeof urlStr !== 'string') return '';
    try {
      const parsed = new URL(urlStr.trim());
      const segs = parsed.pathname.split('/').filter(Boolean);
      if (segs.length === 0) return '';
      return decodeURIComponent(segs[segs.length - 1]).replace(/\.[A-Za-z0-9]{2,5}$/, '');
    } catch {
      return '';
    }
  };

  const isDarkTheme = () => {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/\d+/g);
      if (m && m.length >= 3) {
        const lum = 0.299 * Number(m[0]) + 0.587 * Number(m[1]) + 0.114 * Number(m[2]);
        return lum < 128;
      }
    } catch {}
    return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches || false;
  };

  const OPEN_FILE_ICON_SVG = `
    <svg fill="none" height="15" width="15" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;pointer-events:none;">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
      <polyline points="15 3 21 3 21 9"></polyline>
      <line x1="10" y1="14" x2="21" y2="3"></line>
    </svg>
  `;

  const OPEN_FOLDER_ICON_SVG = `
    <svg fill="none" height="15" width="15" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;pointer-events:none;">
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
    </svg>
  `;

  const showToast = (message, optsOrIsError = false) => {
    if (activeToastTimer) {
      clearTimeout(activeToastTimer);
      activeToastTimer = null;
    }
    const existing = document.getElementById('webdwnldr-ig-toast');
    if (existing) existing.remove();

    const opts = typeof optsOrIsError === 'boolean'
      ? { isError: optsOrIsError }
      : (optsOrIsError || {});
    const isError = Boolean(opts.isError);
    const filepath = typeof opts.filepath === 'string' ? opts.filepath.trim() : '';
    const durationMs = typeof opts.durationMs === 'number' && opts.durationMs > 0
      ? opts.durationMs
      : (filepath ? 10000 : 3800);

    const dark = isDarkTheme();
    const toast = document.createElement('div');
    toast.id = 'webdwnldr-ig-toast';
    toast.style.cssText = [
      'position: fixed',
      'bottom: 24px',
      'right: 24px',
      'z-index: 2147483647',
      'padding: 10px 14px',
      'border-radius: 12px',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      'font-size: 13px',
      'font-weight: 500',
      'line-height: 1.35',
      'max-width: 380px',
      'word-break: break-word',
      `background: ${isError ? '#b91c1c' : (dark ? '#262626' : '#111827')}`,
      'color: #ffffff',
      'border: 1px solid rgba(255,255,255,0.16)',
      'box-shadow: 0 10px 28px rgba(0,0,0,0.38)',
      `pointer-events: ${filepath ? 'auto' : 'none'}`,
      'display: flex',
      'align-items: center',
      'gap: 10px',
      'transition: opacity 0.2s ease'
    ].join(';');

    const msgSpan = document.createElement('span');
    msgSpan.textContent = message;
    msgSpan.style.cssText = 'flex: 1 1 auto; min-width: 0;';
    toast.appendChild(msgSpan);

    if (filepath) {
      const actionsWrap = document.createElement('div');
      actionsWrap.style.cssText = 'display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;';

      const makeToastActionBtn = (title, iconSvg, actionName) => {
        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.title = title;
        actBtn.setAttribute('aria-label', title);
        actBtn.innerHTML = iconSvg;
        actBtn.style.cssText = [
          'width: 28px',
          'height: 28px',
          'border-radius: 7px',
          'border: 1px solid rgba(255,255,255,0.14)',
          'background: rgba(255,255,255,0.08)',
          'color: #ffffff',
          'display: inline-flex',
          'align-items: center',
          'justify-content: center',
          'cursor: pointer',
          'padding: 0',
          'transition: background 0.12s ease'
        ].join(';');
        actBtn.addEventListener('mouseenter', () => {
          actBtn.style.background = 'rgba(255,255,255,0.22)';
        });
        actBtn.addEventListener('mouseleave', () => {
          actBtn.style.background = 'rgba(255,255,255,0.08)';
        });
        actBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          chrome.runtime.sendMessage({ action: actionName, filepath });
        });
        return actBtn;
      };

      actionsWrap.appendChild(makeToastActionBtn('Open file', OPEN_FILE_ICON_SVG, 'play_file'));
      actionsWrap.appendChild(makeToastActionBtn('Show in folder', OPEN_FOLDER_ICON_SVG, 'open_folder'));
      toast.appendChild(actionsWrap);
    }

    document.body.appendChild(toast);

    let dismissedAt = Date.now() + durationMs;
    const scheduleDismiss = (ms) => {
      if (activeToastTimer) clearTimeout(activeToastTimer);
      dismissedAt = Date.now() + ms;
      activeToastTimer = setTimeout(() => {
        activeToastTimer = null;
        if (!toast.isConnected) return;
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 220);
      }, ms);
    };

    if (filepath) {
      toast.addEventListener('mouseenter', () => {
        if (activeToastTimer) {
          clearTimeout(activeToastTimer);
          activeToastTimer = null;
        }
      });
      toast.addEventListener('mouseleave', () => {
        const remaining = Math.max(3000, dismissedAt - Date.now());
        scheduleDismiss(remaining);
      });
    }

    scheduleDismiss(durationMs);
  };

  const closePopover = () => {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
    if (activePopoverCleanup) {
      activePopoverCleanup();
      activePopoverCleanup = null;
    }
  };

  const isBookmarkSvg = (svg) => {
    if (!svg || svg.closest('a, nav, header')) return false;

    const poly = svg.querySelector('polygon');
    if (poly) {
      const pts = (poly.getAttribute('points') || '').replace(/\s+/g, ' ').trim();
      if ((pts.includes('20 21') && pts.includes('12 13.44')) || (pts.includes('4 21') && pts.includes('4 3') && pts.includes('20 3'))) {
        return true;
      }
    }

    const path = svg.querySelector('path');
    if (path) {
      const d = (path.getAttribute('d') || '').replace(/\s+/g, ' ').trim();
      if (d.startsWith('M20 22') && d.includes('14.815')) {
        return true;
      }
    }

    if (svg.closest('article, [role="dialog"]')) {
      const titleText = (svg.querySelector('title')?.textContent || svg.getAttribute('aria-label') || '').trim();
      if (/^(save|remove|kaydet|kald[ıi]r|guardar|enregistrer|speichern|salva|salvar|сохранить)$/i.test(titleText)) {
        return true;
      }
    }

    return false;
  };

  const isStoryMenuSvg = (svg) => {
    if (!svg || svg.closest('a, nav, article')) return false;
    const circles = svg.querySelectorAll('circle');
    if (circles.length !== 3) return false;

    const cys = [];
    const cxs = new Set();
    for (const c of circles) {
      const cx = parseFloat(c.getAttribute('cx'));
      const cy = parseFloat(c.getAttribute('cy'));
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) return false;
      cxs.add(Math.round(cx * 10) / 10);
      cys.push(cy);
    }
    if (cxs.size !== 3) return false;
    const minCy = Math.min(...cys);
    const maxCy = Math.max(...cys);
    if (maxCy - minCy > 0.5) return false;

    const btn = svg.closest('button, [role="button"]');
    if (!btn) return false;
    const rect = btn.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.top < window.innerHeight * 0.45;
  };

  const makeDownloadSvg = (size = 24) => `
    <svg aria-label="Download" fill="none" height="${size}" width="${size}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;pointer-events:none;">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
      <polyline points="7 10 12 15 17 10"></polyline>
      <line x1="12" y1="15" x2="12" y2="3"></line>
    </svg>
  `;

  const makeSpinnerSvg = (size = 24) => `
    <svg fill="none" height="${size}" width="${size}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" style="display:block;pointer-events:none;animation:webdwnldr-ig-spin 0.8s linear infinite;">
      <circle cx="12" cy="12" r="9" stroke-opacity="0.25"></circle>
      <path d="M21 12a9 9 0 0 0-9-9"></path>
    </svg>
  `;

  const makeCheckSvg = (size = 24) => `
    <svg fill="none" height="${size}" width="${size}" viewBox="0 0 24 24" stroke="#22c55e" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="display:block;pointer-events:none;">
      <polyline points="20 6 9 17 4 12"></polyline>
    </svg>
  `;

  const DOWNLOAD_ICON_SVG = makeDownloadSvg(24);

  const ensureSpinKeyframes = () => {
    if (document.getElementById('webdwnldr-ig-style')) return;
    const style = document.createElement('style');
    style.id = 'webdwnldr-ig-style';
    style.textContent = '@keyframes webdwnldr-ig-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }';
    (document.head || document.documentElement).appendChild(style);
  };

  const setButtonState = (btn, state) => {
    if (!btn) return;
    const baseOpacity = btn.dataset.baseOpacity || '1';
    const iconSize = Number(btn.dataset.iconSize) || 24;
    if (state === 'loading') {
      ensureSpinKeyframes();
      btn.dataset.busy = '1';
      btn.innerHTML = makeSpinnerSvg(iconSize);
      btn.style.opacity = '0.75';
    } else if (state === 'done') {
      delete btn.dataset.busy;
      btn.innerHTML = makeCheckSvg(iconSize);
      btn.style.opacity = baseOpacity;
      setTimeout(() => {
        if (btn.isConnected && !btn.dataset.busy) {
          btn.innerHTML = makeDownloadSvg(iconSize);
        }
      }, 1500);
    } else {
      delete btn.dataset.busy;
      btn.innerHTML = makeDownloadSvg(iconSize);
      btn.style.opacity = baseOpacity;
    }
  };

  const findPostContainer = (el) => {
    return el.closest('article') || el.closest('[role="dialog"]') || document.querySelector('main') || document.body;
  };

  const findStoryViewerContainer = (el) => {
    return el.closest('section') || el.closest('[role="dialog"]') || document.querySelector('main') || document.body;
  };

  const RESERVED_POST_PREFIXES = new Set([
    'share', 'stories', 'explore', 'direct', 'accounts',
    'reels', 'reel', 'p', 'tv', 'api', 'graphql', 'static',
    'about', 'legal', 'developer', 'developers'
  ]);
  const RESERVED_SHORTCODES = new Set([
    'audio', 'videos', 'video', 'effect', 'effects', 'music',
    'recent', 'popular', 'trending', 'saved', 'tagged', 'create',
    'edit', 'share', 'explore', 'feed', 'stories', 'highlights',
    'reels', 'reel', 'p', 'tv'
  ]);
  const POST_PATH_RE = /^\/(?:([^/]+)\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/i;

  const parsePostPath = (pathname) => {
    const m = (pathname || '').match(POST_PATH_RE);
    if (!m) return '';
    const prefix = (m[1] || '').toLowerCase();
    if (prefix && RESERVED_POST_PREFIXES.has(prefix)) return '';
    const code = m[3] || '';
    if (!code || RESERVED_SHORTCODES.has(code.toLowerCase())) return '';
    return code;
  };

  const parsePostUrl = (href) => {
    if (!href) return '';
    try {
      const parsed = new URL(href, window.location.origin);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) return '';
      return parsePostPath(parsed.pathname);
    } catch {
      return '';
    }
  };

  const findShortcodeInLinks = (root) => {
    if (!root || typeof root.querySelectorAll !== 'function') return '';
    const links = root.querySelectorAll('a[href]');
    let fallbackCode = '';
    for (const a of links) {
      const code = parsePostUrl(a.href);
      if (!code) continue;
      if (a.querySelector('time')) return code;
      if (!fallbackCode) fallbackCode = code;
    }
    return fallbackCode;
  };

  const extractShortcodeFromContainer = (container, triggerEl = null) => {
    const locCode = parsePostPath(window.location.pathname || '');
    const mainEl = document.querySelector('main');
    const isPageWide = !container || container === document.body || container === mainEl;
    const isDialog = Boolean(container && container.getAttribute?.('role') === 'dialog');

    if ((isPageWide || isDialog) && locCode) {
      return locCode;
    }

    if (isPageWide && triggerEl) {
      let cur = triggerEl.parentElement;
      while (cur && cur !== container && cur !== document.body) {
        const scopedCode = findShortcodeInLinks(cur);
        if (scopedCode) return scopedCode;
        cur = cur.parentElement;
      }
    }

    if (container && container !== document.body) {
      const containerCode = findShortcodeInLinks(container);
      if (containerCode) return containerCode;
    }

    return locCode;
  };

  const pickBestSrcsetUrl = (img) => {
    const srcset = img.getAttribute('srcset') || '';
    let bestUrl = img.currentSrc || img.src || '';
    let bestWidth = 0;
    if (srcset) {
      for (const part of srcset.split(',')) {
        const tokens = part.trim().split(/\s+/);
        if (tokens.length >= 1 && /^https?:\/\//i.test(tokens[0])) {
          const w = tokens[1] ? parseInt(tokens[1], 10) : 0;
          if (!Number.isNaN(w) && w >= bestWidth) {
            bestWidth = w;
            bestUrl = tokens[0];
          }
        }
      }
    }
    return /^https?:\/\//i.test(bestUrl) ? bestUrl : '';
  };

  const gatherDomFallbackItems = (container) => {
    if (!container) return [];
    const items = [];
    const seen = new Set();

    container.querySelectorAll('video').forEach((v) => {
      const rect = v.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 120) return;
      const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
      if (/^https?:\/\//i.test(src) && !seen.has(src)) {
        seen.add(src);
        items.push({ kind: 'video', url: src, posterUrl: v.poster || '' });
      }
    });

    container.querySelectorAll('img').forEach((img) => {
      const rect = img.getBoundingClientRect();
      if (rect.width < 150 || rect.height < 150) return;
      const alt = (img.alt || '').toLowerCase();
      if (alt.includes('profile picture')) return;
      const src = pickBestSrcsetUrl(img);
      if (src && !seen.has(src)) {
        seen.add(src);
        items.push({ kind: 'image', url: src });
      }
    });

    return items;
  };

  const resolvePostMedia = async (container, shortcode) => {
    const now = Date.now();
    if (shortcode && postCache.has(shortcode)) {
      const cached = postCache.get(shortcode);
      if (now - cached.ts < POST_CACHE_TTL_MS) {
        return cached.post;
      }
      postCache.delete(shortcode);
    }

    let apiJson = null;
    let htmlText = '';
    const mediaId = shortcodeToMediaId(shortcode);

    if (mediaId) {
      try {
        const resp = await fetch(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
          method: 'GET',
          credentials: 'include',
          headers: buildIgHeaders()
        });
        if (resp.ok) {
          apiJson = await resp.json();
        }
      } catch {}
    }

    const hasApiMedia = Boolean(
      apiJson?.items?.[0] ||
      apiJson?.data?.xdt_shortcode_media ||
      apiJson?.graphql?.shortcode_media
    );

    if (!hasApiMedia && shortcode) {
      try {
        const pageResp = await fetch(`https://www.instagram.com/p/${encodeURIComponent(shortcode)}/`, {
          method: 'GET',
          credentials: 'include'
        });
        if (pageResp.ok) {
          htmlText = await pageResp.text();
        }
      } catch {}
    }

    const domFallbackItems = gatherDomFallbackItems(container);
    const resolved = await chrome.runtime.sendMessage({
      action: 'ig_resolve_post',
      shortcode,
      apiJson,
      htmlText,
      domFallbackItems
    });

    const post = resolved?.success && resolved.post ? resolved.post : { shortcode, username: '', items: [] };
    if (shortcode && post.items.length > 0) {
      if (postCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = postCache.keys().next().value;
        if (oldestKey) postCache.delete(oldestKey);
      }
      postCache.set(shortcode, { ts: now, post });
    }
    return post;
  };

  const extractFbDtsgFromText = (text) => {
    if (!text) return '';
    const patterns = [
      /\bdtsg"\s*:\s*\{\s*"token"\s*:\s*["']([^"']+)["']/,
      /\b(?:DTSGInitData|DTSGInitialData)"\s*,\s*\[[^\]]*\]\s*,\s*\{\s*"token"\s*:\s*"([^"]+)"/,
      /"f"\s*:\s*"(\w+:\d+:\d+[^"]*)"/
    ];
    for (const pat of patterns) {
      const m = text.match(pat);
      if (m && m[1]) return m[1];
    }
    return '';
  };

  const extractUserIdFromText = (text, username) => {
    if (!text) return '';
    const mReel = text.match(/"reel_ids_arr"\s*:\s*\[\s*"(\d+)"/);
    if (mReel) return mReel[1];
    if (username) {
      const esc = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mPair1 = text.match(new RegExp(`"username"\\s*:\\s*"${esc}"[^{}]{0,400}?"(?:pk|id|user_id|instagram_pk)"\\s*:\\s*"?(\\d+)"?`, 'i'));
      if (mPair1) return mPair1[1];
      const mPair2 = text.match(new RegExp(`"(?:pk|id|user_id|instagram_pk)"\\s*:\\s*"?(\\d+)"?[^{}]{0,400}?"username"\\s*:\\s*"${esc}"`, 'i'));
      if (mPair2) return mPair2[1];
    }
    const mProf = text.match(/"(?:profile_id|container_id)"\s*:\s*\[?\s*"(\d+)"/);
    return mProf ? mProf[1] : '';
  };

  const resolveStoryMedia = async (container, storyMeta) => {
    const now = Date.now();
    const cacheKey = storyMeta.isHighlight
      ? `hl:${storyMeta.storyId}`
      : `st:${storyMeta.username.toLowerCase()}`;

    if (storyCache.has(cacheKey)) {
      const cached = storyCache.get(cacheKey);
      const stillValidAge = (now - cached.ts) < POST_CACHE_TTL_MS;
      const items = cached.post?.items || [];
      const hasCurrentStory = !storyMeta.storyId || storyMeta.isHighlight
        || items.some((it) => it.pk && it.pk === storyMeta.storyId);
      if (stillValidAge && items.length > 0 && hasCurrentStory) {
        let activeIndex = -1;
        if (!storyMeta.isHighlight && storyMeta.storyId) {
          activeIndex = items.findIndex((it) => it.pk === storyMeta.storyId);
        }
        return { ...cached.post, activeIndex };
      }
      storyCache.delete(cacheKey);
    }

    let htmlText = '';
    const liveScripts = [];
    document.querySelectorAll('script[data-sjs]').forEach((sc) => {
      const txt = sc.textContent || '';
      if (txt.includes('xdt_api__v1__feed__reels_media')) {
        liveScripts.push(`<script type="application/json" data-sjs>${txt}</script>`);
      }
    });
    if (liveScripts.length > 0) {
      htmlText = liveScripts.join('\n');
    } else {
      try {
        const resp = await fetch(window.location.href, {
          method: 'GET',
          credentials: 'include'
        });
        if (resp.ok) {
          htmlText = await resp.text();
        }
      } catch {}
    }

    let apiJson = null;
    let gqlJson = null;
    const hasEmbeddedReels = htmlText.includes('xdt_api__v1__feed__reels_media');

    if (!hasEmbeddedReels) {
      if (!storyMeta.isHighlight && storyMeta.storyId) {
        try {
          const mediaResp = await fetch(`https://www.instagram.com/api/v1/media/${storyMeta.storyId}/info/`, {
            method: 'GET',
            credentials: 'include',
            headers: buildIgHeaders()
          });
          if (mediaResp.ok) {
            apiJson = await mediaResp.json();
          }
        } catch {}
      }

      let cachedDocHtml = null;
      const getDocHtml = () => {
        if (cachedDocHtml !== null) return cachedDocHtml;
        if (htmlText) {
          cachedDocHtml = htmlText;
          return cachedDocHtml;
        }
        const scriptTexts = [];
        document.querySelectorAll('script').forEach((sc) => {
          if (sc.textContent) scriptTexts.push(sc.textContent);
        });
        cachedDocHtml = scriptTexts.join('\n') || document.documentElement.innerHTML || '';
        return cachedDocHtml;
      };

      let reelId = storyMeta.isHighlight && storyMeta.storyId ? `highlight:${storyMeta.storyId}` : '';
      if (!reelId) {
        reelId = extractUserIdFromText(getDocHtml(), storyMeta.username);
      }
      if (!reelId && storyMeta.username && !storyMeta.isHighlight) {
        try {
          const profResp = await fetch(
            `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(storyMeta.username)}`,
            { method: 'GET', credentials: 'include', headers: buildIgHeaders() }
          );
          if (profResp.ok) {
            const profJson = await profResp.json();
            reelId = String(profJson?.data?.user?.id || '');
          }
        } catch {}
      }

      if (reelId) {
        try {
          const fbDtsg = extractFbDtsgFromText(getDocHtml());
          const bodyParams = new URLSearchParams({
            variables: JSON.stringify({
              reel_ids_arr: [reelId],
              __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true
            }),
            doc_id: '29341065465524437'
          });
          if (fbDtsg) bodyParams.set('fb_dtsg', fbDtsg);

          const gqlResp = await fetch('https://www.instagram.com/graphql/query', {
            method: 'POST',
            credentials: 'include',
            headers: {
              ...buildIgHeaders(),
              'Content-Type': 'application/x-www-form-urlencoded',
              'x-root-field-name': 'xdt_api__v1__feed__reels_media'
            },
            body: bodyParams.toString()
          });
          if (gqlResp.ok) {
            gqlJson = await gqlResp.json();
          }
        } catch {}
      }
    }

    const domFallbackItems = gatherDomFallbackItems(container);
    const resolved = await chrome.runtime.sendMessage({
      action: 'ig_resolve_story',
      username: storyMeta.username,
      storyId: storyMeta.storyId,
      isHighlight: storyMeta.isHighlight,
      apiJson,
      gqlJson,
      htmlText,
      domFallbackItems
    });

    const post = resolved?.success && resolved.post
      ? resolved.post
      : { shortcode: storyMeta.storyId || storyMeta.username, username: storyMeta.username, isStory: true, isHighlight: storyMeta.isHighlight, activeIndex: -1, items: [] };

    if (post.items.length > 0) {
      if (storyCache.size >= MAX_STORY_CACHE_ENTRIES) {
        const oldestKey = storyCache.keys().next().value;
        if (oldestKey) storyCache.delete(oldestKey);
      }
      storyCache.set(cacheKey, { ts: now, post });
    }
    return post;
  };

  const computeClippedVisibleRect = (el, stopAncestor) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    let left = r.left;
    let right = r.right;
    let top = r.top;
    let bottom = r.bottom;

    let cur = el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      try {
        const style = getComputedStyle(cur);
        const ovX = style.overflowX || style.overflow || '';
        const ovY = style.overflowY || style.overflow || '';
        const clipsX = /hidden|clip|scroll|auto/.test(ovX);
        const clipsY = /hidden|clip|scroll|auto/.test(ovY);
        if (clipsX || clipsY) {
          const cr = cur.getBoundingClientRect();
          if (clipsX) {
            left = Math.max(left, cr.left);
            right = Math.min(right, cr.right);
          }
          if (clipsY) {
            top = Math.max(top, cr.top);
            bottom = Math.min(bottom, cr.bottom);
          }
        }
      } catch {}
      if (cur === stopAncestor) break;
      cur = cur.parentElement;
    }

    const width = right - left;
    const height = bottom - top;
    if (width <= 2 || height <= 2) return null;
    return { left, right, top, bottom, width, height, area: width * height };
  };

  const collectElementTokens = (el) => {
    const tokens = [];
    const seen = new Set();
    const pushUrl = (u) => {
      const tok = extractMediaTokenFromUrl(u);
      if (tok && !seen.has(tok)) {
        seen.add(tok);
        tokens.push(tok);
      }
    };
    if (el.tagName === 'VIDEO') {
      pushUrl(el.poster);
      pushUrl(el.currentSrc);
      pushUrl(el.src);
    } else {
      pushUrl(el.currentSrc);
      pushUrl(el.src);
      const srcset = el.getAttribute('srcset') || '';
      if (srcset) {
        for (const part of srcset.split(',')) {
          const urlPart = part.trim().split(/\s+/)[0];
          if (urlPart) pushUrl(urlPart);
        }
      }
    }
    return tokens;
  };

  const detectVisibleSlideIndex = (container, items, mediaFrame = null, shortcode = '') => {
    if (!container || !Array.isArray(items) || items.length <= 1) return 0;
    const searchRoot = (mediaFrame && mediaFrame.isConnected) ? mediaFrame : container;
    const rootRect = searchRoot.getBoundingClientRect();
    const rootCenterX = rootRect.left + rootRect.width / 2;

    const scored = [];
    for (const el of searchRoot.querySelectorAll('img, video')) {
      const r = el.getBoundingClientRect();
      if (r.width < 150 || r.height < 150) continue;
      if (el.tagName === 'IMG' && (el.alt || '').toLowerCase().includes('profile picture')) continue;
      const clipped = computeClippedVisibleRect(el, searchRoot);
      if (!clipped) continue;
      const elCenterX = clipped.left + clipped.width / 2;
      scored.push({
        el,
        area: clipped.area,
        centerDist: Math.abs(elCenterX - rootCenterX)
      });
    }

    scored.sort((a, b) => {
      if (Math.abs(b.area - a.area) > 400) return b.area - a.area;
      return a.centerDist - b.centerDist;
    });

    for (const entry of scored) {
      const elTokens = collectElementTokens(entry.el);
      for (const tok of elTokens) {
        const idx = items.findIndex(
          (it) => it && (it.matchToken === tok || (Array.isArray(it.matchTokens) && it.matchTokens.includes(tok)))
        );
        if (idx >= 0) return idx;
      }
    }

    if (shortcode && (window.location.pathname || '').includes(shortcode)) {
      try {
        const imgIdxParam = parseInt(new URLSearchParams(window.location.search).get('img_index') || '', 10);
        if (Number.isInteger(imgIdxParam) && imgIdxParam >= 1 && imgIdxParam <= items.length) {
          return imgIdxParam - 1;
        }
      } catch {}
    }

    return 0;
  };

  const isMovingCarouselTrack = (el) => {
    if (!el) return false;
    if (el.tagName === 'UL' || el.tagName === 'LI') return true;
    try {
      const st = getComputedStyle(el);
      if (st.transform && st.transform !== 'none') return true;
      if (/scroll|auto/.test(st.overflowX || '')) return true;
      if (el.scrollLeft > 0) return true;
    } catch {}
    return false;
  };

  const findPostMediaFrame = (postContainer, bookmarkBtn) => {
    if (!postContainer || postContainer === document.body) return null;

    let bestEl = null;
    let bestArea = 0;
    for (const el of postContainer.querySelectorAll('img, video')) {
      const r = el.getBoundingClientRect();
      if (r.width < 180 || r.height < 180) continue;
      if (el.tagName === 'IMG' && (el.alt || '').toLowerCase().includes('profile picture')) continue;
      const clipped = computeClippedVisibleRect(el, postContainer);
      if (!clipped) continue;
      if (clipped.area > bestArea) {
        bestArea = clipped.area;
        bestEl = el;
      }
    }
    if (!bestEl) return null;

    let cur = bestEl.parentElement;
    const ulAncestor = bestEl.closest('ul');
    if (ulAncestor && postContainer.contains(ulAncestor) && ulAncestor.parentElement) {
      cur = ulAncestor.parentElement;
    }
    if (!cur || !postContainer.contains(cur)) return null;

    // Climb to the outermost stationary media-section/media-column wrapper inside postContainer
    // (stopping right before any ancestor that includes the author header or bookmark action bar).
    while (cur.parentElement && cur.parentElement !== postContainer && cur.parentElement !== document.body) {
      const next = cur.parentElement;
      if (bookmarkBtn && next.contains(bookmarkBtn)) break;
      if (next.querySelector('header')) break;
      cur = next;
    }

    // Never anchor inside a CSS-translated or horizontally scrollable carousel track
    if (isMovingCarouselTrack(cur)) {
      if (
        cur.parentElement &&
        cur.parentElement !== document.body &&
        !cur.parentElement.querySelector('header') &&
        !(bookmarkBtn && cur.parentElement.contains(bookmarkBtn))
      ) {
        cur = cur.parentElement;
      } else {
        return null;
      }
    }

    if ((bookmarkBtn && cur.contains(bookmarkBtn)) || cur === postContainer) return null;
    return cur;
  };

  const executeDownload = async (btn, post, selectedIndices, shortcode) => {
    setButtonState(btn, 'loading');
    try {
      const postUrl = shortcode ? `https://www.instagram.com/p/${shortcode}/` : window.location.href;
      const res = await chrome.runtime.sendMessage({
        action: 'ig_download_media',
        post,
        selectedIndices,
        postUrl,
        userAgent: navigator.userAgent
      });

      if (res?.success) {
        setButtonState(btn, 'done');
        if (res.fallbackYtDlp) {
          showToast(res.queued ? `Added to queue (#${res.position || '?'})` : 'Download started via yt-dlp');
        } else if (res.count === 1 && Array.isArray(res.filepaths) && res.filepaths[0]) {
          const savedPath = res.filepaths[0];
          const fname = savedPath.split(/[\\/]/).pop() || 'file';
          showToast(`Saved ${fname}`, { filepath: savedPath, durationMs: 10000 });
        } else {
          const failNote = res.failed > 0 ? ` (${res.failed} failed)` : '';
          const lastPath = Array.isArray(res.filepaths) && res.filepaths.length > 0
            ? res.filepaths[res.filepaths.length - 1]
            : '';
          showToast(`Saved ${res.count || 0} files${failNote}`, { filepath: lastPath, durationMs: 10000 });
        }
      } else {
        setButtonState(btn, 'idle');
        showToast(res?.error || 'Download failed', true);
      }
    } catch (err) {
      setButtonState(btn, 'idle');
      showToast(err?.message || 'Download failed', true);
    }
  };

  const openCarouselPopover = (btn, post, activeIndex, shortcode, labels = {}) => {
    closePopover();
    const dark = isDarkTheme();
    const count = post.items.length;
    const itemNoun = labels.itemNoun || 'item';
    const pluralNoun = labels.pluralNoun || 'items';
    const headerLabel = labels.headerText || `${count} ${pluralNoun} in ${labels.containerNoun || 'post'}`;
    const activeItem = post.items[activeIndex] || post.items[0];
    const kindBadge = activeItem?.kind === 'video' ? 'VID' : 'IMG';

    const pop = document.createElement('div');
    pop.id = 'webdwnldr-ig-popover';
    pop.style.cssText = [
      'position: fixed',
      'z-index: 2147483647',
      'width: 224px',
      'padding: 8px',
      'border-radius: 12px',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      `background: ${dark ? '#262626' : '#ffffff'}`,
      `color: ${dark ? '#f5f5f5' : '#111827'}`,
      `border: 1px solid ${dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.12)'}`,
      'box-shadow: 0 10px 28px rgba(0,0,0,0.28)',
      'display: flex',
      'flex-direction: column',
      'gap: 4px'
    ].join(';');

    const header = document.createElement('div');
    header.textContent = headerLabel;
    header.style.cssText = `font-size: 11px; font-weight: 600; padding: 2px 8px 4px; color: ${dark ? '#a3a3a3' : '#6b7280'};`;
    pop.appendChild(header);

    const makeOptionBtn = (label, badgeText, onClick) => {
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.style.cssText = [
        'display: flex',
        'align-items: center',
        'justify-content: space-between',
        'width: 100%',
        'padding: 8px 10px',
        'border: none',
        'border-radius: 8px',
        'background: transparent',
        `color: ${dark ? '#f5f5f5' : '#111827'}`,
        'font-size: 13px',
        'font-weight: 500',
        'cursor: pointer',
        'text-align: left',
        'transition: background 0.12s ease'
      ].join(';');
      itemBtn.addEventListener('mouseenter', () => {
        itemBtn.style.background = dark ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.06)';
      });
      itemBtn.addEventListener('mouseleave', () => {
        itemBtn.style.background = 'transparent';
      });

      const txt = document.createElement('span');
      txt.textContent = label;
      itemBtn.appendChild(txt);

      if (badgeText) {
        const badge = document.createElement('span');
        badge.textContent = badgeText;
        badge.style.cssText = [
          'font-size: 10px',
          'font-weight: 700',
          'padding: 2px 5px',
          'border-radius: 4px',
          `background: ${dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)'}`,
          `color: ${dark ? '#d4d4d4' : '#4b5563'}`
        ].join(';');
        itemBtn.appendChild(badge);
      }

      itemBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closePopover();
        onClick();
      });
      return itemBtn;
    };

    const thisLabel = labels.itemNoun
      ? `Download this ${itemNoun} (${activeIndex + 1}/${count})`
      : `Download this (${activeIndex + 1}/${count})`;
    pop.appendChild(
      makeOptionBtn(thisLabel, kindBadge, () => {
        executeDownload(btn, post, [activeIndex], shortcode);
      })
    );

    pop.appendChild(
      makeOptionBtn(`Download all (${count})`, 'ALL', () => {
        executeDownload(btn, post, null, shortcode);
      })
    );

    document.body.appendChild(pop);

    const btnRect = btn.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    let left = btnRect.right - popRect.width;
    if (left < 8) left = Math.max(8, btnRect.left);
    if (left + popRect.width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - popRect.width - 8);
    }
    let top = btnRect.top - popRect.height - 8;
    if (top < 8) {
      top = Math.min(window.innerHeight - popRect.height - 8, btnRect.bottom + 8);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    activePopover = pop;
    const onOutsideClick = (e) => {
      if (!pop.contains(e.target) && !btn.contains(e.target)) {
        closePopover();
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') closePopover();
    };
    setTimeout(() => {
      document.addEventListener('click', onOutsideClick, true);
      document.addEventListener('keydown', onKeyDown, true);
    }, 0);
    activePopoverCleanup = () => {
      document.removeEventListener('click', onOutsideClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  };

  const handleDownloadButtonClick = async (btn, { directSingleOnly = false, mediaFrame = null } = {}) => {
    if (btn.dataset.busy === '1') return;
    if (!directSingleOnly && activePopover) {
      closePopover();
      return;
    }
    if (directSingleOnly && activePopover) {
      closePopover();
    }

    const container = findPostContainer(btn);
    const shortcode = extractShortcodeFromContainer(container, btn);
    const bookmarkBtn = container.querySelector('[data-webdwnldr-ig-btn="1"]');
    const frame = (mediaFrame && mediaFrame.isConnected)
      ? mediaFrame
      : findPostMediaFrame(container, bookmarkBtn);

    setButtonState(btn, 'loading');
    let post;
    try {
      post = await resolvePostMedia(container, shortcode);
    } catch {
      post = { shortcode, username: '', items: [] };
    }
    setButtonState(btn, 'idle');

    if (post.items.length === 0) {
      if (shortcode) {
        await executeDownload(btn, post, null, shortcode);
      } else {
        showToast('Could not detect media in this post', true);
      }
      return;
    }

    if (post.items.length === 1) {
      await executeDownload(btn, post, [0], shortcode);
      return;
    }

    const activeIdx = detectVisibleSlideIndex(container, post.items, frame, shortcode);
    if (directSingleOnly) {
      await executeDownload(btn, post, [activeIdx], shortcode);
      return;
    }
    openCarouselPopover(btn, post, activeIdx, shortcode);
  };

  const handleStoryDownloadClick = async (btn) => {
    if (btn.dataset.busy === '1') return;
    if (activePopover) {
      closePopover();
      return;
    }

    const storyMeta = parseStoryLocation();
    if (!storyMeta) return;
    const container = findStoryViewerContainer(btn);

    setButtonState(btn, 'loading');
    let post;
    try {
      post = await resolveStoryMedia(container, storyMeta);
    } catch {
      post = { shortcode: storyMeta.storyId || storyMeta.username, username: storyMeta.username, isStory: true, isHighlight: storyMeta.isHighlight, activeIndex: -1, items: [] };
    }
    setButtonState(btn, 'idle');

    if (post.items.length === 0) {
      await executeDownload(btn, post, null, '');
      return;
    }

    if (post.items.length === 1) {
      await executeDownload(btn, post, [0], '');
      return;
    }

    const activeIdx = (typeof post.activeIndex === 'number' && post.activeIndex >= 0)
      ? post.activeIndex
      : detectVisibleSlideIndex(container, post.items);
    openCarouselPopover(btn, post, activeIdx, '', {
      itemNoun: storyMeta.isHighlight ? 'highlight' : 'story',
      pluralNoun: storyMeta.isHighlight ? 'highlights' : 'stories',
      containerNoun: storyMeta.isHighlight ? 'highlight' : 'reel'
    });
  };

  const injectStoryDownloadButtons = () => {
    const svgs = document.querySelectorAll('svg');
    for (const svg of svgs) {
      if (!isStoryMenuSvg(svg)) continue;
      const menuBtn = svg.closest('button, [role="button"]');
      if (!menuBtn || !menuBtn.parentElement) continue;

      const parent = menuBtn.parentElement;
      if (parent.querySelector('[data-webdwnldr-ig-story-btn="1"]')) continue;
      if (menuBtn.previousElementSibling?.dataset?.webdwnldrIgStoryBtn === '1') continue;

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.dataset.webdwnldrIgStoryBtn = '1';
      dlBtn.dataset.baseOpacity = '0.9';
      dlBtn.title = 'Download story (WEBDWNLDR)';
      dlBtn.setAttribute('aria-label', 'Download story');
      dlBtn.innerHTML = DOWNLOAD_ICON_SVG;
      dlBtn.style.cssText = [
        'background: transparent',
        'border: none',
        'padding: 6px 8px',
        'margin: 0',
        'cursor: pointer',
        'display: inline-flex',
        'align-items: center',
        'justify-content: center',
        'color: #ffffff',
        'opacity: 0.9',
        'line-height: 0',
        'transition: opacity 0.15s ease'
      ].join(';');

      dlBtn.addEventListener('mouseenter', () => {
        dlBtn.style.opacity = '0.65';
      });
      dlBtn.addEventListener('mouseleave', () => {
        if (dlBtn.dataset.busy !== '1') dlBtn.style.opacity = '0.9';
      });
      dlBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleStoryDownloadClick(dlBtn);
      });

      try {
        if (getComputedStyle(parent).display === 'block') {
          parent.style.display = 'inline-flex';
          parent.style.alignItems = 'center';
          parent.style.gap = '4px';
        }
      } catch {}

      parent.insertBefore(dlBtn, menuBtn);
    }
  };

  const isReelsTabRoute = () => /^\/reels(?:\/|$)/i.test(window.location.pathname || '');

  const injectQuickCornerDownloadButton = (postContainer, bookmarkBtn) => {
    if (!postContainer || isStoriesRoute() || isReelsTabRoute()) return;
    if (postContainer.querySelector('[data-webdwnldr-ig-quick-btn="1"]')) return;

    const mediaFrame = findPostMediaFrame(postContainer, bookmarkBtn);
    if (!mediaFrame) return;
    if (mediaFrame.querySelector('[data-webdwnldr-ig-quick-btn="1"]')) return;

    try {
      if (getComputedStyle(mediaFrame).position === 'static') {
        mediaFrame.style.position = 'relative';
      }
    } catch {}

    const quickBtn = document.createElement('button');
    quickBtn.type = 'button';
    quickBtn.dataset.webdwnldrIgQuickBtn = '1';
    quickBtn.dataset.iconSize = '16';
    quickBtn.dataset.baseOpacity = '0.78';
    quickBtn.title = 'Download this image/video directly (WEBDWNLDR)';
    quickBtn.setAttribute('aria-label', 'Quick download current media');
    quickBtn.innerHTML = makeDownloadSvg(16);
    quickBtn.style.cssText = [
      'position: absolute',
      'top: 10px',
      'left: 10px',
      'z-index: 20',
      'width: 30px',
      'height: 30px',
      'border-radius: 50%',
      'background: rgba(18, 18, 18, 0.58)',
      'backdrop-filter: blur(4px)',
      '-webkit-backdrop-filter: blur(4px)',
      'border: 1px solid rgba(255, 255, 255, 0.2)',
      'color: #ffffff',
      'opacity: 0.78',
      'display: inline-flex',
      'align-items: center',
      'justify-content: center',
      'cursor: pointer',
      'padding: 0',
      'margin: 0',
      'line-height: 0',
      'box-shadow: 0 2px 8px rgba(0,0,0,0.28)',
      'transition: opacity 0.15s ease, background 0.15s ease, transform 0.15s ease'
    ].join(';');

    quickBtn.addEventListener('mouseenter', () => {
      quickBtn.style.opacity = '1';
      quickBtn.style.background = 'rgba(18, 18, 18, 0.85)';
      quickBtn.style.transform = 'scale(1.06)';
    });
    quickBtn.addEventListener('mouseleave', () => {
      if (quickBtn.dataset.busy !== '1') {
        quickBtn.style.opacity = '0.78';
      }
      quickBtn.style.background = 'rgba(18, 18, 18, 0.58)';
      quickBtn.style.transform = 'scale(1)';
    });
    const stopBubble = (e) => {
      e.stopPropagation();
    };
    quickBtn.addEventListener('mousedown', stopBubble);
    quickBtn.addEventListener('pointerdown', stopBubble);
    quickBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleDownloadButtonClick(quickBtn, { directSingleOnly: true, mediaFrame });
    });

    mediaFrame.appendChild(quickBtn);
  };

  const injectDownloadButtons = () => {
    if (window.location.href !== lastSeenHref) {
      lastSeenHref = window.location.href;
      closePopover();
    }
    if (isStoriesRoute()) {
      injectStoryDownloadButtons();
      return;
    }

    const svgs = document.querySelectorAll('svg');
    for (const svg of svgs) {
      if (svg.dataset.webdwnldrIgChecked === '0') continue;
      if (!isBookmarkSvg(svg)) {
        svg.dataset.webdwnldrIgChecked = '0';
        continue;
      }
      const bookmarkBtn = svg.closest('button, [role="button"]');
      if (!bookmarkBtn || !bookmarkBtn.parentElement) continue;

      const postContainer = findPostContainer(bookmarkBtn);
      const parent = bookmarkBtn.parentElement;
      const hasMainBtn = Boolean(
        parent.querySelector('[data-webdwnldr-ig-btn="1"]') ||
        bookmarkBtn.previousElementSibling?.dataset?.webdwnldrIgBtn === '1'
      );

      if (!postContainer.querySelector('[data-webdwnldr-ig-quick-btn="1"]')) {
        injectQuickCornerDownloadButton(postContainer, bookmarkBtn);
      }

      if (hasMainBtn) continue;

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.dataset.webdwnldrIgBtn = '1';
      dlBtn.title = 'Download post (WEBDWNLDR)';
      dlBtn.setAttribute('aria-label', 'Download post');
      dlBtn.innerHTML = DOWNLOAD_ICON_SVG;
      dlBtn.style.cssText = [
        'background: transparent',
        'border: none',
        'padding: 8px',
        'margin: 0',
        'cursor: pointer',
        'display: inline-flex',
        'align-items: center',
        'justify-content: center',
        'color: inherit',
        'line-height: 0',
        'transition: opacity 0.15s ease'
      ].join(';');

      dlBtn.addEventListener('mouseenter', () => {
        dlBtn.style.opacity = '0.6';
      });
      dlBtn.addEventListener('mouseleave', () => {
        if (dlBtn.dataset.busy !== '1') dlBtn.style.opacity = '1';
      });
      dlBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleDownloadButtonClick(dlBtn);
      });

      try {
        if (getComputedStyle(parent).display === 'block') {
          parent.style.display = 'inline-flex';
          parent.style.alignItems = 'center';
          parent.style.gap = '4px';
        }
      } catch {}

      parent.insertBefore(dlBtn, bookmarkBtn);
    }
  };

  const scheduleInject = () => {
    if (injectTimer) clearTimeout(injectTimer);
    injectTimer = setTimeout(() => {
      injectTimer = null;
      injectDownloadButtons();
    }, 150);
  };

  const observer = new MutationObserver(() => {
    if (!chrome?.runtime?.id) {
      observer.disconnect(); // Replaced by a newer copy of this script
      return;
    }
    scheduleInject();
  });

  // Remove buttons left behind by an older copy of this script (see background/reinject.js)
  document
    .querySelectorAll('[data-webdwnldr-ig-btn], [data-webdwnldr-ig-quick-btn], [data-webdwnldr-ig-story-btn], #webdwnldr-ig-popover, #webdwnldr-ig-toast')
    .forEach((el) => el.remove());

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
    injectDownloadButtons();
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      if (document.body) observer.observe(document.body, { childList: true, subtree: true });
      injectDownloadButtons();
    });
  }
  window.addEventListener('popstate', () => {
    closePopover();
    scheduleInject();
  });
})();
