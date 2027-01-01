"""yt-dlp command building, GPU/JS runtime detection, FFmpeg progress parsing, and live salvage."""

import json
import os
import re
import shutil
import subprocess
import tempfile
import urllib.parse

from host import paths, protocol

_GPU_UNCHECKED = object()
_cached_gpu_encoder = _GPU_UNCHECKED
_IMPERSONATE_UNCHECKED = object()
_cached_impersonate_support = _IMPERSONATE_UNCHECKED

VALID_SPONSORBLOCK_CATEGORIES = (
    'sponsor',
    'intro',
    'outro',
    'selfpromo',
    'interaction',
    'preview',
    'music_offtopic',
    'filler',
)
VALID_AUDIO_FORMATS = ('mp3', 'original', 'flac', 'wav')
AUTO_SPEED_LADDER = (8, 4, 2, 1)
_PERMANENT_YTDLP_ERROR_MARKERS = (
    'unsupported url',
    'video unavailable',
    'private video',
    'has been removed',
    'members-only',
    'drm',
    'http error 400',
    'http error 404',
    'not found',
    'sign in to confirm',
    'login required',
    'you need to log in',
    'use --cookies',
    'cookies-from-browser',
    'require a logged-in',
    'this content is unreachable',
    'redirected to login',
    'is a photo',
    'only photos',
    'no video formats',
    'unable to extract',
)
_TLS_ERROR_MARKERS = (
    'ssl/tls handshake',
    '80090302',
    'schannel',
    'certificate verify failed',
    'tlsv1',
    'handshake failure',
)
_TOKEN_EXPIRED_MARKERS = (
    'http error 403',
    'http error 410',
    'http error 401',
    '403 forbidden',
    '410 gone',
    'token expired',
    'signature expired',
)
_IPV6_OR_TIMEOUT_MARKERS = (
    'timed out',
    '10060',
    '10054',
    'network is unreachable',
    'getaddrinfo',
    'connection reset',
    'urlopen error',
    'failed to establish',
)
_IMPERSONATE_CANDIDATE_MARKERS = (
    '403',
    'forbidden',
    'cloudflare',
    'ssl',
    'tls',
    'handshake',
    'impersonat',
    'too many requests',
    '429',
    '502',
    'bad gateway',
    '503',
    'service unavailable',
    '504',
    'gateway timeout',
)
_TRANSIENT_SKIP_ERROR_MARKERS = (
    '502',
    'bad gateway',
    '503',
    'service unavailable',
    '504',
    'gateway timeout',
    '429',
    'too many requests',
    'timed out',
    'connection reset',
    'remotedisconnected',
)


def is_youtube_url(url):
    """Return True if url belongs to YouTube or youtu.be."""
    try:
        url_host = (urllib.parse.urlsplit(str(url or '')).hostname or '').lower()
    except Exception:
        return False
    return (
        url_host in ('youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be')
        or url_host.endswith('.youtube.com')
    )


def detect_aria2c(base_path):
    """Return path to aria2c executable if bundled in host dir or available on PATH."""
    candidates = [os.path.join(base_path, 'aria2c.exe')]
    which_path = shutil.which('aria2c')
    if which_path:
        candidates.append(which_path)
    for candidate in candidates:
        if not candidate or not os.path.isfile(candidate):
            continue
        if os.name == 'nt' and not candidate.lower().endswith('.exe'):
            continue
        return candidate
    return None


def normalize_sponsorblock_categories(raw_categories):
    """Filter SponsorBlock category names to a deduplicated valid list, defaulting to ['sponsor']."""
    if isinstance(raw_categories, (list, tuple)):
        cleaned = []
        seen = set()
        for item in raw_categories:
            cat = str(item or '').strip().lower()
            if cat in VALID_SPONSORBLOCK_CATEGORIES and cat not in seen:
                seen.add(cat)
                cleaned.append(cat)
        if cleaned:
            return cleaned
    return ['sponsor']


def resolve_format_selector(format_type, quality, prefer_h264=False, custom_format_id='', custom_format_has_audio=False):
    """Resolve the yt-dlp -f selector, honoring a validated custom format ID when provided."""
    if format_type != 'mp3' and custom_format_id:
        if custom_format_has_audio:
            return custom_format_id
        return f'{custom_format_id}+bestaudio[ext=m4a]/{custom_format_id}+bestaudio/{custom_format_id}'
    return get_format_string(format_type, quality, prefer_h264=prefer_h264)


def detect_js_runtime(base_path):
    """Locate an installed JavaScript runtime executable for yt-dlp EJS extraction."""
    home = os.path.expanduser('~')
    runtime_specs = [
        ('deno', 'deno', [
            os.path.join(base_path, 'deno.exe'),
            os.path.join(home, '.deno', 'bin', 'deno.exe'),
        ]),
        ('node', 'node', [
            os.path.join(base_path, 'node.exe'),
            r'C:\Program Files\nodejs\node.exe',
            r'C:\Program Files (x86)\nodejs\node.exe',
        ]),
        ('bun', 'bun', [
            os.path.join(base_path, 'bun.exe'),
            os.path.join(home, '.bun', 'bin', 'bun.exe'),
        ]),
        ('quickjs', 'qjs', [
            os.path.join(base_path, 'qjs.exe'),
        ]),
    ]

    for runtime_name, which_name, extra_paths in runtime_specs:
        candidates = list(extra_paths)
        which_path = shutil.which(which_name)
        if which_path:
            candidates.append(which_path)

        for candidate in candidates:
            if not candidate or not os.path.isfile(candidate):
                continue
            if os.name == 'nt' and not candidate.lower().endswith('.exe'):
                continue
            return f'{runtime_name}:{candidate}'

    return None


def invalidate_gpu_encoder_cache():
    """Clear in-memory and on-disk GPU encoder probe cache."""
    global _cached_gpu_encoder
    _cached_gpu_encoder = _GPU_UNCHECKED
    try:
        cache_path = paths._get_gpu_cache_path()
        if cache_path and os.path.exists(cache_path):
            os.remove(cache_path)
    except OSError:
        pass


def invalidate_impersonate_cache():
    """Clear in-memory and on-disk yt-dlp impersonation support probe cache."""
    global _cached_impersonate_support
    _cached_impersonate_support = _IMPERSONATE_UNCHECKED
    try:
        cache_path = paths._get_impersonate_cache_path()
        if cache_path and os.path.exists(cache_path):
            os.remove(cache_path)
    except OSError:
        pass


def detect_impersonate_support(base_path):
    """Return True if bundled yt-dlp.exe supports Chrome browser impersonation (cached)."""
    global _cached_impersonate_support
    yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
    if not os.path.isfile(yt_dlp_path):
        return False

    norm_ytdlp = os.path.normcase(os.path.realpath(yt_dlp_path))
    try:
        st = os.stat(yt_dlp_path)
        ytdlp_stat = (st.st_size, st.st_mtime_ns)
    except OSError:
        return False

    # Ignore tiny test stubs so fake yt-dlp.exe files in unit tests never invoke or poison cache
    if ytdlp_stat[0] <= 1024:
        return False

    cache_key = (norm_ytdlp, ytdlp_stat[0], ytdlp_stat[1])
    if (
        isinstance(_cached_impersonate_support, tuple)
        and len(_cached_impersonate_support) == 2
        and _cached_impersonate_support[0] == cache_key
    ):
        return bool(_cached_impersonate_support[1])

    cache_path = paths._get_impersonate_cache_path()
    if cache_path and os.path.isfile(cache_path):
        try:
            with open(cache_path, 'r', encoding='utf-8') as f:
                cached = json.load(f)
            if (
                isinstance(cached, dict)
                and cached.get('ytdlp_path') == norm_ytdlp
                and cached.get('size') == ytdlp_stat[0]
                and cached.get('mtime_ns') == ytdlp_stat[1]
                and 'supported' in cached
            ):
                supported = bool(cached['supported'])
                _cached_impersonate_support = (cache_key, supported)
                return supported
        except Exception:
            pass

    supported = False
    try:
        probe = subprocess.run(
            [yt_dlp_path, '--list-impersonate-targets'],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        if probe.returncode == 0 and 'chrome' in (probe.stdout or '').lower():
            supported = True
    except Exception:
        supported = False

    _cached_impersonate_support = (cache_key, supported)
    if cache_path:
        try:
            cache_dir = os.path.dirname(cache_path)
            os.makedirs(cache_dir, exist_ok=True)
            tmp_fd, tmp_path = tempfile.mkstemp(prefix='ytdwnldr_imp_', suffix='.json', dir=cache_dir)
            try:
                payload = {
                    'ytdlp_path': norm_ytdlp,
                    'size': ytdlp_stat[0],
                    'mtime_ns': ytdlp_stat[1],
                    'supported': supported,
                }
                with os.fdopen(tmp_fd, 'w', encoding='utf-8') as f:
                    json.dump(payload, f)
                os.replace(tmp_path, cache_path)
            finally:
                if os.path.exists(tmp_path):
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
        except Exception:
            pass
    return supported


def detect_gpu_encoder(base_path):
    """Probe FFmpeg for a working GPU H.264 encoder (NVENC, AMF, or QSV) and cache it."""
    global _cached_gpu_encoder
    if _cached_gpu_encoder is not _GPU_UNCHECKED:
        return _cached_gpu_encoder

    ffmpeg_path = os.path.join(base_path, 'ffmpeg.exe')
    if not os.path.isfile(ffmpeg_path):
        _cached_gpu_encoder = None
        return None

    norm_ffmpeg = os.path.normcase(os.path.realpath(ffmpeg_path))
    ffmpeg_stat = None
    try:
        st = os.stat(ffmpeg_path)
        ffmpeg_stat = (st.st_size, st.st_mtime_ns)
    except OSError:
        ffmpeg_stat = None

    cache_path = paths._get_gpu_cache_path()
    if ffmpeg_stat is not None and cache_path and os.path.isfile(cache_path):
        try:
            with open(cache_path, 'r', encoding='utf-8') as f:
                cached = json.load(f)
            if (
                isinstance(cached, dict)
                and cached.get('ffmpeg_path') == norm_ffmpeg
                and cached.get('size') == ffmpeg_stat[0]
                and cached.get('mtime_ns') == ffmpeg_stat[1]
                and 'encoder' in cached
            ):
                enc_val = cached['encoder']
                if enc_val is None:
                    _cached_gpu_encoder = None
                    return None
                if isinstance(enc_val, (list, tuple)) and len(enc_val) == 2:
                    _cached_gpu_encoder = (str(enc_val[0]), str(enc_val[1]))
                    return _cached_gpu_encoder
        except Exception:
            pass

    encoders = [
        ('h264_nvenc', '-c:v h264_nvenc -preset p4 -cq 20 -pix_fmt yuv420p'),
        ('h264_amf', '-c:v h264_amf -quality balanced -pix_fmt yuv420p'),
        ('h264_qsv', '-c:v h264_qsv -preset medium -pix_fmt yuv420p'),
    ]

    detected = None
    for enc_name, enc_args in encoders:
        try:
            probe = subprocess.run(
                [
                    ffmpeg_path,
                    '-hide_banner',
                    '-loglevel', 'error',
                    '-f', 'lavfi',
                    '-i', 'color=c=black:s=256x256:d=0.1',
                    '-c:v', enc_name,
                    '-pix_fmt', 'yuv420p',
                    '-f', 'null',
                    '-',
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                creationflags=subprocess.CREATE_NO_WINDOW
            )
            if probe.returncode == 0:
                detected = (enc_name, enc_args)
                break
        except Exception:
            continue

    _cached_gpu_encoder = detected
    if ffmpeg_stat is not None and cache_path:
        try:
            cache_dir = os.path.dirname(cache_path)
            os.makedirs(cache_dir, exist_ok=True)
            tmp_fd, tmp_path = tempfile.mkstemp(prefix='ytdwnldr_gpu_', suffix='.json', dir=cache_dir)
            try:
                payload = {
                    'ffmpeg_path': norm_ffmpeg,
                    'size': ffmpeg_stat[0],
                    'mtime_ns': ffmpeg_stat[1],
                    'encoder': list(detected) if detected else None,
                }
                with os.fdopen(tmp_fd, 'w', encoding='utf-8') as f:
                    json.dump(payload, f)
                os.replace(tmp_path, cache_path)
            finally:
                if os.path.exists(tmp_path):
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
        except Exception:
            pass
    return detected


def get_format_string(format_type, quality, prefer_h264=False):
    """Return the yt-dlp format selector string for the requested format and quality."""
    if format_type == 'mp3':
        return 'bestaudio/best'

    format_selectors = []
    h264_selectors = []
    if quality == '4k':
        format_selectors = [
            'bestvideo[height<=2160][ext=mp4]+bestaudio[ext=m4a]',
            'bestvideo[height<=2160][vcodec!=vp9]+bestaudio',
            'bestvideo[height<=2160]+bestaudio',
            'bestvideo[height<=1440]+bestaudio',
            'bestvideo[height<=1080]+bestaudio',
            'best[height<=2160]',
            'best[height<=1440]',
            'best[height<=1080]'
        ]
        h264_selectors = [
            'bestvideo[height<=2160][vcodec^=avc]+bestaudio[ext=m4a]',
            'bestvideo[height<=2160][vcodec^=avc]+bestaudio',
            'bestvideo[height<=2160][vcodec*=h264]+bestaudio[ext=m4a]',
            'bestvideo[height<=1440][vcodec^=avc]+bestaudio[ext=m4a]',
            'bestvideo[height<=1440][vcodec^=avc]+bestaudio',
            'bestvideo[height<=1080][vcodec^=avc]+bestaudio[ext=m4a]',
            'bestvideo[height<=1080][vcodec^=avc]+bestaudio',
            'best[height<=2160][vcodec^=avc]',
            'best[height<=1080][vcodec^=avc]',
        ]
    elif quality == '1080p':
        format_selectors = [
            'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]',
            'bestvideo[height<=1080][vcodec!=vp9]+bestaudio',
            'bestvideo[height<=1080]+bestaudio',
            'bestvideo[height<=720]+bestaudio',
            'best[height<=1080]',
            'best[height<=720]'
        ]
        h264_selectors = [
            'bestvideo[height<=1080][vcodec^=avc]+bestaudio[ext=m4a]',
            'bestvideo[height<=1080][vcodec^=avc]+bestaudio',
            'bestvideo[height<=1080][vcodec*=h264]+bestaudio[ext=m4a]',
            'bestvideo[height<=720][vcodec^=avc]+bestaudio[ext=m4a]',
            'bestvideo[height<=720][vcodec^=avc]+bestaudio',
            'best[height<=1080][vcodec^=avc]',
            'best[height<=720][vcodec^=avc]',
        ]
    elif quality == '720p':
        format_selectors = [
            'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]',
            'bestvideo[height<=720][vcodec!=vp9]+bestaudio',
            'bestvideo[height<=720]+bestaudio',
            'bestvideo[height<=480]+bestaudio',
            'best[height<=720]',
            'best[height<=480]'
        ]
        h264_selectors = [
            'bestvideo[height<=720][vcodec^=avc]+bestaudio[ext=m4a]',
            'bestvideo[height<=720][vcodec^=avc]+bestaudio',
            'bestvideo[height<=720][vcodec*=h264]+bestaudio[ext=m4a]',
            'bestvideo[height<=480][vcodec^=avc]+bestaudio[ext=m4a]',
            'bestvideo[height<=480][vcodec^=avc]+bestaudio',
            'best[height<=720][vcodec^=avc]',
            'best[height<=480][vcodec^=avc]',
        ]

    if prefer_h264 and format_selectors:
        format_selectors = h264_selectors + format_selectors

    return '/'.join(format_selectors) + '/best' if format_selectors else 'best'


def build_subtitle_langs_arg(raw_langs):
    """Expand plain 2-3 letter ISO language codes to also match regional variants (e.g. en -> en,en-.*)."""
    tokens = [part.strip() for part in str(raw_langs or 'en').split(',') if part.strip()]
    if not tokens:
        tokens = ['en']

    expanded = []
    seen = set()
    for tok in tokens:
        if re.fullmatch(r'[a-zA-Z]{2,3}', tok) and tok.lower() != 'all':
            candidates = (tok, f'{tok}-.*')
        else:
            candidates = (tok,)
        for cand in candidates:
            if cand not in seen:
                seen.add(cand)
                expanded.append(cand)

    if '-live_chat' not in seen:
        expanded.append('-live_chat')

    return ','.join(expanded)


def _build_output_template(output_path, download_playlist, use_subtitle_folder, suggested_title='', crop_suffix='', extra_path_overhead=0):
    """Build a yt-dlp -o template bounded safely under Windows' 260-character MAX_PATH."""
    max_safe_path = max(80, 236 - max(0, int(extra_path_overhead or 0)))
    base_len = len(os.path.abspath(output_path)) + 1
    avail = max(44, max_safe_path - base_len)

    if download_playlist:
        if use_subtitle_folder:
            if avail >= 125:
                pl_id_tok, pl_id_len = '[%(playlist_id)s]', 37
            else:
                pl_id_tok, pl_id_len = '[%(playlist_id).16s]', 19
            overhead = pl_id_len + 1 + 7 + 14 + 1 + 7 + 14 + 5
            if avail - overhead >= 38:
                title_budget = avail - overhead
                pl_len = min(38, max(12, int(title_budget * 0.35)))
                dir_len = min(26, max(10, int(title_budget * 0.25)))
                file_len = min(44, max(16, title_budget - pl_len - dir_len))
                template = (
                    f'%(playlist_title).{pl_len}s {pl_id_tok}/'
                    f'%(playlist_index)s - %(title).{dir_len}s [%(id)s]/'
                    f'%(playlist_index)s - %(title).{file_len}s [%(id)s].%(ext)s'
                )
            else:
                short_overhead = pl_id_len + 1 + 18 + 1 + 26
                rem = max(20, avail - short_overhead)
                pl_len = min(32, max(8, int(rem * 0.4)))
                file_len = min(40, max(12, rem - pl_len))
                template = (
                    f'%(playlist_title).{pl_len}s {pl_id_tok}/'
                    f'%(playlist_index)s - %(id)s/'
                    f'%(playlist_index)s - %(title).{file_len}s [%(id)s].%(ext)s'
                )
        else:
            if avail >= 102:
                pl_id_tok, pl_id_len = '[%(playlist_id)s]', 37
            else:
                pl_id_tok, pl_id_len = '[%(playlist_id).16s]', 19
            overhead = pl_id_len + 1 + 7 + 14 + 5
            title_budget = max(20, avail - overhead)
            pl_len = min(48, max(10, int(title_budget * 0.42)))
            file_len = min(64, max(10, title_budget - pl_len))
            template = (
                f'%(playlist_title).{pl_len}s {pl_id_tok}/'
                f'%(playlist_index)s - %(title).{file_len}s [%(id)s].%(ext)s'
            )
    else:
        if use_subtitle_folder:
            if suggested_title:
                max_t = min(65, max(12, (avail - 2 * len(crop_suffix) - 6) // 2))
                trimmed = suggested_title[:max_t].rstrip('. ') or 'Video'
                escaped_title = trimmed.replace('%', '%%')
                template = f'{escaped_title}{crop_suffix}/{escaped_title}{crop_suffix}.%(ext)s'
            else:
                max_t = min(65, max(12, (avail - 2 * (14 + len(crop_suffix)) - 6) // 2))
                template = f'%(title).{max_t}s [%(id)s]{crop_suffix}/%(title).{max_t}s [%(id)s]{crop_suffix}.%(ext)s'
        else:
            if suggested_title:
                max_t = min(100, max(16, avail - len(crop_suffix) - 5))
                trimmed = suggested_title[:max_t].rstrip('. ') or 'Video'
                escaped_title = trimmed.replace('%', '%%')
                template = f'{escaped_title}{crop_suffix}.%(ext)s'
            else:
                max_t = min(100, max(16, avail - len(crop_suffix) - 19))
                template = f'%(title).{max_t}s [%(id)s]{crop_suffix}.%(ext)s'

    return os.path.join(output_path, template)


def add_flag_before_separator(cmd, *flags):
    """Return a copy of cmd with flags inserted before the '--' URL separator."""
    updated = list(cmd)
    insert_at = updated.index('--') if '--' in updated else len(updated)
    updated[insert_at:insert_at] = list(flags)
    return updated


def set_http_chunk_size(cmd, size_str):
    """Update existing --http-chunk-size or insert it before '--'."""
    updated = list(cmd)
    for idx, tok in enumerate(updated):
        if tok == '--http-chunk-size' and idx + 1 < len(updated):
            updated[idx + 1] = str(size_str)
            return updated
    return add_flag_before_separator(updated, '--http-chunk-size', str(size_str))


def strip_aria2c_args(cmd, chunk_size='10M'):
    """Remove external aria2c downloader flags and ensure native yt-dlp HTTP chunking."""
    stripped = []
    i = 0
    while i < len(cmd):
        tok = cmd[i]
        if tok == '--downloader' and i + 1 < len(cmd):
            dl_name = os.path.basename(str(cmd[i + 1])).lower()
            if 'aria2c' in dl_name:
                i += 2
                continue
        if tok == '--downloader-args' and i + 1 < len(cmd):
            if str(cmd[i + 1]).lower().startswith('aria2c:'):
                i += 2
                continue
        stripped.append(tok)
        i += 1

    if '--http-chunk-size' not in stripped:
        stripped = add_flag_before_separator(stripped, '--http-chunk-size', str(chunk_size))
    return stripped


def next_downshift_speed(current_speed):
    """Return the next smaller speed rung in AUTO_SPEED_LADDER, or None if already <= 1."""
    try:
        cur = int(current_speed)
    except (TypeError, ValueError):
        return None
    for step in AUTO_SPEED_LADDER:
        if step < cur:
            return step
    return None


def is_permanent_ytdlp_error(error_lines):
    """Return True when error lines indicate a permanent non-speed failure."""
    joined = ' '.join(str(ln or '') for ln in (error_lines or ())).lower()
    return any(marker in joined for marker in _PERMANENT_YTDLP_ERROR_MARKERS)


def is_tls_error_lines(lines):
    """Return True when output lines indicate a TLS/SSL handshake failure."""
    joined = ' '.join(str(ln or '') for ln in (lines or ())).lower()
    return any(marker in joined for marker in _TLS_ERROR_MARKERS)


def is_token_expired_error(error_lines):
    """Return True when error lines indicate an expired token or authorization rejection."""
    joined = ' '.join(str(ln or '') for ln in (error_lines or ())).lower()
    return any(marker in joined for marker in _TOKEN_EXPIRED_MARKERS)


def is_ipv6_or_network_timeout_error(lines):
    """Return True when output lines indicate a socket timeout or IPv6/network routing error."""
    joined = ' '.join(str(ln or '') for ln in (lines or ())).lower()
    return any(marker in joined for marker in _IPV6_OR_TIMEOUT_MARKERS)


def is_impersonate_candidate_error(lines):
    """Return True when output lines suggest anti-bot/TLS filtering recoverable via browser impersonation."""
    joined = ' '.join(str(ln or '') for ln in (lines or ())).lower()
    return any(marker in joined for marker in _IMPERSONATE_CANDIDATE_MARKERS)


def is_transient_skip_error_lines(lines):
    """Return True when output lines show transient gateway/rate-limit/connection errors behind skipped fragments."""
    joined = ' '.join(str(ln or '') for ln in (lines or ())).lower()
    return any(marker in joined for marker in _TRANSIENT_SKIP_ERROR_MARKERS)


def parse_ytdlp_progress_line(line):
    """Parse percentage, speed, ETA, and fragment index/total from yt-dlp or aria2c stdout progress lines."""
    percentage = None
    speed = ''
    eta = ''
    frag_index = None
    frag_total = None
    text = str(line or '')

    if '[download]' in text and '%' in text:
        pct_m = re.search(r'(\d+(?:\.\d+)?)%', text)
        if pct_m:
            percentage = float(pct_m.group(1))
        frag_m = re.search(r'\(frag\s+(\d+)/(\d+)\)', text, re.IGNORECASE)
        if frag_m:
            frag_index = int(frag_m.group(1))
            frag_total = int(frag_m.group(2))
            if frag_total > 0 and '~' in text:
                percentage = round(min(99.9, max(0.0, (frag_index / frag_total) * 100.0)), 1)
        spd_m = re.search(r'\bat\s+([^\s]+/s)', text)
        if spd_m:
            cand = spd_m.group(1).strip()
            if not cand.lower().startswith(('unknown', 'n/a', '~')):
                speed = cand
        eta_m = re.search(r'\bETA\s+([^\s]+)', text)
        if eta_m:
            cand_eta = eta_m.group(1).strip()
            if cand_eta.lower() not in ('unknown', 'n/a', '--:--'):
                eta = cand_eta
    elif '[#' in text and '%' in text:
        aria_pct = re.search(r'\[#[0-9a-f]+\s+.*?\((\d+)%\)', text, re.IGNORECASE)
        if aria_pct:
            percentage = float(aria_pct.group(1))
        aria_spd = re.search(r'\bDL:([^\s\]]+)', text, re.IGNORECASE)
        if aria_spd:
            cand = aria_spd.group(1).strip()
            if cand and not cand.endswith('/s'):
                cand = f'{cand}/s'
            speed = cand
        aria_eta = re.search(r'\bETA:([^\s\]]+)', text, re.IGNORECASE)
        if aria_eta:
            eta = aria_eta.group(1).strip()

    return {
        'percentage': percentage,
        'speed': speed,
        'eta': eta,
        'frag_index': frag_index,
        'frag_total': frag_total,
    }


def set_concurrency_args(cmd, new_speed):
    """Return an updated command list tuned for new_speed (1..8)."""
    target = max(1, min(8, int(new_speed)))
    chunk_by_speed = {4: '4M', 2: '2M', 1: '1M'}
    if target <= 1:
        has_aria2c = any(
            cmd[idx] == '--downloader'
            and idx + 1 < len(cmd)
            and 'aria2c' in os.path.basename(str(cmd[idx + 1])).lower()
            for idx in range(len(cmd))
        )
        base = strip_aria2c_args(cmd, chunk_size='1M') if has_aria2c else list(cmd)
        updated = []
        i = 0
        while i < len(base):
            if base[i] == '--concurrent-fragments' and i + 1 < len(base):
                i += 2
                continue
            updated.append(base[i])
            i += 1
        if '--downloader' not in updated:
            updated = set_http_chunk_size(updated, '1M')
        return updated

    updated = list(cmd)
    i = 0
    while i < len(updated):
        if updated[i] == '--concurrent-fragments' and i + 1 < len(updated):
            updated[i + 1] = str(target)
            i += 2
            continue
        if updated[i] == '--downloader-args' and i + 1 < len(updated):
            val = str(updated[i + 1])
            if val.lower().startswith('aria2c:'):
                val = re.sub(r'-x\s+\d+\s+-s\s+\d+', f'-x {target} -s {target}', val)
                updated[i + 1] = val
            i += 2
            continue
        i += 1
    if '--downloader' not in updated and target in chunk_by_speed:
        updated = set_http_chunk_size(updated, chunk_by_speed[target])
    return updated


def _inject_ffmpeg_output_muxer(cmd, muxer_fmt):
    """Ensure yt-dlp passes -f <muxer_fmt> on ffmpeg output for non-standard URL extensions."""
    flag = f'-f {muxer_fmt}'
    for idx, tok in enumerate(cmd):
        if tok == '--downloader-args' and idx + 1 < len(cmd):
            val = cmd[idx + 1]
            if not val.startswith(('ffmpeg:', 'ffmpeg_o:')):
                continue
            if flag in val:
                return
            if val.startswith('ffmpeg:'):
                cmd[idx + 1] = f'ffmpeg_o:{val[len("ffmpeg:"):]} {flag}'
            else:
                cmd[idx + 1] = f'{val} {flag}'
            return

    insert_at = cmd.index('--') if '--' in cmd else len(cmd)
    cmd[insert_at:insert_at] = ['--downloader-args', f'ffmpeg_o:-stats -stats_period 0.5 {flag}']


def build_download_command(message, base_path, output_path, cookie_file_path=None, header_config_path=None, temp_dir=None):
    """Build the validated yt-dlp argument list and download metadata."""
    url = str(message.get('url') or '').strip()
    if not (url.startswith('http://') or url.startswith('https://')):
        raise ValueError('Invalid URL: must start with http:// or https://')

    format_type = message.get('format', 'mp4')
    raw_audio_format = str(message.get('audioFormat') or 'mp3').strip().lower()
    audio_format = raw_audio_format if raw_audio_format in VALID_AUDIO_FORMATS else 'mp3'
    quality = message.get('quality', '1080p')
    prefer_h264 = bool(message.get('preferH264', False))
    include_subtitles = bool(message.get('includeSubtitles', False))
    embed_subtitles = bool(message.get('embedSubtitles', False))
    subtitle_langs = str(message.get('subtitleLangs') or 'en').strip()
    download_playlist = bool(message.get('downloadPlaylist', False))
    skip_sponsors = bool(message.get('skipSponsors', False))
    sponsor_categories = normalize_sponsorblock_categories(message.get('sponsorBlockCategories'))
    embed_chapters = bool(message.get('embedChapters', False))
    raw_custom_format = str(message.get('customFormatId') or '').strip()
    custom_format_id = raw_custom_format if re.fullmatch(r'[A-Za-z0-9_+./-]{1,64}', raw_custom_format) else ''
    custom_format_has_audio = bool(message.get('customFormatHasAudio', False))
    enable_cropping = bool(message.get('enableCropping', False))
    exact_cut = bool(message.get('exactCut', False))
    crop_start = str(message.get('cropStart') or '').strip()
    crop_end = str(message.get('cropEnd') or '').strip()
    live_from_start = bool(message.get('liveFromStart', False))
    live_duration_str = str(message.get('liveDuration') or '').strip()
    is_live_hint = bool(message.get('isLiveStream', False))
    live_duration_seconds = None
    if live_duration_str:
        live_duration_seconds = paths.parse_time_to_seconds(live_duration_str)
        if live_duration_seconds is None or live_duration_seconds <= 0:
            raise ValueError('Invalid live duration format. Use ss, mm:ss, or hh:mm:ss')
    custom_headers = paths.sanitize_custom_headers(message.get('customHeaders'))
    is_sniffed_stream = bool(message.get('isSniffedStream', False))
    sniffed_stream_kind = str(message.get('sniffedStreamKind') or '').strip().lower()
    is_hls_stream = (sniffed_stream_kind == 'hls') or ('.m3u8' in url.lower())
    has_disguised_ext = paths.has_disguised_media_ext(url)
    suggested_title = paths.sanitize_suggested_title(message.get('suggestedTitle'))

    yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
    cmd = [yt_dlp_path]

    js_runtime = detect_js_runtime(base_path)
    if js_runtime:
        cmd.extend(['--js-runtimes', js_runtime])

    for hdr_key, hdr_val in custom_headers.items():
        if header_config_path and hdr_key.lower() == 'cookie':
            continue
        cmd.extend(['--add-headers', f'{hdr_key}:{hdr_val}'])
    if header_config_path:
        cmd.extend(['--config-locations', header_config_path])

    is_youtube = is_youtube_url(url)
    is_live_mode = bool(is_live_hint or live_from_start or live_duration_seconds)
    try:
        url_host = (urllib.parse.urlsplit(url).hostname or '').lower()
    except Exception:
        url_host = ''
    domain_profile = message.get('domainProfile') if isinstance(message.get('domainProfile'), dict) else {}
    force_ipv4 = bool(message.get('forceIpv4', False)) or bool(domain_profile.get('forceIpv4', False))
    raw_impersonate = (not is_youtube) and (
        bool(message.get('impersonateBrowser', False)) or bool(domain_profile.get('impersonate', False))
    )
    use_impersonate = bool(raw_impersonate and detect_impersonate_support(base_path))

    cmd.extend([
        '--socket-timeout', '20',
        '--extractor-retries', '5',
        '--retry-sleep', 'extractor:exp=2:15',
        '--retry-sleep', 'file_access:1',
    ])
    if is_hls_stream and not is_youtube:
        cmd.extend([
            '--retries', '6',
            '--fragment-retries', '6',
            '--retry-sleep', 'http:exp=2:15',
            '--retry-sleep', 'fragment:exp=2:20',
        ])
    elif not is_youtube:
        cmd.extend([
            '--retries', '8',
            '--fragment-retries', '10',
            '--retry-sleep', 'http:exp=2:15',
            '--retry-sleep', 'fragment:exp=2:20',
        ])
    else:
        cmd.extend([
            '--retries', '15',
            '--fragment-retries', '20',
            '--retry-sleep', 'http:exp=1:15',
            '--retry-sleep', 'fragment:exp=2:25',
        ])

    if force_ipv4:
        cmd.append('--force-ipv4')
    if use_impersonate:
        cmd.extend(['--impersonate', 'chrome'])

    raw_speed = message.get('concurrentFragments', 'auto')
    if raw_speed is None or str(raw_speed).strip().lower() in ('', 'auto'):
        auto_speed = True
        concurrent_fragments = 8
    else:
        try:
            raw_frags = int(raw_speed)
            auto_speed = False
        except (TypeError, ValueError):
            raw_frags = 8
            auto_speed = True
        concurrent_fragments = max(1, min(8, raw_frags))

    if auto_speed:
        try:
            profile_max = int(domain_profile.get('maxSpeed'))
            if 1 <= profile_max <= 8:
                concurrent_fragments = min(concurrent_fragments, profile_max)
        except (TypeError, ValueError):
            pass

    if not is_youtube and not is_live_mode and concurrent_fragments > 1:
        cmd.extend(['--concurrent-fragments', str(concurrent_fragments)])

    if cookie_file_path:
        cmd.extend(['--cookies', cookie_file_path])

    if is_hls_stream:
        cmd.extend(['--downloader-args', paths.HLS_FFMPEG_INPUT_ARGS])

    # Handle cropping natively via --download-sections (default: fast lossless stream copy)
    has_crop_range = enable_cropping and bool(crop_start or crop_end)
    start_seconds = 0
    end_seconds = None
    crop_duration = None
    gpu_encoder_name = None

    if has_crop_range:
        if crop_start:
            start_seconds = paths.parse_time_to_seconds(crop_start)
            if start_seconds is None:
                raise ValueError('Invalid start time format. Use ss, mm:ss, or hh:mm:ss')

        if crop_end:
            end_seconds = paths.parse_time_to_seconds(crop_end)
            if end_seconds is None:
                raise ValueError('Invalid end time format. Use ss, mm:ss, or hh:mm:ss')

        if end_seconds is not None and start_seconds >= end_seconds:
            raise ValueError('Start time must be before end time')

        if end_seconds is not None:
            crop_duration = end_seconds - start_seconds

        section_spec = f'*{start_seconds}-{end_seconds}' if end_seconds is not None else f'*{start_seconds}-inf'
        cmd.extend(['--download-sections', section_spec])

        if exact_cut:
            cmd.append('--force-keyframes-at-cuts')
            if format_type == 'mp4':
                gpu_info = detect_gpu_encoder(base_path)
                if gpu_info:
                    gpu_encoder_name, gpu_args = gpu_info
                    cmd.extend(['--downloader-args', f'ffmpeg_o:-stats -stats_period 0.5 {gpu_args}'])
                else:
                    cmd.extend(['--downloader-args', 'ffmpeg:-stats -stats_period 0.5'])
            else:
                cmd.extend(['--downloader-args', 'ffmpeg:-stats -stats_period 0.5'])
        else:
            cmd.extend(['--downloader-args', 'ffmpeg:-stats -stats_period 0.5'])

        if has_disguised_ext:
            muxer_fmt = 'matroska' if format_type == 'mp3' else 'mp4'
            _inject_ffmpeg_output_muxer(cmd, muxer_fmt)

    aria2c_path = None
    skip_aria2c = use_impersonate or bool(domain_profile.get('skipAria2c', False))
    if not is_youtube and not has_crop_range and not is_live_mode and not is_hls_stream and not skip_aria2c:
        if concurrent_fragments >= 2:
            aria2c_path = detect_aria2c(base_path)
        if aria2c_path:
            aria_conns = max(2, min(8, concurrent_fragments))
            cmd.extend([
                '--downloader', aria2c_path,
                '--downloader-args',
                f'aria2c:-x {aria_conns} -s {aria_conns} -k 1M --file-allocation=none --console-log-level=warn --summary-interval=1 --timeout=20 --connect-timeout=15 --lowest-speed-limit=15K --max-tries=5 --retry-wait=3',
            ])
        else:
            chunk_map = {4: '4M', 2: '2M', 1: '1M'}
            cmd.extend(['--http-chunk-size', chunk_map.get(concurrent_fragments, '10M')])
    elif not is_youtube and not has_crop_range and not is_live_mode and not is_hls_stream and skip_aria2c:
        chunk_map = {4: '4M', 2: '2M', 1: '1M'}
        cmd.extend(['--http-chunk-size', chunk_map.get(concurrent_fragments, '10M')])

    # Extra per-video folder is only needed when keeping external .srt files alongside the video
    use_subtitle_folder = (format_type == 'mp4' and include_subtitles and not embed_subtitles)
    crop_suffix = paths.format_crop_filename_suffix(start_seconds, end_seconds) if (not download_playlist and has_crop_range) else ''
    extra_overhead = (len(os.path.basename(os.path.normpath(temp_dir))) + 1) if temp_dir else 0
    output_template = _build_output_template(
        output_path,
        download_playlist=download_playlist,
        use_subtitle_folder=use_subtitle_folder,
        suggested_title=suggested_title,
        crop_suffix=crop_suffix,
        extra_path_overhead=extra_overhead,
    )

    if temp_dir:
        rel_template = os.path.relpath(output_template, output_path)
        cmd.extend(['-P', f'home:{output_path}', '-P', f'temp:{temp_dir}'])
        if format_type == 'mp4' and include_subtitles and embed_subtitles:
            cmd.extend(['-P', f'subtitle:{temp_dir}'])
        cmd.extend(['-o', rel_template])
    else:
        cmd.extend(['-o', output_template])
    cmd.extend(['--ffmpeg-location', base_path])
    cmd.extend([
        '--no-simulate',
        '--no-quiet',
        '--progress',
        '--newline',
        '--print', 'before_dl:YTDWNLDR_DURATION:%(duration)s',
        '--print', 'before_dl:YTDWNLDR_IS_LIVE:%(is_live)s',
        '--print', 'after_move:YTDWNLDR_FILEPATH:%(filepath)s',
    ])
    if download_playlist:
        cmd.extend(['--print', 'before_dl:YTDWNLDR_ITEM:%(playlist_autonumber)s|%(n_entries)s|%(title).80s'])

    if live_from_start:
        cmd.append('--live-from-start')

    if is_live_hint or live_from_start or live_duration_seconds:
        cmd.append('--hls-use-mpegts')
        if not has_crop_range:
            if live_duration_seconds and not live_from_start:
                cmd.extend(['--downloader-args', f'ffmpeg_o:-t {live_duration_seconds} -stats -stats_period 0.5 -flush_packets 1'])
            else:
                cmd.extend(['--downloader-args', 'ffmpeg_o:-stats -stats_period 0.5 -flush_packets 1'])

    if format_type == 'mp4' and include_subtitles:
        cleaned_langs = build_subtitle_langs_arg(subtitle_langs)
        if embed_subtitles:
            cmd.extend([
                '--embed-subs',
                '--write-subs',
                '--write-auto-subs',
                '--sub-langs', cleaned_langs,
                '--sub-format', 'srt/best',
                '--convert-subs', 'srt',
            ])
        else:
            cmd.extend([
                '--write-subs',
                '--write-auto-subs',
                '--sub-langs', cleaned_langs,
                '--sub-format', 'srt/best',
                '--convert-subs', 'srt',
            ])

    if format_type == 'mp3':
        if audio_format == 'original':
            cmd.extend([
                '-x',
                '--embed-thumbnail',
                '--convert-thumbnails', 'jpg',
                '--embed-metadata',
            ])
        elif audio_format == 'flac':
            cmd.extend([
                '-x',
                '--audio-format', 'flac',
                '--embed-thumbnail',
                '--convert-thumbnails', 'jpg',
                '--embed-metadata',
            ])
        elif audio_format == 'wav':
            cmd.extend([
                '-x',
                '--audio-format', 'wav',
                '--embed-metadata',
            ])
        else:
            quality_map = {'320kbps': '320K', '256kbps': '256K', '192kbps': '192K'}
            audio_quality_arg = quality_map.get(quality, '192K')
            cmd.extend([
                '-x',
                '--audio-format', 'mp3',
                '--audio-quality', audio_quality_arg,
                '--embed-thumbnail',
                '--convert-thumbnails', 'jpg',
                '--embed-metadata',
            ])
    else:
        cmd.extend(['--merge-output-format', 'mp4'])
        if has_disguised_ext:
            cmd.extend(['--remux-video', 'mp4'])
        cmd.extend(['-f', resolve_format_selector(
            'mp4',
            quality,
            prefer_h264=prefer_h264,
            custom_format_id=custom_format_id,
            custom_format_has_audio=custom_format_has_audio,
        )])

    if embed_chapters:
        cmd.append('--embed-chapters')

    if skip_sponsors and is_youtube:
        cmd.extend(['--sponsorblock-remove', ','.join(sponsor_categories)])

    cmd.append('--yes-playlist' if download_playlist else '--no-playlist')
    cmd.extend(['--', url])

    meta = {
        'url': url,
        'is_youtube': is_youtube,
        'auto_speed': auto_speed,
        'concurrent_fragments': concurrent_fragments,
        'aria2c_path': aria2c_path,
        'info_json_path': None,
        'format_type': format_type,
        'audio_format': audio_format,
        'quality': quality,
        'prefer_h264': prefer_h264,
        'include_subtitles': include_subtitles,
        'embed_subtitles': embed_subtitles,
        'download_playlist': download_playlist,
        'skip_sponsors': skip_sponsors,
        'sponsor_categories': sponsor_categories,
        'embed_chapters': embed_chapters,
        'custom_format_id': custom_format_id,
        'custom_format_has_audio': custom_format_has_audio,
        'has_crop_range': has_crop_range,
        'start_seconds': start_seconds,
        'end_seconds': end_seconds,
        'crop_duration': crop_duration,
        'exact_cut': exact_cut,
        'gpu_encoder_name': gpu_encoder_name,
        'crop_start': crop_start,
        'crop_end': crop_end,
        'live_from_start': live_from_start,
        'live_duration_seconds': live_duration_seconds,
        'is_live_hint': is_live_hint,
        'custom_headers': custom_headers,
        'header_config_path': header_config_path,
        'is_sniffed_stream': is_sniffed_stream,
        'is_hls_stream': is_hls_stream,
        'detected_hls': False,
        'has_disguised_ext': has_disguised_ext,
        'detected_nonstandard_ext': False,
        'cookie_file_path': cookie_file_path,
        'suggested_title': suggested_title,
        'temp_dir': temp_dir,
        'domain_profile': domain_profile,
        'force_ipv4': force_ipv4,
        'use_impersonate': use_impersonate,
        'url_host': url_host,
    }
    return cmd, meta


def _is_verbose_ffmpeg_line(raw_line, stripped_line):
    """Detect verbose FFmpeg metadata/stream headers meant for the logs console only."""
    lower = stripped_line.lower()
    if 'error' in lower and '0 decode errors' not in lower:
        return False

    if raw_line[:1] in (' ', '\t'):
        return True

    ffmpeg_prefixes = (
        'Input #',
        'Output #',
        'Stream mapping:',
        'Press [q]',
        'ffmpeg stats and',
        'frame=',
        'size=',
        '[mp4 @',
        '[mov,mp4',
        '[matroska',
        '[out#',
        '[in#',
        '[vist#',
        '[aist#',
        '[vost#',
        '[aost#',
        '[vf#',
        '[af#',
        '[AVIOContext',
        '[h264_nvenc',
        '[h264_amf',
        '[h264_qsv',
        '[aac @',
        '[lib',
    )
    return stripped_line.startswith(ffmpeg_prefixes)


def format_ffmpeg_size(value_str, unit_str):
    """Format an FFmpeg size reading (e.g. 64512 KiB) into KB, MB, or GB."""
    try:
        val = float(value_str)
    except (TypeError, ValueError):
        return ''
    if val <= 0:
        return ''
    unit = (unit_str or '').lower()
    if unit.startswith('g'):
        mb = val * 1024.0
    elif unit.startswith('m'):
        mb = val
    else:
        mb = val / 1024.0
    if mb >= 1024.0:
        return f'{mb / 1024.0:.2f} GB'
    if mb >= 1.0:
        return f'{mb:.1f} MB'
    return f'{int(round(mb * 1024.0))} KB'


def _handle_ffmpeg_line(
    raw_line,
    line,
    crop_duration,
    exact_cut=False,
    playlist_progress=None,
    is_live=False,
    live_duration=None,
    on_elapsed=None,
):
    """Process FFmpeg progress/verbose lines and emit status updates. Returns True if handled."""
    ffmpeg_time_match = re.search(r'time=(-?\d+):(\d{2}):(\d{2}(?:\.\d+)?)', line)
    if ffmpeg_time_match:
        hours = int(ffmpeg_time_match.group(1))
        mins = int(ffmpeg_time_match.group(2))
        secs = float(ffmpeg_time_match.group(3))
        elapsed = hours * 3600 + mins * 60 + secs

        if elapsed < 0:
            protocol.send_message({'status': 'progress', 'rawLine': line, 'logOnly': True})
            return True

        if callable(on_elapsed):
            on_elapsed(elapsed)

        speed_match = re.search(r'speed=\s*([^\s]+)', line)
        speed_str = speed_match.group(1) if (speed_match and speed_match.group(1) != 'N/A') else ''

        size_match = re.search(r'\bL?size=\s*(\d+(?:\.\d+)?)\s*([KMG]i?B)', line, re.IGNORECASE)
        size_str = format_ffmpeg_size(size_match.group(1), size_match.group(2)) if size_match else ''

        target_duration = live_duration if (is_live and live_duration and live_duration > 0) else crop_duration
        if is_live:
            prefix = 'Recording live'
        elif exact_cut:
            prefix = 'Downloading & encoding clip'
        else:
            prefix = 'Downloading clip'

        percentage = None
        if target_duration and target_duration > 0:
            percentage = min(99.9, max(0.0, round((elapsed / target_duration) * 100.0, 1)))
            display_msg = f'{prefix}: {paths.format_seconds_hms(elapsed)} / {paths.format_seconds_hms(target_duration)} ({percentage:.1f}%)'
        else:
            display_msg = f'{prefix}: {paths.format_seconds_hms(elapsed)}'

        if speed_str:
            display_msg += f' @ {speed_str}'
        if size_str:
            display_msg += f' \u2022 {size_str}'

        msg_payload = {
            'status': 'progress',
            'message': display_msg,
            'rawLine': line,
            'percentage': percentage
        }
        if playlist_progress is not None:
            msg_payload['playlistProgress'] = playlist_progress
        if is_live:
            msg_payload['isLive'] = True
            msg_payload['liveElapsed'] = paths.format_seconds_hms(elapsed)
            if size_str:
                msg_payload['liveSize'] = size_str
        protocol.send_message(msg_payload)
        return True

    if _is_verbose_ffmpeg_line(raw_line, line):
        protocol.send_message({'status': 'progress', 'rawLine': line, 'logOnly': True})
        return True

    return False


def _salvage_live_recording(output_path, items_before, tracked_destinations, meta, base_path, temp_dir=None):
    """Remux captured live stream or partial files into a playable MP4/MP3 and clean up temp parts."""
    ignore_exts = {'.ytdl', '.srt', '.vtt', '.jpg', '.jpeg', '.png', '.webp', '.json', '.txt', '.ytpart'}
    candidates = []
    seen = set()

    def add_candidate(path):
        if not path:
            return
        abs_p = os.path.abspath(path)
        key = os.path.normcase(abs_p)
        if key in seen or not os.path.isfile(abs_p):
            return
        name = os.path.basename(abs_p)
        lower_name = name.lower()
        if '.part-' in lower_name:
            return
        check_name = name[:-5] if lower_name.endswith('.part') else name
        ext = os.path.splitext(check_name)[1].lower()
        if ext in ignore_exts:
            return
        try:
            if os.path.getsize(abs_p) <= 0:
                return
        except OSError:
            return
        seen.add(key)
        candidates.append(abs_p)

    for dest in (tracked_destinations or []):
        add_candidate(dest)
        add_candidate(f'{dest}.part')

    if temp_dir and os.path.isdir(temp_dir):
        try:
            for root, _, files in os.walk(temp_dir):
                for fname in sorted(files):
                    add_candidate(os.path.join(root, fname))
        except OSError:
            pass
    elif output_path and os.path.isdir(output_path):
        try:
            new_items = sorted(set(os.listdir(output_path)) - set(items_before or ()))
        except OSError:
            new_items = []
        for name in new_items:
            item_path = os.path.join(output_path, name)
            if os.path.isfile(item_path):
                add_candidate(item_path)
            elif os.path.isdir(item_path):
                try:
                    for root, _, files in os.walk(item_path):
                        for fname in sorted(files):
                            add_candidate(os.path.join(root, fname))
                except OSError:
                    pass

    if not candidates:
        return None, 'No recorded video data found to save.'

    ffmpeg_path = os.path.join(base_path, 'ffmpeg.exe')
    if not os.path.isfile(ffmpeg_path):
        return None, 'ffmpeg.exe not found to finalize live recording.'

    first_name = os.path.basename(candidates[0])
    if first_name.lower().endswith('.part'):
        first_name = first_name[:-5]
    stem = os.path.splitext(first_name)[0]
    stem = re.sub(r'\.f[A-Za-z0-9_-]+$', '', stem).rstrip('. ')
    if not stem:
        stem = 'Live Recording'

    format_type = meta.get('format_type', 'mp4')
    audio_format = meta.get('audio_format', 'mp3')

    if format_type == 'mp3':
        audio_exts = {'.m4a', '.opus', '.aac', '.ogg', '.mp3', '.webm', '.flac', '.wav'}
        src = candidates[0]
        for cand in candidates:
            cname = os.path.basename(cand)
            if cname.lower().endswith('.part'):
                cname = cname[:-5]
            if os.path.splitext(cname)[1].lower() in audio_exts:
                src = cand
                break

        src_clean = os.path.basename(src)
        if src_clean.lower().endswith('.part'):
            src_clean = src_clean[:-5]
        src_ext = os.path.splitext(src_clean)[1].lstrip('.').lower()

        if audio_format == 'flac':
            final_ext = 'flac'
        elif audio_format == 'wav':
            final_ext = 'wav'
        elif audio_format == 'original':
            final_ext = src_ext if src_ext in ('m4a', 'opus', 'aac', 'ogg', 'mp3', 'flac', 'wav') else 'm4a'
        else:
            final_ext = 'mp3'

        final_path = paths.get_unique_filepath(os.path.join(output_path, f'{stem}.{final_ext}'))
        if audio_format == 'flac':
            ff_cmd = [
                ffmpeg_path, '-y', '-hide_banner', '-loglevel', 'error',
                '-i', src, '-vn', '-c:a', 'flac', final_path,
            ]
        elif audio_format == 'wav':
            ff_cmd = [
                ffmpeg_path, '-y', '-hide_banner', '-loglevel', 'error',
                '-i', src, '-vn', '-c:a', 'pcm_s16le', final_path,
            ]
        elif audio_format == 'original':
            codec_args = ['-c:a', 'copy'] if src_ext == final_ext else ['-c:a', 'aac', '-b:a', '192k']
            ff_cmd = [
                ffmpeg_path, '-y', '-hide_banner', '-loglevel', 'error',
                '-i', src, '-vn', *codec_args, final_path,
            ]
        else:
            bitrate_map = {'320kbps': '320k', '256kbps': '256k', '192kbps': '192k'}
            ff_cmd = [
                ffmpeg_path, '-y', '-hide_banner', '-loglevel', 'error',
                '-i', src,
                '-vn', '-c:a', 'libmp3lame',
                '-b:a', bitrate_map.get(meta.get('quality'), '192k'),
                final_path,
            ]
    else:
        final_path = paths.get_unique_filepath(os.path.join(output_path, f'{stem}.mp4'))
        selected = candidates[:2]
        ff_cmd = [ffmpeg_path, '-y', '-hide_banner', '-loglevel', 'error']
        for cand in selected:
            ff_cmd.extend(['-i', cand])
        ff_cmd.extend(['-c', 'copy', '-movflags', '+faststart', final_path])

    try:
        res = subprocess.run(
            ff_cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=60,
            creationflags=subprocess.CREATE_NO_WINDOW
        )
    except subprocess.TimeoutExpired:
        if os.path.exists(final_path):
            try:
                os.remove(final_path)
            except OSError:
                pass
        return None, 'Timed out while finalizing live recording.'
    except Exception as err:
        return None, str(err)

    if res.returncode == 0 and os.path.isfile(final_path) and os.path.getsize(final_path) > 0:
        paths._cleanup_stopped_download_artifacts(output_path, items_before, tracked_destinations, [final_path], temp_dir=temp_dir)
        return final_path, None

    if os.path.exists(final_path):
        try:
            os.remove(final_path)
        except OSError:
            pass
    err_detail = (res.stderr or 'Could not finalize live recording.').strip()
    if len(err_detail) > 200:
        err_detail = err_detail[:197] + '...'
    return None, err_detail
