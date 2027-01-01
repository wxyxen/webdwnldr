"""yt-dlp extractor plugin overriding InstagramStoryIE to support embedded relay data and GraphQL fallback."""

import json
import re


_FB_DTSG_PATTERNS = (
    r'\bdtsg"\s*:\s*\{\s*"token"\s*:\s*["\']([^"\']+)["\']',
    r'\b(?:DTSGInitData|DTSGInitialData)"\s*,\s*\[[^\]]*\]\s*,\s*\{\s*"token"\s*:\s*"([^"]+)"',
    r'"f"\s*:\s*"(\w+:\d+:\d+[^"]*)"',
)


def extract_fb_dtsg_from_html(webpage):
    """Extract Facebook/Instagram fb_dtsg CSRF token from HTML source."""
    if not webpage:
        return None
    for pattern in _FB_DTSG_PATTERNS:
        m = re.search(pattern, webpage)
        if m:
            return m.group(1)
    return None


def _iter_sjs_json_objects(webpage):
    """Yield parsed JSON dict objects from <script data-sjs> blocks."""
    if not webpage:
        return
    for raw_json in re.findall(r'<script\b[^>]*\bdata-sjs[^>]*>\s*(\{.*?\})\s*</script>', webpage, re.DOTALL):
        try:
            obj = json.loads(raw_json)
        except Exception:
            continue
        if isinstance(obj, dict):
            yield obj


def _extract_numeric_id(obj):
    """Return numeric string user ID from a user-like dict if present."""
    for key in ('pk', 'id', 'user_id', 'instagram_pk'):
        val = obj.get(key)
        if val is not None:
            s = str(val).strip()
            if s.isdigit():
                return s
    return None


def extract_user_id_from_html(webpage, username=None):
    """Extract target Instagram numeric user ID from HTML, avoiding viewer session confusion."""
    if not webpage:
        return None

    m_reel_ids = re.search(r'"reel_ids_arr"\s*:\s*\[\s*"(\d+)"', webpage)
    if m_reel_ids:
        return m_reel_ids.group(1)

    target_user = str(username or '').strip().lower()
    if target_user and target_user != 'highlights':
        for root in _iter_sjs_json_objects(webpage):
            stack = [root]
            while stack:
                node = stack.pop()
                if isinstance(node, dict):
                    if str(node.get('username') or '').strip().lower() == target_user:
                        uid = _extract_numeric_id(node)
                        if uid:
                            return uid
                    for val in node.values():
                        if isinstance(val, (dict, list)):
                            stack.append(val)
                elif isinstance(node, list):
                    for item in node:
                        if isinstance(item, (dict, list)):
                            stack.append(item)

        escaped_user = re.escape(username.strip())
        pair_patterns = (
            rf'"username"\s*:\s*"{escaped_user}"[^{{}}]{{0,400}}?"(?:pk|id|user_id|instagram_pk)"\s*:\s*"?(\d+)"?',
            rf'"(?:pk|id|user_id|instagram_pk)"\s*:\s*"?(\d+)"?[^{{}}]{{0,400}}?"username"\s*:\s*"{escaped_user}"',
        )
        for pat in pair_patterns:
            m_pair = re.search(pat, webpage, re.IGNORECASE)
            if m_pair:
                return m_pair.group(1)

    m_prof = re.search(r'"(?:profile_id|container_id)"\s*:\s*\[?\s*"(\d+)"', webpage)
    if m_prof:
        return m_prof.group(1)

    m_uid = re.search(r'"(?:user_id|instagram_pk)"\s*:\s*"?(\d+)"?', webpage)
    if m_uid:
        return m_uid.group(1)

    return None


def extract_reels_from_html(webpage):
    """Collect candidate Instagram story/highlight reel dicts from embedded <script data-sjs> JSON."""
    reels = []
    for root in _iter_sjs_json_objects(webpage):
        stack = [root]
        while stack:
            node = stack.pop()
            if isinstance(node, dict):
                for key, val in node.items():
                    if key == 'xdt_api__v1__feed__reels_media' and isinstance(val, dict):
                        rm_list = val.get('reels_media')
                        if isinstance(rm_list, list):
                            for r in rm_list:
                                if isinstance(r, dict):
                                    reels.append(r)
                    elif key == 'xdt_api__v1__feed__reels_media__connection' and isinstance(val, dict):
                        edges = val.get('edges')
                        if isinstance(edges, list):
                            for edge in edges:
                                if isinstance(edge, dict) and isinstance(edge.get('node'), dict):
                                    reels.append(edge['node'])
                    if isinstance(val, (dict, list)):
                        stack.append(val)
            elif isinstance(node, list):
                for item in node:
                    if isinstance(item, (dict, list)):
                        stack.append(item)
    return reels


def select_matching_reel(reels, user_id=None, story_id=None, username=None):
    """Select the best matching reel dict containing non-empty items."""
    candidates = [
        r for r in (reels or ())
        if isinstance(r, dict) and isinstance(r.get('items'), list) and len(r['items']) > 0
    ]
    if not candidates:
        return None

    target_story = str(story_id) if story_id is not None else ''
    target_uid = str(user_id) if user_id is not None else ''
    target_user = str(username or '').strip().lower()

    if target_user == 'highlights' and target_story:
        expected_ids = {f'highlight:{target_story}', target_story}
        for r in candidates:
            if str(r.get('id') or '') in expected_ids:
                return r

    if target_story:
        for r in candidates:
            for item in r['items']:
                if not isinstance(item, dict):
                    continue
                item_pk = str(item.get('pk') or item.get('id') or '').split('_')[0]
                if item_pk == target_story:
                    return r

    if target_uid:
        for r in candidates:
            r_id = str(r.get('id') or '')
            r_user = r.get('user') if isinstance(r.get('user'), dict) else {}
            r_uid = str(r_user.get('pk') or r_user.get('id') or '')
            if r_id == target_uid or r_uid == target_uid:
                return r

    if target_user and target_user != 'highlights':
        for r in candidates:
            r_user = r.get('user') if isinstance(r.get('user'), dict) else {}
            if str(r_user.get('username') or '').strip().lower() == target_user:
                return r

    return candidates[0]


try:
    from yt_dlp.extractor.instagram import InstagramStoryIE, _pk_to_id
    from yt_dlp.utils import (
        ExtractorError,
        filter_dict,
        str_or_none,
        traverse_obj,
        urlencode_postdata,
    )

    class _WebDwnldrInstagramStoryIE(InstagramStoryIE, plugin_name='webdwnldr'):
        """Resilient Instagram story/highlight extractor supporting HTML relay data and GraphQL fallback."""

        _LOGIN_REQUIRED_NO_COOKIES_MSG = (
            'Instagram stories require a logged-in Instagram account in Chrome '
            '(even for public profiles). Log in to instagram.com in Chrome and '
            'ensure "Use Browser Cookies" is enabled'
        )
        _LOGIN_REDIRECT_WITH_COOKIES_MSG = (
            'Instagram redirected to login (your session cookies may be expired '
            'or checkpointed). Open instagram.com in Chrome, refresh/re-login, and retry'
        )
        _API_FAILED_WITH_COOKIES_MSG = (
            'You need to log in to access this content (your Instagram session may be '
            'expired, the story may have expired, or Instagram blocked the request — '
            'try refreshing instagram.com in Chrome)'
        )

        def _real_extract(self, url):
            username, story_id = self._match_valid_url(url).group('user', 'id')
            if username == 'highlights' and not story_id:
                raise ExtractorError('Input URL is missing a highlight ID', expected=True)

            display_id = story_id or username
            story_webpage, urlh = self._download_webpage_handle(
                url,
                display_id,
                impersonate=self._can_impersonate and self._is_web_app,
            )
            if self._is_login_redirect(urlh.url):
                if not self._is_logged_in:
                    self.raise_login_required(self._LOGIN_REQUIRED_NO_COOKIES_MSG)
                self.raise_login_required(self._LOGIN_REDIRECT_WITH_COOKIES_MSG)

            user_id = None if username == 'highlights' else extract_user_id_from_html(story_webpage, username=username)

            # Source 1: Embedded <script data-sjs> relay data in initial HTML
            reel = select_matching_reel(
                extract_reels_from_html(story_webpage),
                user_id=user_id,
                story_id=story_id,
                username=username,
            )
            if reel and not user_id and username != 'highlights':
                reel_user = reel.get('user') if isinstance(reel.get('user'), dict) else {}
                user_id = str_or_none(reel_user.get('pk') or reel_user.get('id') or reel.get('id'))

            if not reel:
                if username == 'highlights':
                    story_info_url = f'highlight:{story_id}'
                else:
                    if not user_id:
                        user_webpage = self._download_webpage(
                            f'{self._BASE_URL}{username}/',
                            display_id,
                            note='Downloading user page for ID lookup',
                            impersonate=self._can_impersonate and self._is_web_app,
                            fatal=False,
                        )
                        user_id = extract_user_id_from_html(user_webpage, username=username)
                    if not user_id:
                        if not self._is_logged_in:
                            self.raise_login_required(self._LOGIN_REQUIRED_NO_COOKIES_MSG)
                        raise ExtractorError('Unable to extract user id', expected=True)
                    story_info_url = user_id

                # Source 2: GraphQL POST fallback
                fb_dtsg = extract_fb_dtsg_from_html(story_webpage)
                if not fb_dtsg:
                    main_webpage = self._download_webpage(
                        self._BASE_URL,
                        display_id,
                        note='Downloading Instagram home page for CSRF token',
                        impersonate=self._can_impersonate and self._is_web_app,
                        fatal=False,
                    )
                    fb_dtsg = extract_fb_dtsg_from_html(main_webpage)

                gql_headers = {
                    **self._api_headers,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'x-root-field-name': 'xdt_api__v1__feed__reels_media',
                }
                cookies = self._get_cookies(self._BASE_URL)
                csrf_cookie = cookies.get('csrftoken')
                if csrf_cookie and csrf_cookie.value:
                    gql_headers['X-CSRFToken'] = csrf_cookie.value

                post_data = {
                    'variables': json.dumps({
                        'reel_ids_arr': [story_info_url],
                        '__relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider': True,
                    }, separators=(',', ':')),
                    'doc_id': 29341065465524437,
                }
                if fb_dtsg:
                    post_data['fb_dtsg'] = fb_dtsg

                gql_resp = self._download_json(
                    'https://www.instagram.com/graphql/query',
                    display_id,
                    note='Downloading story metadata via GraphQL',
                    headers=gql_headers,
                    data=urlencode_postdata(post_data),
                    impersonate=self._can_impersonate and self._is_web_app,
                    errnote=False,
                    fatal=False,
                )
                gql_reels = traverse_obj(gql_resp, ('data', 'xdt_api__v1__feed__reels_media', 'reels_media', ..., {dict})) or []
                reel = select_matching_reel(
                    gql_reels,
                    user_id=user_id,
                    story_id=story_id,
                    username=username,
                )

                # Source 3: Legacy REST API fallback
                if not reel:
                    legacy_resp = self._download_json(
                        f'{self._API_BASE_URL}/feed/reels_media/?reel_ids={story_info_url}',
                        display_id,
                        errnote=False,
                        fatal=False,
                        headers=self._api_headers,
                        impersonate=self._can_impersonate and self._is_web_app,
                    )
                    reels_map = traverse_obj(legacy_resp, ('reels', {dict})) or {}
                    direct_reel = reels_map.get(story_info_url)
                    if isinstance(direct_reel, dict) and direct_reel.get('items'):
                        reel = direct_reel
                    else:
                        reel = select_matching_reel(
                            list(reels_map.values()),
                            user_id=user_id,
                            story_id=story_id,
                            username=username,
                        )

            if not reel or not reel.get('items'):
                if not self._is_logged_in:
                    self.raise_login_required(self._LOGIN_REQUIRED_NO_COOKIES_MSG)
                self.raise_login_required(self._API_FAILED_WITH_COOKIES_MSG)

            user_info = traverse_obj(reel, ('user', {dict})) or {}
            full_name = (
                traverse_obj(user_info, ('full_name', {str}))
                or traverse_obj(user_info, ('username', {str}))
                or (username if username != 'highlights' else None)
            )
            story_title = traverse_obj(reel, ('title', {str})) or f'Story by {username}'
            resolved_user_id = user_id or str_or_none(user_info.get('pk') or user_info.get('id'))

            items = traverse_obj(reel, ('items', ..., {dict})) or []
            info_data = []
            matched_story_item = False
            for item in items:
                raw_pk = str(item.get('pk') or item.get('id') or '').split('_')[0]
                if story_id and raw_pk == str(story_id):
                    matched_story_item = True

                item_copy = dict(item)
                existing_user = item_copy.get('user')
                merged_user = dict(existing_user) if isinstance(existing_user, dict) else {}
                for k, v in user_info.items():
                    merged_user.setdefault(k, v)
                item_copy['user'] = merged_user

                video_id = _pk_to_id(raw_pk) if raw_pk.isdigit() else None
                highlight_data = self._extract_product(item_copy, video_id=video_id)
                if highlight_data.get('formats'):
                    info_data.append({
                        'uploader': full_name,
                        'uploader_id': resolved_user_id,
                        'title': story_title,
                        **filter_dict(highlight_data),
                    })

            if username != 'highlights' and story_id and not self._yes_playlist(username, story_id):
                target_id = _pk_to_id(story_id)
                matched_entry = traverse_obj(info_data, (lambda _, v: v.get('id') == target_id, any))
                if matched_entry:
                    return matched_entry
                if matched_story_item:
                    raise ExtractorError('This Instagram story is a photo (no video stream available)', expected=True)
                raise ExtractorError('Requested Instagram story was not found or has expired', expected=True)

            if not info_data and items:
                raise ExtractorError('No video stories found in this reel (only photos)', expected=True)

            return self.playlist_result(info_data, playlist_id=story_id, playlist_title=story_title)
except ImportError:
    pass
