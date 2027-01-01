"""Path resolution, validation, recent-files registry, time parsing, and cleanup helpers."""

import json
import os
import re
import shlex
import shutil
import tempfile
import threading
import time
import urllib.parse

try:
    import msvcrt
except ImportError:
    msvcrt = None

_recent_files_thread_lock = threading.Lock()

HLS_FFMPEG_INPUT_ARGS = 'ffmpeg_i:-f hls -allowed_extensions ALL -extension_picky 0 -http_persistent 1 -multiple_requests 1'
DISGUISED_MEDIA_EXTS = {'.vid', '.bin', '.dat', '.fmp4', '.stream', '.raw', '.media', '.unknown_video'}
FFMPEG_KNOWN_MUXER_EXTS = {
    'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'flv', 'mpeg', 'mpg',
    'ts', 'm2ts', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'ogv', 'opus', 'wav', 'flac', '3gp',
}
SAFE_PLAY_EXTENSIONS = {
    '.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.flv', '.ts', '.m2ts',
    '.mp3', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.flac',
    '.jpg', '.jpeg', '.png', '.webp', '.gif',
    '.srt', '.vtt',
}
MAX_RECENT_RECORDED_FILES = 100

ALLOWED_CUSTOM_HEADERS = {
    'referer': 'Referer',
    'origin': 'Origin',
    'user-agent': 'User-Agent',
    'cookie': 'Cookie',
}


def get_base_path():
    """Return the root ytdwnldr-host directory containing yt-dlp.exe and ffmpeg.exe."""
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def parse_time_to_seconds(time_str):
    """Convert time string (ss, mm:ss, or hh:mm:ss) to non-negative integer seconds."""
    if time_str is None:
        return None
    text = str(time_str).strip()
    if not text:
        return None

    parts = text.split(':')
    try:
        if len(parts) == 1:
            seconds = int(parts[0])
            return seconds if seconds >= 0 else None
        elif len(parts) == 2:
            minutes, seconds = int(parts[0]), int(parts[1])
            if minutes < 0 or not (0 <= seconds < 60):
                return None
            return minutes * 60 + seconds
        elif len(parts) == 3:
            hours, minutes, seconds = int(parts[0]), int(parts[1]), int(parts[2])
            if hours < 0 or not (0 <= minutes < 60) or not (0 <= seconds < 60):
                return None
            return hours * 3600 + minutes * 60 + seconds
    except ValueError:
        return None
    return None


def format_seconds_hms(seconds):
    """Format non-negative seconds as MM:SS or HH:MM:SS."""
    total = max(0, int(round(seconds)))
    hours = total // 3600
    minutes = (total % 3600) // 60
    secs = total % 60
    if hours > 0:
        return f'{hours}:{minutes:02d}:{secs:02d}'
    return f'{minutes}:{secs:02d}'


def format_crop_filename_suffix(start_seconds, end_seconds):
    """Build a safe filename suffix describing a cropped time range."""
    start_label = format_seconds_hms(start_seconds).replace(':', '-')
    if end_seconds is not None:
        end_label = format_seconds_hms(end_seconds).replace(':', '-')
        return f' ({start_label} to {end_label})'
    return f' (from {start_label})'


def get_unique_filepath(filepath):
    """Return a non-colliding file path by appending (2), (3), etc. if needed."""
    if not os.path.exists(filepath):
        return filepath
    root, ext = os.path.splitext(filepath)
    counter = 2
    while True:
        candidate = f'{root} ({counter}){ext}'
        if not os.path.exists(candidate):
            return candidate
        counter += 1


def finalize_part_file(part_path, desired_final_path, retries=10, retry_delay=0.5, on_retry=None):
    """Safely move a completed temp file to a unique final path, retrying transient Windows locks."""
    last_err = ''
    for attempt in range(retries):
        target_path = get_unique_filepath(desired_final_path)
        try:
            os.replace(part_path, target_path)
            return target_path, None
        except OSError as err:
            last_err = str(err)
            is_transient = isinstance(err, PermissionError) or getattr(err, 'winerror', None) in (5, 32, 33)
            if not is_transient or attempt == retries - 1:
                break
            if callable(on_retry) and attempt == 0:
                on_retry()
            time.sleep(retry_delay)
    return None, last_err or 'Unable to rename temporary file'


def resolve_output_path(raw_dir=None):
    """Resolve and ensure the target download directory, defaulting to ~/Downloads."""
    if raw_dir is not None and str(raw_dir).strip():
        expanded = os.path.expandvars(os.path.expanduser(str(raw_dir).strip()))
        target = os.path.abspath(expanded)
    else:
        target = os.path.join(os.path.expanduser('~'), 'Downloads')

    try:
        os.makedirs(target, exist_ok=True)
    except OSError as err:
        raise ValueError(f'Invalid download folder ({target}): {err}')
    return target


def _get_gpu_cache_path():
    """Return the path to the persistent GPU encoder probe cache file."""
    local_app_data = os.environ.get('LOCALAPPDATA')
    if local_app_data:
        return os.path.join(local_app_data, 'YTDWNLDR', 'gpu_encoder_cache.json')
    return os.path.join(tempfile.gettempdir(), 'ytdwnldr_gpu_cache.json')


def _get_impersonate_cache_path():
    """Return the path to the persistent yt-dlp impersonation support cache file."""
    local_app_data = os.environ.get('LOCALAPPDATA')
    if local_app_data:
        return os.path.join(local_app_data, 'YTDWNLDR', 'impersonate_cache.json')
    return os.path.join(tempfile.gettempdir(), 'ytdwnldr_impersonate_cache.json')


def _get_recent_files_registry_path():
    """Return the path to the host-side registry of completed download/screenshot files."""
    local_app_data = os.environ.get('LOCALAPPDATA')
    if local_app_data:
        return os.path.join(local_app_data, 'YTDWNLDR', 'recent_files.json')
    return os.path.join(tempfile.gettempdir(), 'ytdwnldr_recent_files.json')


def _load_recorded_paths():
    """Load normalized real paths recorded by this host."""
    reg_path = _get_recent_files_registry_path()
    if not os.path.isfile(reg_path):
        return set()
    try:
        with open(reg_path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        if not isinstance(data, list):
            return set()
        return {
            os.path.normcase(os.path.realpath(p))
            for p in data
            if isinstance(p, str) and p.strip()
        }
    except Exception:
        return set()


def _record_downloaded_paths(paths):
    """Prepend completed download/screenshot paths to the host-side recent files registry."""
    if not paths:
        return
    try:
        reg_path = _get_recent_files_registry_path()
        reg_dir = os.path.dirname(reg_path)
        os.makedirs(reg_dir, exist_ok=True)
        lock_path = os.path.join(reg_dir, 'recent_files.lock')

        with _recent_files_thread_lock:
            lock_file = None
            lock_acquired = False
            try:
                if os.name == 'nt' and msvcrt is not None:
                    lock_file = open(lock_path, 'a+b')
                    lock_file.seek(0, os.SEEK_END)
                    if lock_file.tell() == 0:
                        lock_file.write(b'\0')
                        lock_file.flush()
                    for _ in range(20):
                        try:
                            lock_file.seek(0)
                            msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
                            lock_acquired = True
                            break
                        except OSError:
                            time.sleep(0.05)

                existing = []
                if os.path.isfile(reg_path):
                    try:
                        with open(reg_path, 'r', encoding='utf-8') as f:
                            data = json.load(f)
                        if isinstance(data, list):
                            existing = [p for p in data if isinstance(p, str) and p.strip()]
                    except Exception:
                        existing = []

                merged = []
                seen = set()
                for p in list(paths) + existing:
                    if not isinstance(p, str) or not p.strip():
                        continue
                    real_p = os.path.realpath(p)
                    key = os.path.normcase(real_p)
                    if key not in seen:
                        seen.add(key)
                        merged.append(real_p)
                    if len(merged) >= MAX_RECENT_RECORDED_FILES:
                        break

                tmp_fd, tmp_path = tempfile.mkstemp(prefix='ytdwnldr_rf_', suffix='.json', dir=reg_dir)
                try:
                    with os.fdopen(tmp_fd, 'w', encoding='utf-8') as f:
                        json.dump(merged, f)
                    for attempt in range(6):
                        try:
                            os.replace(tmp_path, reg_path)
                            break
                        except OSError as err:
                            is_transient = isinstance(err, PermissionError) or getattr(err, 'winerror', None) in (5, 32, 33)
                            if not is_transient or attempt == 5:
                                raise
                            time.sleep(0.05)
                finally:
                    if os.path.exists(tmp_path):
                        try:
                            os.remove(tmp_path)
                        except OSError:
                            pass
            finally:
                if lock_file is not None:
                    if lock_acquired and os.name == 'nt' and msvcrt is not None:
                        try:
                            lock_file.seek(0)
                            msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
                        except OSError:
                            pass
                    try:
                        lock_file.close()
                    except OSError:
                        pass
    except Exception:
        pass


def _is_system_or_root_dir(real_dir):
    """Return True if real_dir is a drive root or inside Windows system/program directories."""
    norm_dir = os.path.normcase(os.path.realpath(real_dir))
    if os.path.dirname(norm_dir) == norm_dir:
        return True
    for env_var in ('SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData'):
        val = os.environ.get(env_var)
        if not val:
            continue
        sys_real = os.path.normcase(os.path.realpath(val))
        try:
            if os.path.commonpath([norm_dir, sys_real]) == sys_real:
                return True
        except ValueError:
            continue
    return False


def _is_within_dir(target_real, base_real):
    """Return True when target_real equals or resides inside base_real."""
    try:
        norm_target = os.path.normcase(os.path.realpath(target_real))
        norm_base = os.path.normcase(os.path.realpath(base_real))
        return os.path.commonpath([norm_target, norm_base]) == norm_base
    except ValueError:
        return False


def _validate_action_filepath(filepath, raw_download_dir=None, require_safe_play_ext=False):
    """Validate that filepath is safe to launch or reveal (within download folder or recorded by host)."""
    if not isinstance(filepath, str) or not filepath.strip():
        return None, 'Invalid file path.'
    if not os.path.exists(filepath):
        missing_msg = 'Downloaded file could not be found.' if require_safe_play_ext else 'Downloaded folder could not be found.'
        return None, missing_msg

    real_target = os.path.realpath(filepath)
    if require_safe_play_ext:
        if not os.path.isfile(real_target):
            return None, 'Requested path is not a file.'
        ext = os.path.splitext(real_target)[1].lower()
        if ext not in SAFE_PLAY_EXTENSIONS:
            return None, f'Refused to open unsupported file type ({ext or "none"}).'

    allowed_bases = []
    default_dl = os.path.realpath(os.path.join(os.path.expanduser('~'), 'Downloads'))
    if os.path.isdir(default_dl):
        allowed_bases.append(default_dl)

    if raw_download_dir is not None and str(raw_download_dir).strip():
        expanded = os.path.expandvars(os.path.expanduser(str(raw_download_dir).strip()))
        cand = os.path.realpath(expanded)
        if os.path.isdir(cand) and not _is_system_or_root_dir(cand):
            allowed_bases.append(cand)

    is_recorded = os.path.normcase(real_target) in _load_recorded_paths()
    in_allowed = any(_is_within_dir(real_target, b) for b in allowed_bases)
    if not (is_recorded or in_allowed):
        return None, 'Refused to open path outside the download folder.'

    return real_target, None


def _add_unique_path(collection, seen_keys, candidate):
    """Append a normalized file path if not already tracked."""
    cleaned = candidate.strip().strip('"').strip("'")
    if not cleaned:
        return
    key = os.path.normcase(os.path.abspath(cleaned))
    if key not in seen_keys:
        seen_keys.add(key)
        collection.append(cleaned)


def _is_partial_or_temp_name(name):
    """Return True if filename matches a yt-dlp/ffmpeg partial or intermediate download artifact."""
    lower = name.lower()
    if lower.endswith('.part') or lower.endswith('.ytdl') or '.part-' in lower:
        return True
    if re.search(r'\.temp\.[^.]+$', name, re.IGNORECASE):
        return True
    if re.search(r'\.f[A-Za-z0-9_-]+\.[A-Za-z0-9]+$', name, re.IGNORECASE):
        return True
    return False


def _cleanup_stopped_download_artifacts(output_path, items_before, tracked_destinations, completed_files, time_budget=1.0, temp_dir=None):
    """Remove partial/temp files created by a stopped yt-dlp download without touching completed or pre-existing files."""
    protected_keys = set()
    for fp in (completed_files or []):
        if fp:
            protected_keys.add(os.path.normcase(os.path.abspath(fp)))

    if output_path and items_before:
        for name in items_before:
            protected_keys.add(os.path.normcase(os.path.abspath(os.path.join(output_path, name))))

    files_to_remove = []
    remove_seen = set()
    dirs_to_prune = []
    dir_seen = set()

    def queue_file(path):
        if not path:
            return
        abs_path = os.path.abspath(path)
        key = os.path.normcase(abs_path)
        if key in protected_keys or key in remove_seen:
            return
        if os.path.isfile(abs_path):
            remove_seen.add(key)
            files_to_remove.append(abs_path)

    def queue_dir(path):
        if not path:
            return
        abs_path = os.path.abspath(path)
        key = os.path.normcase(abs_path)
        if key in protected_keys or key in dir_seen:
            return
        if os.path.isdir(abs_path):
            dir_seen.add(key)
            dirs_to_prune.append(abs_path)

    for dest in (tracked_destinations or []):
        if not dest:
            continue
        queue_file(dest)
        parent = os.path.dirname(os.path.abspath(dest))
        if os.path.isdir(parent):
            dest_base = os.path.basename(dest)
            dest_root, dest_ext = os.path.splitext(dest_base)
            try:
                for entry in os.listdir(parent):
                    if (
                        entry == dest_base + '.part'
                        or entry.startswith(dest_base + '.part-')
                        or entry == dest_base + '.ytdl'
                        or (dest_ext and entry == f'{dest_root}.temp{dest_ext}')
                    ):
                        queue_file(os.path.join(parent, entry))
            except OSError:
                pass

    if temp_dir and os.path.isdir(temp_dir):
        queue_dir(temp_dir)
        try:
            for root, dirnames, filenames in os.walk(temp_dir):
                queue_dir(root)
                for dname in dirnames:
                    queue_dir(os.path.join(root, dname))
                for fname in filenames:
                    queue_file(os.path.join(root, fname))
        except OSError:
            pass
    elif output_path and os.path.isdir(output_path):
        try:
            new_items = set(os.listdir(output_path)) - set(items_before or ())
        except OSError:
            new_items = set()

        for name in new_items:
            item_path = os.path.join(output_path, name)
            if os.path.isfile(item_path):
                if _is_partial_or_temp_name(name):
                    queue_file(item_path)
            elif os.path.isdir(item_path):
                queue_dir(item_path)
                try:
                    for root, dirnames, filenames in os.walk(item_path):
                        queue_dir(root)
                        for dname in dirnames:
                            queue_dir(os.path.join(root, dname))
                        for fname in filenames:
                            if _is_partial_or_temp_name(fname):
                                queue_file(os.path.join(root, fname))
                except OSError:
                    pass

    removed_count = 0
    deadline = time.monotonic() + max(0.1, float(time_budget or 1.0))
    for path in files_to_remove:
        for attempt in range(3):
            try:
                os.remove(path)
                removed_count += 1
                break
            except FileNotFoundError:
                break
            except OSError as err:
                is_transient = isinstance(err, PermissionError) or getattr(err, 'winerror', None) in (5, 32, 33)
                if not is_transient or attempt == 2 or time.monotonic() >= deadline:
                    break
                time.sleep(min(0.15, max(0.0, deadline - time.monotonic())))

    dirs_to_prune.sort(key=len, reverse=True)
    for dpath in dirs_to_prune:
        try:
            os.rmdir(dpath)
        except OSError:
            pass

    return removed_count


def _count_subtitles(resolved_files, output_path):
    """Count .srt subtitle files inside dedicated video or playlist folders."""
    subtitle_count = 0
    norm_output = os.path.normcase(os.path.abspath(output_path))
    checked_dirs = set()

    for filepath in resolved_files:
        parent_dir = os.path.dirname(os.path.abspath(filepath))
        norm_parent = os.path.normcase(parent_dir)
        if norm_parent == norm_output or norm_parent in checked_dirs:
            continue
        checked_dirs.add(norm_parent)
        try:
            for entry in os.listdir(parent_dir):
                if entry.lower().endswith('.srt'):
                    subtitle_count += 1
        except OSError:
            pass

    return subtitle_count


def sanitize_custom_headers(raw_headers):
    """Return a clean dict of whitelisted HTTP headers without CR/LF characters."""
    if not isinstance(raw_headers, dict):
        return {}
    cleaned = {}
    for key, value in raw_headers.items():
        if key is None or value is None:
            continue
        canonical = ALLOWED_CUSTOM_HEADERS.get(str(key).strip().lower())
        if not canonical:
            continue
        val_str = str(value).replace('\r', '').replace('\n', '').strip()
        if val_str:
            cleaned[canonical] = val_str
    return cleaned


def sanitize_filename_stem(raw_title, default='YouTube Video', max_len=100):
    """Sanitize a raw title into a safe single-line Windows filename stem."""
    if raw_title is None:
        return default
    text = re.sub(r'[\r\n\t\x00-\x1f]+', ' ', str(raw_title))
    text = re.sub(r'[<>:"/\\|?*]', '', text)
    text = re.sub(r'\s+', ' ', text).strip().rstrip('. ').strip()
    if max_len and len(text) > max_len:
        text = text[:max_len].rstrip('. ').strip()
    return text or default


def sanitize_suggested_title(raw_title):
    """Sanitize a suggested webpage title into a safe Windows filename stem."""
    if not raw_title:
        return ''
    return sanitize_filename_stem(raw_title, default='', max_len=100)


def has_disguised_media_ext(url):
    """Return True if the URL path ends with a non-standard media container extension."""
    try:
        path = urllib.parse.urlsplit(url).path or ''
        return os.path.splitext(path)[1].lower() in DISGUISED_MEDIA_EXTS
    except Exception:
        return False


def create_temp_cookie_file(cookies_txt):
    """Write validated Netscape cookie lines to a temporary file and return its path."""
    if not isinstance(cookies_txt, str):
        return None
    stripped = cookies_txt.strip()
    if not stripped:
        return None

    cookie_lines = [line for line in stripped.splitlines() if '\t' in line and not line.lstrip().startswith('#')]
    if not cookie_lines:
        return None

    content = '# Netscape HTTP Cookie File\n' + '\n'.join(cookie_lines) + '\n'
    tmp = tempfile.NamedTemporaryFile(
        mode='w',
        prefix='ytdwnldr_ck_',
        suffix='.txt',
        encoding='utf-8',
        delete=False
    )
    try:
        tmp.write(content)
    finally:
        tmp.close()
    return tmp.name


def create_temp_header_config(custom_headers):
    """Write sensitive Cookie headers to a temp yt-dlp config file so they stay off the CLI."""
    if not isinstance(custom_headers, dict):
        return None
    cookie_val = None
    for key, val in custom_headers.items():
        if str(key).strip().lower() == 'cookie' and val is not None:
            cleaned = str(val).replace('\r', '').replace('\n', '').strip()
            if cleaned:
                cookie_val = cleaned
                break
    if not cookie_val:
        return None

    tmp = tempfile.NamedTemporaryFile(
        mode='w',
        prefix='ytdwnldr_hdr_',
        suffix='.conf',
        encoding='utf-8',
        delete=False
    )
    try:
        tmp.write(f'--add-headers {shlex.quote(f"Cookie:{cookie_val}")}\n')
    finally:
        tmp.close()
    return tmp.name


def create_temp_info_json(raw_json_str):
    """Write extracted yt-dlp info JSON to a temp file for --load-info-json reuse."""
    if not raw_json_str or not str(raw_json_str).strip():
        return None
    tmp = tempfile.NamedTemporaryFile(
        mode='w',
        prefix='ytdwnldr_info_',
        suffix='.json',
        encoding='utf-8',
        delete=False
    )
    try:
        tmp.write(str(raw_json_str))
    finally:
        tmp.close()
    return tmp.name


def cleanup_stale_temp_files(max_age_seconds=86400):
    """Remove orphaned ytdwnldr temp cookie, header config, and info JSON files older than max_age_seconds."""
    try:
        temp_dir = tempfile.gettempdir()
        if not temp_dir or not os.path.isdir(temp_dir):
            return 0
        now = time.time()
        removed = 0
        for name in os.listdir(temp_dir):
            is_cookie_tmp = name.startswith('ytdwnldr_ck_') and name.endswith('.txt')
            is_header_tmp = name.startswith('ytdwnldr_hdr_') and name.endswith('.conf')
            is_info_tmp = name.startswith('ytdwnldr_info_') and name.endswith('.json')
            if not (is_cookie_tmp or is_header_tmp or is_info_tmp):
                continue
            fpath = os.path.join(temp_dir, name)
            try:
                if os.path.isfile(fpath) and (now - os.path.getmtime(fpath)) > max_age_seconds:
                    os.remove(fpath)
                    removed += 1
            except OSError:
                continue
        return removed
    except OSError:
        return 0


def cleanup_stale_download_artifacts(download_dirs=None, max_age_seconds=259200):
    """Remove orphaned .yt_* temp folders and .ytpart files older than max_age_seconds."""
    try:
        candidates = []
        seen_dirs = set()
        raw_list = [os.path.join(os.path.expanduser('~'), 'Downloads')]
        if isinstance(download_dirs, (list, tuple, set)):
            raw_list.extend(download_dirs)

        for raw_dir in raw_list:
            if not isinstance(raw_dir, str) or not raw_dir.strip():
                continue
            try:
                expanded = os.path.expandvars(os.path.expanduser(raw_dir.strip()))
                real_dir = os.path.realpath(expanded)
            except OSError:
                continue
            if not os.path.isdir(real_dir) or _is_system_or_root_dir(real_dir):
                continue
            key = os.path.normcase(real_dir)
            if key not in seen_dirs:
                seen_dirs.add(key)
                candidates.append(real_dir)

        now = time.time()
        removed = 0
        for base_dir in candidates:
            try:
                entries = os.listdir(base_dir)
            except OSError:
                continue
            for name in entries:
                entry_path = os.path.join(base_dir, name)
                try:
                    if name.startswith('.yt_') and os.path.isdir(entry_path):
                        newest_mtime = os.path.getmtime(entry_path)
                        for root, dirnames, filenames in os.walk(entry_path):
                            for dname in dirnames:
                                try:
                                    newest_mtime = max(newest_mtime, os.path.getmtime(os.path.join(root, dname)))
                                except OSError:
                                    pass
                            for fname in filenames:
                                try:
                                    newest_mtime = max(newest_mtime, os.path.getmtime(os.path.join(root, fname)))
                                except OSError:
                                    pass
                        if (now - newest_mtime) > max_age_seconds:
                            shutil.rmtree(entry_path, ignore_errors=True)
                            if not os.path.exists(entry_path):
                                removed += 1
                    elif name.lower().endswith('.ytpart') and os.path.isfile(entry_path):
                        if (now - os.path.getmtime(entry_path)) > max_age_seconds:
                            os.remove(entry_path)
                            removed += 1
                except OSError:
                    continue
        return removed
    except OSError:
        return 0


def _collect_allowed_download_bases(raw_download_dir=None):
    """Return list of real, non-system allowed download directory roots."""
    bases = []
    default_dl = os.path.realpath(os.path.join(os.path.expanduser('~'), 'Downloads'))
    if os.path.isdir(default_dl) and not _is_system_or_root_dir(default_dl):
        bases.append(default_dl)
    if raw_download_dir is not None and str(raw_download_dir).strip():
        try:
            expanded = os.path.expandvars(os.path.expanduser(str(raw_download_dir).strip()))
            cand = os.path.realpath(expanded)
            if os.path.isdir(cand) and not _is_system_or_root_dir(cand):
                bases.append(cand)
        except OSError:
            pass
    return bases


def cleanup_preserved_temp_dir(temp_dir, raw_download_dir=None):
    """Safely remove a preserved .yt_* partial folder inside an allowed download directory."""
    if not isinstance(temp_dir, str) or not temp_dir.strip():
        return False, 'Invalid partial folder path.'
    try:
        real_dir = os.path.realpath(temp_dir.strip())
    except OSError as err:
        return False, str(err)
    if not os.path.isdir(real_dir):
        return False, 'Partial folder not found.'
    if not os.path.basename(real_dir).startswith('.yt_'):
        return False, 'Refused to delete non-temporary folder.'
    if _is_system_or_root_dir(real_dir):
        return False, 'Refused to delete system or root directory.'

    allowed_bases = _collect_allowed_download_bases(raw_download_dir)
    if not any(
        _is_within_dir(real_dir, base) and os.path.normcase(real_dir) != os.path.normcase(base)
        for base in allowed_bases
    ):
        return False, 'Refused to delete folder outside the download directory.'

    shutil.rmtree(real_dir, ignore_errors=True)
    if os.path.exists(real_dir):
        return False, 'Could not remove partial folder.'
    return True, None


def validate_resumable_temp_dir(raw_temp_dir, output_path):
    """Validate and return a real .yt_* temp directory inside output_path for resuming."""
    if not isinstance(raw_temp_dir, str) or not raw_temp_dir.strip():
        return None
    try:
        real_temp = os.path.realpath(raw_temp_dir.strip())
        real_out = os.path.realpath(output_path)
    except OSError:
        return None
    if not os.path.isdir(real_temp):
        return None
    if not os.path.basename(real_temp).startswith('.yt_'):
        return None
    if os.path.normcase(real_temp) == os.path.normcase(real_out):
        return None
    if not _is_within_dir(real_temp, real_out):
        return None
    return real_temp
