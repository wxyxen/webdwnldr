"""Chunked HTTP Range keep-alive proxy and fast cropped download path."""

import concurrent.futures
import http.client
import http.server
import json
import os
import random
import re
import secrets
import shlex
import socketserver
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque

from host import media, paths, protocol

PROXY_INITIAL_CHUNK_SIZE = 2 * 1024 * 1024  # Stream initial 2 MiB lazily so header probes stay fast
PROXY_PREFETCH_CHUNK_SIZE = 8 * 1024 * 1024  # 8 MiB bounded chunks under YouTube's ~10 MiB throttle cap
PROXY_PREFETCH_WORKERS = 4  # 4 concurrent prefetch workers ahead of ffmpeg
PROXY_MIN_KEEPALIVE_BPS = 1.5 * 1024 * 1024  # Rotate keep-alive socket if a multi-MB chunk slows below 1.5 MiB/s
PROXY_READ_BLOCK = 65536
STALL_MIN_BPS = 15 * 1024  # Drop and reconnect sockets trickling below 15 KiB/s
STALL_WINDOW_SECONDS = 8.0
DIRECT_SLOW_CHUNK_SIZE = 512 * 1024
DIRECT_INITIAL_CHUNK_SIZE = 1 * 1024 * 1024
DIRECT_MID_CHUNK_SIZE = 2 * 1024 * 1024
DIRECT_FAST_CHUNK_SIZE = 4 * 1024 * 1024


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _is_cancelled(cancel_event=None):
    return (
        protocol.stop_event.is_set()
        or protocol.pause_event.is_set()
        or (cancel_event is not None and cancel_event.is_set())
    )


def _sleep_interruptible(seconds, cancel_event=None):
    """Sleep in small slices so stop_event, pause_event, or cancel_event interrupts promptly."""
    deadline = time.monotonic() + seconds
    while not _is_cancelled(cancel_event):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(0.2, remaining))


def _open_upstream_range(stream_info, start, end, cancel_event=None):
    """Open an upstream bounded HTTP Range request, retrying transient 403/5xx/socket delays."""
    hdrs = {
        k: v
        for k, v in (stream_info.get('http_headers') or {}).items()
        if k.lower() != 'accept-encoding'
    }
    hdrs['Range'] = f'bytes={start}-{end}'
    url = stream_info['url']

    last_err = None
    for attempt in range(4):
        if _is_cancelled(cancel_event):
            raise InterruptedError('Download stopped by user')
        try:
            req = urllib.request.Request(url, headers=hdrs)
            resp = urllib.request.urlopen(req, timeout=15)
            if getattr(resp, 'status', None) == 200 and start > 0:
                try:
                    resp.close()
                except Exception:
                    pass
                raise urllib.error.URLError('Upstream server ignored Range header (HTTP 200 on non-zero offset)')
            return resp
        except urllib.error.HTTPError as err:
            last_err = err
            if (err.code == 403 or err.code >= 500) and attempt < 3:
                _sleep_interruptible(1.2, cancel_event)
                continue
            raise
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            if isinstance(err, urllib.error.URLError) and 'ignored Range header' in str(err):
                raise
            last_err = err
            if attempt < 3:
                _sleep_interruptible(0.8, cancel_event)
                continue
            raise
    if last_err:
        raise last_err


class _KeepAliveConnectionPool:
    """Thread-local persistent HTTP/HTTPS connection pool with redirect support and clean teardown."""

    def __init__(self, timeout=15):
        self._timeout = timeout
        self._ssl_ctx = ssl.create_default_context()
        self._local = threading.local()
        self._lock = threading.Lock()
        self._all_conns = set()

    def _get_or_create(self, scheme, host, port):
        key = (scheme, host, port)
        entry = getattr(self._local, 'conn_entry', None)
        if entry is not None:
            if entry[0] == key:
                return entry[1], True
            self.release(keep_open=False)

        if scheme == 'https':
            conn = http.client.HTTPSConnection(host, port, timeout=self._timeout, context=self._ssl_ctx)
        else:
            conn = http.client.HTTPConnection(host, port, timeout=self._timeout)

        with self._lock:
            self._all_conns.add(conn)
        self._local.conn_entry = (key, conn)
        return conn, False

    def release(self, keep_open=True):
        """Keep the thread's socket warm on clean EOF, or close and evict it."""
        if keep_open:
            return
        entry = getattr(self._local, 'conn_entry', None)
        self._local.conn_entry = None
        if entry is not None:
            conn = entry[1]
            with self._lock:
                self._all_conns.discard(conn)
            try:
                conn.close()
            except Exception:
                pass

    def close_all(self):
        """Force-close all tracked sockets across workers (used on teardown/cancel)."""
        with self._lock:
            conns = list(self._all_conns)
            self._all_conns.clear()
        self._local.conn_entry = None
        for conn in conns:
            try:
                conn.close()
            except Exception:
                pass

    def request_range(self, url, base_headers, start, end, cancel_event=None):
        """Issue a keep-alive Range GET, following up to 5 redirects and retrying stale sockets."""
        clean_headers = {
            k: v
            for k, v in (base_headers or {}).items()
            if k.lower() not in ('accept-encoding', 'connection', 'range', 'host')
        }
        clean_headers['Range'] = f'bytes={start}-{end}'
        clean_headers['Connection'] = 'keep-alive'

        current_url = url
        for _ in range(6):
            if _is_cancelled(cancel_event):
                raise InterruptedError('Chunk fetch cancelled')

            parsed = urllib.parse.urlsplit(current_url)
            scheme = (parsed.scheme or 'https').lower()
            host = parsed.hostname
            port = parsed.port or (443 if scheme == 'https' else 80)
            path = (parsed.path or '/') + (f'?{parsed.query}' if parsed.query else '')

            resp = None
            for socket_try in range(2):
                conn, reused = self._get_or_create(scheme, host, port)
                try:
                    conn.request('GET', path, headers=clean_headers)
                    resp = conn.getresponse()
                    break
                except (http.client.HTTPException, ConnectionResetError, BrokenPipeError, OSError):
                    self.release(keep_open=False)
                    if reused and socket_try == 0:
                        continue
                    raise

            should_close_after = resp.getheader('Connection', '').lower() == 'close'

            if resp.status in (301, 302, 303, 307, 308):
                location = resp.getheader('Location')
                try:
                    resp.read()
                except Exception:
                    should_close_after = True
                if should_close_after:
                    self.release(keep_open=False)
                if not location:
                    raise urllib.error.HTTPError(current_url, resp.status, resp.reason, resp.headers, None)
                current_url = urllib.parse.urljoin(current_url, location)
                continue

            if resp.status == 200 and start > 0:
                try:
                    resp.close()
                except Exception:
                    pass
                self.release(keep_open=False)
                raise urllib.error.URLError('Upstream server ignored Range header (HTTP 200 on non-zero offset)')

            if resp.status not in (200, 206):
                try:
                    resp.read(4096)
                except Exception:
                    pass
                self.release(keep_open=False)
                raise urllib.error.HTTPError(current_url, resp.status, resp.reason, resp.headers, None)

            return resp, current_url, should_close_after

        raise urllib.error.URLError('Too many redirects')


def _read_some(resp, size):
    """Read up to size bytes without blocking to fill the full buffer on slow trickles."""
    read_fn = getattr(resp, 'read1', None)
    if callable(read_fn):
        return read_fn(size)
    inner = getattr(resp, 'fp', None)
    inner_read1 = getattr(inner, 'read1', None)
    if callable(inner_read1):
        return inner_read1(size)
    return resp.read(size)


def _fetch_chunk_bytes(
    stream_info,
    start,
    end,
    cancel_event=None,
    conn_pool=None,
    on_throttle=None,
    stall_min_bps=STALL_MIN_BPS,
    stall_window_sec=STALL_WINDOW_SECONDS,
    retry_base_delay=1.2,
):
    """Fetch a bounded byte range [start, end] cleanly over keep-alive, resuming on drops or stalls."""
    buf = bytearray()
    cur = start
    attempts = 0
    url = stream_info['url']
    base_headers = stream_info.get('http_headers') or {}

    while cur <= end:
        if _is_cancelled(cancel_event):
            raise InterruptedError('Chunk fetch cancelled')

        chunk_t0 = time.monotonic()
        win_start = chunk_t0
        win_bytes = 0
        chunk_read = 0
        should_close_after = False
        completed_response = False

        try:
            if conn_pool is not None:
                resp, final_url, should_close_after = conn_pool.request_range(
                    url, base_headers, cur, end, cancel_event=cancel_event
                )
                url = final_url
                body_length = getattr(resp, 'length', None)
                try:
                    while cur <= end:
                        if _is_cancelled(cancel_event):
                            raise InterruptedError('Chunk fetch cancelled')
                        block = _read_some(resp, PROXY_READ_BLOCK)
                        if not block:
                            completed_response = True
                            break
                        buf.extend(block)
                        blen = len(block)
                        cur += blen
                        chunk_read += blen
                        win_bytes += blen
                        now_m = time.monotonic()
                        win_elapsed = now_m - win_start
                        if stall_min_bps > 0 and stall_window_sec > 0 and win_elapsed >= stall_window_sec:
                            if (win_bytes / win_elapsed) < stall_min_bps:
                                raise TimeoutError('Connection stalled below minimum speed')
                            win_start = now_m
                            win_bytes = 0
                    if cur > end:
                        completed_response = True
                        # Python 3.10 and older leave a fully read response open, which blocks reuse
                        if body_length == chunk_read:
                            resp.close()
                finally:
                    elapsed = max(0.01, time.monotonic() - chunk_t0)
                    slow_socket = (chunk_read >= 4 * 1024 * 1024) and ((chunk_read / elapsed) < PROXY_MIN_KEEPALIVE_BPS)
                    keep_open = completed_response and (not should_close_after) and (not slow_socket) and (cur > end)
                    conn_pool.release(keep_open=keep_open)
            else:
                with _open_upstream_range(stream_info, cur, end, cancel_event=cancel_event) as resp:
                    while cur <= end:
                        if _is_cancelled(cancel_event):
                            raise InterruptedError('Chunk fetch cancelled')
                        block = _read_some(resp, PROXY_READ_BLOCK)
                        if not block:
                            break
                        buf.extend(block)
                        blen = len(block)
                        cur += blen
                        win_bytes += blen
                        now_m = time.monotonic()
                        win_elapsed = now_m - win_start
                        if stall_min_bps > 0 and stall_window_sec > 0 and win_elapsed >= stall_window_sec:
                            if (win_bytes / win_elapsed) < stall_min_bps:
                                raise TimeoutError('Connection stalled below minimum speed')
                            win_start = now_m
                            win_bytes = 0

            if cur <= end:
                attempts += 1
                if attempts >= 4:
                    break
                _sleep_interruptible(0.5, cancel_event)
        except InterruptedError:
            raise
        except urllib.error.HTTPError as err:
            if conn_pool is not None:
                conn_pool.release(keep_open=False)
            is_retryable_http = err.code in (403, 429) or err.code >= 500
            if is_retryable_http and callable(on_throttle):
                on_throttle(f'HTTP {err.code}')
            attempts += 1
            if not is_retryable_http or attempts >= 4:
                raise
            delay = min(25.0, retry_base_delay * (2 ** max(0, attempts - 1)) + random.uniform(0.1, 0.5))
            if err.code == 429:
                retry_after_raw = ''
                try:
                    retry_after_raw = (err.headers.get('Retry-After') if err.headers else '') or ''
                except Exception:
                    retry_after_raw = ''
                if str(retry_after_raw).strip().isdigit():
                    delay = min(30.0, max(0.5, float(str(retry_after_raw).strip())))
                else:
                    delay = max(1.5, delay)
            _sleep_interruptible(delay, cancel_event)
        except urllib.error.URLError as err:
            if conn_pool is not None:
                conn_pool.release(keep_open=False)
            if 'ignored Range header' in str(err):
                raise
            if callable(on_throttle):
                on_throttle('connection error')
            attempts += 1
            if attempts >= 4:
                raise
            _sleep_interruptible(0.8, cancel_event)
        except Exception as err:
            if conn_pool is not None:
                conn_pool.release(keep_open=False)
            if callable(on_throttle):
                if 'stalled' in str(err).lower():
                    on_throttle('stalled connection')
                else:
                    on_throttle('timeout' if isinstance(err, TimeoutError) else 'connection drop')
            attempts += 1
            if attempts >= 4:
                raise
            _sleep_interruptible(0.8, cancel_event)

    return bytes(buf)


class ChunkedRangeProxy:
    """Local HTTP Range proxy feeding FFmpeg via 4 parallel 8 MiB keep-alive prefetchers."""

    def __init__(self, streams):
        self.streams = streams
        self.token = secrets.token_urlsafe(16)
        self.server = None
        self.port = None
        self.thread = None

    def stream_url(self, idx):
        return f'http://127.0.0.1:{self.port}/{self.token}/{idx}'

    def start(self):
        streams = self.streams
        token = self.token

        class ProxyHandler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, format, *args):
                pass

            def _parse_stream_and_range(self):
                try:
                    parts = self.path.strip('/').split('/')
                    if len(parts) != 2:
                        return None, None, None, None, False
                    req_token, idx_str = parts
                    if not secrets.compare_digest(req_token, token):
                        return None, None, None, None, False
                    idx = int(idx_str)
                    st = streams[idx]
                except Exception:
                    return None, None, None, None, False

                total_size = int(st['filesize'])
                rng_hdr = self.headers.get('Range', '')
                m = re.match(r'bytes=(\d+)-(\d*)', rng_hdr)
                is_range = bool(m)
                start = int(m.group(1)) if m else 0
                end = int(m.group(2)) if (m and m.group(2)) else (total_size - 1)
                if start >= total_size:
                    return st, total_size, start, end, is_range
                end = min(end, total_size - 1)
                return st, total_size, start, end, is_range

            def _send_headers_for_range(self, total_size, start, end, is_range):
                if start >= total_size or end < start:
                    self.send_response(416)
                    self.send_header('Content-Range', f'bytes */{total_size}')
                    self.send_header('Connection', 'close')
                    self.end_headers()
                    return False

                length = end - start + 1
                self.send_response(206 if is_range else 200)
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(length))
                if is_range:
                    self.send_header('Content-Range', f'bytes {start}-{end}/{total_size}')
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Connection', 'close')
                self.end_headers()
                return True

            def do_HEAD(self):
                st, total_size, start, end, is_range = self._parse_stream_and_range()
                if st is None:
                    self.send_error(404)
                    return
                self._send_headers_for_range(total_size, start, end, is_range)

            def do_GET(self):
                st, total_size, start, end, is_range = self._parse_stream_and_range()
                if st is None:
                    self.send_error(404)
                    return
                if not self._send_headers_for_range(total_size, start, end, is_range):
                    return

                pos = start
                cancel_event = threading.Event()
                executor = None
                conn_pool = None
                try:
                    # Chunk 0: stream lazily so brief FFmpeg header/seek probes waste zero prefetch
                    initial_end = min(pos + PROXY_INITIAL_CHUNK_SIZE - 1, end)
                    with _open_upstream_range(st, pos, initial_end, cancel_event=cancel_event) as resp:
                        while pos <= initial_end and not _is_cancelled(cancel_event):
                            block = resp.read(PROXY_READ_BLOCK)
                            if not block:
                                break
                            self.wfile.write(block)
                            pos += len(block)

                    # Chunks 1+: keep 4 concurrent 8 MiB keep-alive prefetch tasks ahead of FFmpeg
                    if pos <= end and not _is_cancelled(cancel_event):
                        conn_pool = _KeepAliveConnectionPool(timeout=15)
                        executor = concurrent.futures.ThreadPoolExecutor(max_workers=PROXY_PREFETCH_WORKERS)
                        in_flight = deque()
                        next_fetch_pos = pos

                        while pos <= end and not _is_cancelled(cancel_event):
                            while len(in_flight) < PROXY_PREFETCH_WORKERS and next_fetch_pos <= end:
                                c_start = next_fetch_pos
                                c_end = min(c_start + PROXY_PREFETCH_CHUNK_SIZE - 1, end)
                                fut = executor.submit(_fetch_chunk_bytes, st, c_start, c_end, cancel_event, conn_pool)
                                in_flight.append((c_start, c_end, fut))
                                next_fetch_pos = c_end + 1

                            if not in_flight:
                                break

                            _, _, fut = in_flight.popleft()
                            data = fut.result()
                            if not data:
                                break

                            offset = 0
                            total_len = len(data)
                            while offset < total_len and not _is_cancelled(cancel_event):
                                view = memoryview(data)[offset : offset + PROXY_READ_BLOCK]
                                self.wfile.write(view)
                                offset += len(view)
                            pos += offset
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, InterruptedError, OSError):
                    pass
                except Exception as err:
                    if not protocol.stop_event.is_set():
                        protocol.send_message({
                            'status': 'progress',
                            'rawLine': f'Proxy upstream read error: {err}',
                            'logOnly': True
                        })
                finally:
                    cancel_event.set()
                    if executor is not None:
                        try:
                            executor.shutdown(wait=False, cancel_futures=True)
                        except TypeError:
                            executor.shutdown(wait=False)
                    if conn_pool is not None:
                        conn_pool.close_all()

        self.server = _ThreadedHTTPServer(('127.0.0.1', 0), ProxyHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self.port

    def stop(self):
        if self.server is not None:
            try:
                self.server.shutdown()
            except Exception:
                pass
            try:
                self.server.server_close()
            except Exception:
                pass
            self.server = None


def _download_temp_thumbnail(thumb_url, dest_dir):
    """Fetch cover art thumbnail URL into a temp file (max 5 MiB), returning path or None."""
    url = str(thumb_url or '').strip()
    if not url.startswith(('http://', 'https://')):
        return None
    tmp_path = None
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'WEBDWNLDR/1.0'})
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = resp.read(5 * 1024 * 1024 + 1)
        if not data or len(data) > 5 * 1024 * 1024:
            return None
        fd, tmp_path = tempfile.mkstemp(prefix='ytdwnldr_thumb_', suffix='.jpg', dir=dest_dir)
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
        return tmp_path
    except Exception:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        return None


def try_fast_chunked_crop(message, meta, base_path, output_path):
    """Download a cropped section via 8 MiB chunked-Range proxy + FFmpeg to bypass YouTube throttling.

    Returns True if this path handled the download (success, stopped, or terminal error),
    or False if ineligible so the caller should fall back to yt-dlp --download-sections.
    """
    audio_format = meta.get('audio_format', 'mp3')
    if (
        not meta['has_crop_range']
        or meta['download_playlist']
        or meta['include_subtitles']
        or meta['skip_sponsors']
        or meta.get('embed_chapters')
        or (meta['format_type'] == 'mp3' and audio_format == 'original')
        or meta.get('is_hls_stream')
        or meta.get('is_live_hint')
        or meta.get('live_from_start')
        or meta.get('live_duration_seconds')
    ):
        return False

    ffmpeg_path = os.path.join(base_path, 'ffmpeg.exe')
    yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
    if not os.path.isfile(ffmpeg_path) or not os.path.isfile(yt_dlp_path):
        return False

    protocol.send_message({
        'status': 'progress',
        'message': 'Fetching stream metadata for fast crop...',
        'rawLine': 'Fetching stream metadata for fast chunked crop...',
        'percentage': None
    })

    extract_cmd = [yt_dlp_path, '--socket-timeout', '20']
    js_runtime = media.detect_js_runtime(base_path)
    if js_runtime:
        extract_cmd.extend(['--js-runtimes', js_runtime])
    if meta.get('force_ipv4'):
        extract_cmd.append('--force-ipv4')
    if meta.get('use_impersonate'):
        extract_cmd.extend(['--impersonate', 'chrome'])
    for hdr_key, hdr_val in (meta.get('custom_headers') or {}).items():
        if meta.get('header_config_path') and hdr_key.lower() == 'cookie':
            continue
        extract_cmd.extend(['--add-headers', f'{hdr_key}:{hdr_val}'])
    if meta.get('header_config_path'):
        extract_cmd.extend(['--config-locations', meta['header_config_path']])
    if meta.get('cookie_file_path'):
        extract_cmd.extend(['--cookies', meta['cookie_file_path']])

    fmt_selector = media.resolve_format_selector(
        meta['format_type'],
        meta['quality'],
        prefer_h264=meta.get('prefer_h264', False),
        custom_format_id=meta.get('custom_format_id', ''),
        custom_format_has_audio=meta.get('custom_format_has_audio', False),
    )
    extract_cmd.extend([
        '-f', fmt_selector,
        '--no-playlist',
        '--no-warnings',
        '-J',
        '--',
        meta['url'],
    ])

    env = os.environ.copy()
    env['PYTHONIOENCODING'] = 'utf-8'
    env['PYTHONUTF8'] = '1'

    proc = subprocess.Popen(
        extract_cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding='utf-8',
        errors='replace',
        env=env,
        creationflags=subprocess.CREATE_NO_WINDOW
    )
    with protocol.process_lock:
        protocol.download_process = proc

    try:
        stdout_data, stderr_data = proc.communicate(timeout=45)
    except subprocess.TimeoutExpired:
        protocol.terminate_process_tree(proc)
        with protocol.process_lock:
            if protocol.download_process is proc:
                protocol.download_process = None
        protocol.send_message({
            'status': 'progress',
            'rawLine': 'Chunked metadata extraction timed out (45s) — falling back to yt-dlp',
            'logOnly': True
        })
        return False
    with protocol.process_lock:
        if protocol.download_process is proc:
            protocol.download_process = None

    if protocol.stop_event.is_set():
        return True
    if protocol.pause_event.is_set():
        protocol.send_message({
            'status': 'paused',
            'tempDir': meta.get('temp_dir'),
            'percentage': 0,
            'message': 'Download paused',
        })
        return True

    if proc.returncode != 0 or not stdout_data.strip():
        protocol.send_message({
            'status': 'progress',
            'rawLine': f'Chunked metadata extraction fell back to yt-dlp (rc={proc.returncode})',
            'logOnly': True
        })
        return False

    try:
        info = json.loads(stdout_data)
    except Exception:
        return False

    def _save_info_json_for_fallback():
        if not meta.get('info_json_path') and isinstance(info, dict):
            meta['info_json_path'] = paths.create_temp_info_json(stdout_data)

    streams = info.get('requested_formats') or [info]
    if not (1 <= len(streams) <= 2):
        _save_info_json_for_fallback()
        return False

    m3u8_flags = [str(st.get('protocol') or '').lower().startswith('m3u8') for st in streams]
    if any(m3u8_flags):
        if all(m3u8_flags):
            meta['detected_hls'] = True
        _save_info_json_for_fallback()
        return False

    for st in streams:
        st_ext = str(st.get('ext') or '').strip().lower()
        if st_ext and st_ext not in paths.FFMPEG_KNOWN_MUXER_EXTS:
            meta['detected_nonstandard_ext'] = True
            break

    for st in streams:
        proto = st.get('protocol')
        st_url = str(st.get('url') or '')
        fsize = st.get('filesize')
        if proto not in ('http', 'https') or not st_url.startswith(('http://', 'https://')):
            _save_info_json_for_fallback()
            return False
        if not isinstance(fsize, int) or fsize <= 0:
            _save_info_json_for_fallback()
            return False
        if meta.get('custom_headers'):
            merged_hdrs = dict(st.get('http_headers') or {})
            merged_hdrs.update(meta['custom_headers'])
            st['http_headers'] = merged_hdrs

    crop_duration = meta['crop_duration']
    if crop_duration is None and info.get('duration'):
        try:
            total_dur = float(info['duration'])
            if total_dur > 0:
                crop_duration = max(1.0, total_dur - meta['start_seconds'])
        except (TypeError, ValueError):
            pass

    raw_title = meta.get('suggested_title') or str(info.get('title') or 'YouTube Video')
    clean_title = paths.sanitize_filename_stem(raw_title, default='YouTube Video', max_len=100)
    vid_id = re.sub(r'[<>:"/\\|?*]', '', str(info.get('id') or '')).strip()
    if meta['format_type'] == 'mp3':
        ext = audio_format if audio_format in ('flac', 'wav') else 'mp3'
    else:
        ext = 'mp4'
    crop_suffix = paths.format_crop_filename_suffix(meta['start_seconds'], meta['end_seconds'])
    part_suffix_len = len(f'.{os.getpid()}.ytpart')
    id_len = len(f' [{vid_id}]') if (vid_id and not meta.get('suggested_title')) else 0
    base_len = len(os.path.abspath(output_path)) + 1
    avail_stem = max(20, 236 - base_len - id_len - len(crop_suffix) - max(len(ext) + 1, part_suffix_len))
    max_title_len = min(100, avail_stem)
    if len(clean_title) > max_title_len:
        clean_title = clean_title[:max_title_len].rstrip('. ') or 'YouTube Video'

    if meta.get('suggested_title'):
        stem = clean_title
    else:
        stem = f'{clean_title} [{vid_id}]' if vid_id else clean_title
    stem = f'{stem}{crop_suffix}'
    final_path = os.path.join(output_path, f'{stem}.{ext}')
    part_path = os.path.join(output_path, f'{stem}.{os.getpid()}.ytpart')

    os.makedirs(output_path, exist_ok=True)

    proxy = ChunkedRangeProxy(streams)
    port = proxy.start()
    download_completed = False
    thumb_path = None

    try:
        ff_cmd = [ffmpeg_path, '-y', '-hide_banner', '-stats', '-stats_period', '0.5']
        for idx in range(len(streams)):
            if meta['start_seconds'] > 0:
                ff_cmd.extend(['-ss', str(meta['start_seconds'])])
            ff_cmd.extend(['-i', proxy.stream_url(idx)])

        if meta['format_type'] == 'mp3' and audio_format in ('mp3', 'flac') and info.get('thumbnail'):
            thumb_dir = meta.get('temp_dir') if (meta.get('temp_dir') and os.path.isdir(meta['temp_dir'])) else output_path
            thumb_path = _download_temp_thumbnail(info.get('thumbnail'), thumb_dir)
            if thumb_path:
                ff_cmd.extend(['-i', thumb_path])

        if meta['end_seconds'] is not None:
            ff_cmd.extend(['-t', str(meta['end_seconds'] - meta['start_seconds'])])

        if meta['format_type'] == 'mp3':
            if thumb_path:
                audio_input_idx = len(streams) - 1
                thumb_input_idx = len(streams)
                ff_cmd.extend(['-map', f'{audio_input_idx}:a:0', '-map', f'{thumb_input_idx}:v:0'])
            else:
                ff_cmd.append('-vn')

            if audio_format == 'flac':
                ff_cmd.extend(['-c:a', 'flac'])
            elif audio_format == 'wav':
                ff_cmd.extend(['-c:a', 'pcm_s16le'])
            else:
                bitrate_map = {'320kbps': '320k', '256kbps': '256k', '192kbps': '192k'}
                ff_cmd.extend(['-c:a', 'libmp3lame', '-b:a', bitrate_map.get(meta['quality'], '192k')])
            if thumb_path:
                ff_cmd.extend(['-c:v', 'mjpeg', '-disposition:v', 'attached_pic'])
                if audio_format == 'mp3':
                    ff_cmd.extend(['-id3v2_version', '3'])
            if raw_title and audio_format != 'wav':
                ff_cmd.extend(['-metadata', f'title={raw_title}'])
            artist = info.get('uploader') or info.get('channel')
            if artist and audio_format != 'wav':
                ff_cmd.extend(['-metadata', f'artist={artist}'])
            ff_cmd.extend(['-f', ext, part_path])
        else:
            if len(streams) == 2:
                ff_cmd.extend(['-map', '0:v:0', '-map', '1:a:0'])

            if meta['exact_cut']:
                if meta['gpu_encoder_name']:
                    gpu_args_map = {
                        'h264_nvenc': '-c:v h264_nvenc -preset p4 -cq 20 -pix_fmt yuv420p',
                        'h264_amf': '-c:v h264_amf -quality balanced -pix_fmt yuv420p',
                        'h264_qsv': '-c:v h264_qsv -preset medium -pix_fmt yuv420p',
                    }
                    enc_flags = shlex.split(gpu_args_map[meta['gpu_encoder_name']])
                    ff_cmd.extend(enc_flags)
                else:
                    ff_cmd.extend(['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'])
                ff_cmd.extend(['-c:a', 'aac', '-b:a', '192k'])
            else:
                ff_cmd.extend(['-c:v', 'copy'])
                audio_src = streams[0] if len(streams) == 1 else streams[1]
                audio_ext = str(audio_src.get('ext') or '').lower()
                audio_codec = str(audio_src.get('acodec') or '').lower()
                if audio_ext in ('m4a', 'mp4', 'm4v', 'mov', 'aac') or audio_codec.startswith(('mp4a', 'aac', 'mp3', 'ac-3', 'ec-3')):
                    ff_cmd.extend(['-c:a', 'copy'])
                else:
                    ff_cmd.extend(['-c:a', 'aac', '-b:a', '192k'])

            if not meta['exact_cut']:
                ff_cmd.extend(['-avoid_negative_ts', 'make_zero'])
            ff_cmd.extend(['-movflags', '+faststart', '-f', 'mp4', part_path])

        crop_info = []
        if meta['crop_start']:
            crop_info.append(f"from {meta['crop_start']}")
        if meta['crop_end']:
            crop_info.append(f"to {meta['crop_end']}")

        if meta['exact_cut']:
            init_msg = (
                f'Downloading & encoding clip (GPU {meta["gpu_encoder_name"]}, 4x parallel): {" ".join(crop_info)}'
                if meta['gpu_encoder_name']
                else f'Downloading & encoding clip (4x parallel): {" ".join(crop_info)}'
            )
        else:
            init_msg = f'Downloading clip (fast lossless, 4x parallel): {" ".join(crop_info)}'

        protocol.send_message({
            'status': 'progress',
            'message': init_msg,
            'rawLine': f'{init_msg} | streams={[s.get("format_id") for s in streams]}',
            'percentage': None
        })

        if protocol.stop_event.is_set():
            return True
        if protocol.pause_event.is_set():
            protocol.send_message({
                'status': 'paused',
                'tempDir': meta.get('temp_dir'),
                'percentage': 0,
                'message': 'Download paused',
            })
            return True

        ff_proc = subprocess.Popen(
            ff_cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding='utf-8',
            errors='replace',
            universal_newlines=True,
            creationflags=subprocess.CREATE_NO_WINDOW
        )
        with protocol.process_lock:
            protocol.download_process = ff_proc

        error_lines = []
        for raw_line in ff_proc.stdout:
            if protocol.stop_event.is_set() or protocol.pause_event.is_set():
                break

            line = raw_line.strip()
            if not line:
                continue

            lower = line.lower()
            if ('error' in lower or 'invalid' in lower or 'failed' in lower) and '0 decode errors' not in lower:
                error_lines.append(line)

            if media._handle_ffmpeg_line(raw_line, line, crop_duration, exact_cut=meta['exact_cut']):
                continue

            protocol.send_message({
                'status': 'progress',
                'rawLine': line,
                'logOnly': True
            })

        if (protocol.stop_event.is_set() or protocol.pause_event.is_set()) and ff_proc.poll() is None:
            protocol.terminate_process_tree(ff_proc)

        return_code = ff_proc.wait()
        with protocol.process_lock:
            if protocol.download_process is ff_proc:
                protocol.download_process = None

        if protocol.stop_event.is_set():
            return True
        if protocol.pause_event.is_set():
            protocol.send_message({
                'status': 'paused',
                'tempDir': meta.get('temp_dir'),
                'percentage': 0,
                'message': 'Download paused',
            })
            return True

        if return_code != 0 or not os.path.exists(part_path):
            err_msg = error_lines[-1] if error_lines else f'Cropping failed (exit code {return_code})'
            if len(err_msg) > 220:
                err_msg = err_msg[:217] + '...'
            _save_info_json_for_fallback()
            protocol.send_message({
                'status': 'progress',
                'rawLine': f'Fast chunked crop failed ({err_msg}) — falling back to yt-dlp',
                'logOnly': True
            })
            return False

        download_completed = True
        saved_path, rename_err = paths.finalize_part_file(
            part_path,
            final_path,
            on_retry=lambda: protocol.send_message({
                'status': 'progress',
                'message': 'Finalizing file (waiting for Windows file lock)...',
                'rawLine': 'Retrying file finalize due to temporary Windows lock...',
                'percentage': 100
            })
        )
        if saved_path:
            paths._record_downloaded_paths([saved_path])
            saved_size = None
            try:
                saved_size = os.path.getsize(saved_path)
            except OSError:
                pass
            protocol.send_message({
                'status': 'success',
                'filepath': saved_path,
                'filesize': saved_size,
                'message': 'Download complete (cropped)!'
            })
        else:
            protocol.send_message({
                'status': 'error',
                'message': f'Clip finished, but rename was blocked ({rename_err}). File kept safely at: {part_path}'
            })
        return True
    finally:
        proxy.stop()
        if thumb_path and os.path.exists(thumb_path):
            try:
                os.remove(thumb_path)
            except OSError:
                pass
        if not download_completed and os.path.exists(part_path):
            try:
                os.remove(part_path)
            except OSError:
                pass


DIRECT_CHUNK_SIZE = 2 * 1024 * 1024


def _merge_byte_ranges(ranges):
    """Merge sorted/overlapping inclusive [start, end] byte intervals."""
    valid = sorted(
        (int(s), int(e))
        for s, e in (ranges or ())
        if isinstance(s, int) and isinstance(e, int) and s >= 0 and e >= s
    )
    if not valid:
        return []
    merged = [list(valid[0])]
    for s, e in valid[1:]:
        if s <= merged[-1][1] + 1:
            if e > merged[-1][1]:
                merged[-1][1] = e
        else:
            merged.append([s, e])
    return merged


def _missing_byte_ranges(total_size, completed_ranges):
    """Return missing inclusive (start, end) byte intervals within [0, total_size - 1]."""
    merged = _merge_byte_ranges(completed_ranges)
    missing = []
    cursor = 0
    for s, e in merged:
        if s > cursor:
            missing.append((cursor, min(s - 1, total_size - 1)))
        cursor = max(cursor, e + 1)
        if cursor >= total_size:
            break
    if cursor < total_size:
        missing.append((cursor, total_size - 1))
    return missing


def _save_direct_meta(meta_path, total_size, completed_ranges, stem, out_ext):
    """Atomically write resume metadata JSON for a direct parallel Range download."""
    if not meta_path:
        return
    try:
        meta_dir = os.path.dirname(meta_path)
        os.makedirs(meta_dir, exist_ok=True)
        tmp_fd, tmp_p = tempfile.mkstemp(prefix='ytdwnldr_dmeta_', suffix='.json', dir=meta_dir)
        try:
            payload = {
                'total_size': int(total_size),
                'completed_ranges': _merge_byte_ranges(completed_ranges),
                'stem': stem,
                'out_ext': out_ext,
            }
            with os.fdopen(tmp_fd, 'w', encoding='utf-8') as f:
                json.dump(payload, f)
            os.replace(tmp_p, meta_path)
        finally:
            if os.path.exists(tmp_p):
                try:
                    os.remove(tmp_p)
                except OSError:
                    pass
    except Exception:
        pass


def try_fast_parallel_direct_download(message, meta, base_path, output_path):
    """Download an uncropped direct HTTP stream in parallel adaptive resumable Range chunks.

    Returns True when this path completes, pauses, is stopped by the user, or writes a terminal state;
    returns False on any unsupported server/stream so caller falls back cleanly to yt-dlp.
    """
    audio_format = meta.get('audio_format', 'mp3')
    sniffed_kind = str(message.get('sniffedStreamKind') or '').strip().lower()
    is_supported_kind = (
        (meta['format_type'] == 'mp4' and sniffed_kind == 'video')
        or (meta['format_type'] == 'mp3' and audio_format == 'original' and sniffed_kind == 'audio')
    )
    if (
        meta['has_crop_range']
        or meta['download_playlist']
        or meta['include_subtitles']
        or meta['skip_sponsors']
        or meta.get('embed_chapters')
        or meta.get('is_hls_stream')
        or meta.get('is_live_hint')
        or meta.get('live_from_start')
        or meta.get('live_duration_seconds')
        or meta.get('is_youtube')
        or not meta.get('is_sniffed_stream')
        or not is_supported_kind
        or meta.get('concurrent_fragments', 2) < 2
    ):
        return False

    custom_headers = meta.get('custom_headers') or {}

    url = meta['url']
    probe_pool = _KeepAliveConnectionPool(timeout=10)
    total_size = None
    final_url = url
    try:
        resp, final_url, _ = probe_pool.request_range(url, custom_headers, 0, 0)
        try:
            if resp.status != 206:
                return False
            content_type = (resp.getheader('Content-Type') or '').split(';')[0].strip().lower()
            if content_type.startswith(('text/html', 'text/plain', 'application/json', 'application/xml')):
                return False
            content_range = resp.getheader('Content-Range') or ''
            cr_match = re.search(r'/(\d+)\s*$', content_range)
            if not cr_match:
                return False
            total_size = int(cr_match.group(1))
            resp.read(16)
        finally:
            probe_pool.release(keep_open=False)
    except Exception:
        return False
    finally:
        probe_pool.close_all()

    if total_size is None or total_size < 4 * 1024 * 1024:
        return False

    try:
        url_path = urllib.parse.urlsplit(final_url).path or ''
        url_basename = os.path.splitext(os.path.basename(urllib.parse.unquote(url_path)))[0]
        url_ext = os.path.splitext(url_path)[1].lower()
    except Exception:
        url_basename = ''
        url_ext = ''

    raw_stem = meta.get('suggested_title') or url_basename or ('Audio' if sniffed_kind == 'audio' else 'Video')
    base_len = len(os.path.abspath(output_path)) + 1
    part_suffix_len = len(f'.{os.getpid()}.remux.ytpart')
    max_stem_len = min(100, max(20, 236 - base_len - max(4, part_suffix_len)))
    stem = paths.sanitize_filename_stem(
        raw_stem,
        default=('Audio' if sniffed_kind == 'audio' else 'Video'),
        max_len=max_stem_len,
    )

    is_audio_original = (sniffed_kind == 'audio' and meta['format_type'] == 'mp3' and audio_format == 'original')
    if is_audio_original:
        out_ext = url_ext.lstrip('.') if url_ext in ('.m4a', '.mp3', '.ogg', '.opus', '.aac', '.flac', '.wav', '.webm') else 'm4a'
    else:
        out_ext = 'mp4'

    final_path = os.path.join(output_path, f'{stem}.{out_ext}')
    temp_dir = meta.get('temp_dir')
    if temp_dir and os.path.isdir(temp_dir):
        part_path = os.path.join(temp_dir, 'direct.ytpart')
        meta_path = os.path.join(temp_dir, 'direct.ytpart.meta.json')
        remux_part_path = os.path.join(temp_dir, 'direct.remux.ytpart')
    else:
        part_path = os.path.join(output_path, f'{stem}.{os.getpid()}.ytpart')
        meta_path = None
        remux_part_path = os.path.join(output_path, f'{stem}.{os.getpid()}.remux.ytpart')

    os.makedirs(output_path, exist_ok=True)

    auto_speed = bool(meta.get('auto_speed'))
    domain_profile = meta.get('domain_profile') or {}
    max_workers = min(8, max(2, int(meta.get('concurrent_fragments', 2))))
    active_concurrency = max_workers
    concurrency_lock = threading.Lock()
    last_downshift_at = 0.0
    downshifted_during_run = False
    stream_info = {'url': final_url, 'http_headers': custom_headers}
    total_mb = total_size / (1024 * 1024)
    speed_tag = f'{active_concurrency}x auto' if auto_speed else f'{active_concurrency}x parallel'

    completed_ranges = []
    resumed_bytes = 0
    if meta_path and os.path.isfile(meta_path) and os.path.isfile(part_path):
        try:
            with open(meta_path, 'r', encoding='utf-8') as mf:
                saved_meta = json.load(mf)
            if (
                isinstance(saved_meta, dict)
                and saved_meta.get('total_size') == total_size
                and os.path.getsize(part_path) == total_size
            ):
                completed_ranges = _merge_byte_ranges(saved_meta.get('completed_ranges') or [])
                resumed_bytes = sum(e - s + 1 for s, e in completed_ranges)
        except Exception:
            completed_ranges = []
            resumed_bytes = 0

    pending_ranges = deque(_missing_byte_ranges(total_size, completed_ranges))

    init_pct = round(min(99.9, (resumed_bytes / total_size) * 100.0), 1) if resumed_bytes > 0 else 0.0
    init_msg = (
        f'Resuming ({speed_tag} Range from {init_pct:.1f}%)...'
        if resumed_bytes > 0
        else f'Downloading ({speed_tag} Range)...'
    )
    protocol.send_message({
        'status': 'progress',
        'message': init_msg,
        'rawLine': f'Starting {speed_tag} direct Range download ({total_mb:.1f} MiB, resumed {resumed_bytes} B): {final_url}',
        'percentage': init_pct,
        'workers': active_concurrency,
    })

    def trigger_downshift(reason, force=False):
        nonlocal active_concurrency, last_downshift_at, downshifted_during_run
        if not auto_speed:
            return False
        next_speed = None
        prev_speed = None
        with concurrency_lock:
            now_mono = time.monotonic()
            if not force and (now_mono - last_downshift_at) < 2.5:
                return False
            next_speed = media.next_downshift_speed(active_concurrency)
            if next_speed is None:
                return False
            prev_speed = active_concurrency
            active_concurrency = next_speed
            last_downshift_at = now_mono
            downshifted_during_run = True
        protocol.send_message({
            'status': 'progress',
            'message': f'Throttled at {prev_speed}x ({reason}) — downshifting to {next_speed}x...',
            'rawLine': f'Throttled at {prev_speed}x ({reason}) — downshifting to {next_speed}x...',
            'percentage': None,
            'workers': next_speed,
            'stalled': 'stall' in str(reason).lower(),
        })
        return True

    cancel_event = threading.Event()
    conn_pool = _KeepAliveConnectionPool(timeout=15)
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=max_workers + 2)
    downloaded_bytes = resumed_bytes
    session_bytes = 0
    started_at = time.monotonic()
    last_emit_at = 0.0
    last_meta_save_at = started_at
    completed_ok = False
    ready_part_path = None

    try:
        file_mode = 'r+b' if (resumed_bytes > 0 and os.path.isfile(part_path)) else 'wb+'
        with open(part_path, file_mode) as out_f:
            if file_mode == 'wb+':
                out_f.truncate(total_size)

            in_flight = {}
            active_range_futs = {}
            hedged_keys = set()
            finished_keys = set()
            retry_chunks = deque()
            chunk_requeues = {}
            chunk_durations = deque(maxlen=20)
            on_throttle_cb = (lambda rsn: trigger_downshift(rsn, force=False)) if auto_speed else None

            def choose_chunk_size(cur_conc):
                try:
                    profile_max = int(domain_profile.get('maxSpeed'))
                except (TypeError, ValueError):
                    profile_max = None
                if (profile_max is not None and profile_max <= 2) or cur_conc <= 1:
                    return DIRECT_SLOW_CHUNK_SIZE
                elapsed = max(0.05, time.monotonic() - started_at)
                speed_bps = session_bytes / elapsed if session_bytes > 0 else 0
                if speed_bps >= 6 * 1024 * 1024:
                    return DIRECT_FAST_CHUNK_SIZE
                if speed_bps >= 2 * 1024 * 1024:
                    return DIRECT_MID_CHUNK_SIZE
                return DIRECT_INITIAL_CHUNK_SIZE

            def submit_chunk(c_start, c_end, is_hedged=False):
                chunk_key = (c_start, c_end)
                attempt_cancel = threading.Event()

                def _chained_cancel_check():
                    return cancel_event.is_set() or attempt_cancel.is_set()

                class _CompositeCancel:
                    def is_set(self):
                        return _chained_cancel_check()

                comp_cancel = _CompositeCancel()
                fut = executor.submit(
                    _fetch_chunk_bytes,
                    stream_info,
                    c_start,
                    c_end,
                    comp_cancel,
                    conn_pool,
                    on_throttle_cb,
                )
                in_flight[fut] = {
                    'range': chunk_key,
                    'started': time.monotonic(),
                    'attempt_cancel': attempt_cancel,
                    'hedged': is_hedged,
                }
                active_range_futs.setdefault(chunk_key, set()).add(fut)

            def submit_more():
                with concurrency_lock:
                    cur_conc = active_concurrency
                max_queue = cur_conc * 2 if cur_conc > 1 else 1
                while len(active_range_futs) < max_queue and (retry_chunks or pending_ranges):
                    if _is_cancelled(cancel_event):
                        break
                    if retry_chunks:
                        c_start, c_end = retry_chunks.popleft()
                    else:
                        g_start, g_end = pending_ranges.popleft()
                        c_size = choose_chunk_size(cur_conc)
                        c_start = g_start
                        c_end = min(g_start + c_size - 1, g_end)
                        if c_end < g_end:
                            pending_ranges.appendleft((c_end + 1, g_end))
                    submit_chunk(c_start, c_end, is_hedged=False)

            submit_more()

            while in_flight:
                if protocol.stop_event.is_set() or protocol.pause_event.is_set():
                    cancel_event.set()
                    break

                done, _ = concurrent.futures.wait(
                    in_flight.keys(),
                    timeout=0.5,
                    return_when=concurrent.futures.FIRST_COMPLETED,
                )
                now_loop = time.monotonic()

                for fut in done:
                    info_entry = in_flight.pop(fut)
                    c_start, c_end = info_entry['range']
                    chunk_key = (c_start, c_end)
                    sibs = active_range_futs.get(chunk_key)
                    if sibs is not None:
                        sibs.discard(fut)
                        if not sibs:
                            active_range_futs.pop(chunk_key, None)

                    if chunk_key in finished_keys:
                        continue

                    try:
                        data = fut.result()
                        expected_len = c_end - c_start + 1
                        if len(data) != expected_len:
                            raise IOError(f'Short Range read ({len(data)} != {expected_len})')
                    except InterruptedError:
                        continue
                    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, IOError) as chunk_err:
                        # If a sibling hedged request is still running for this range, wait for it before failing
                        if active_range_futs.get(chunk_key):
                            continue
                        non_retryable = (
                            'ignored Range header' in str(chunk_err)
                            or (
                                isinstance(chunk_err, urllib.error.HTTPError)
                                and chunk_err.code not in (403, 429)
                                and chunk_err.code < 500
                            )
                        )
                        if non_retryable or not auto_speed:
                            raise
                        with concurrency_lock:
                            cur_conc = active_concurrency
                            recent_shift = (time.monotonic() - last_downshift_at) < 3.0
                        did_shift = trigger_downshift(f'chunk error: {chunk_err}', force=True)
                        requeue_count = chunk_requeues.get(chunk_key, 0)
                        if (did_shift or recent_shift or cur_conc > 1) and requeue_count < 3:
                            chunk_requeues[chunk_key] = requeue_count + 1
                            retry_chunks.append(chunk_key)
                            _sleep_interruptible(1.0, cancel_event)
                            continue
                        raise

                    finished_keys.add(chunk_key)
                    for other_fut in list(active_range_futs.pop(chunk_key, ())):
                        other_entry = in_flight.get(other_fut)
                        if other_entry:
                            other_entry['attempt_cancel'].set()

                    chunk_durations.append(max(0.01, now_loop - info_entry['started']))
                    out_f.seek(c_start)
                    out_f.write(data)
                    downloaded_bytes += expected_len
                    session_bytes += expected_len
                    completed_ranges = _merge_byte_ranges(completed_ranges + [[c_start, c_end]])

                    now = time.monotonic()
                    if meta_path and (now - last_meta_save_at) >= 2.0:
                        out_f.flush()
                        _save_direct_meta(meta_path, total_size, completed_ranges, stem, out_ext)
                        last_meta_save_at = now

                    if (now - last_emit_at) >= 0.25 or downloaded_bytes >= total_size:
                        last_emit_at = now
                        elapsed = max(0.05, now - started_at)
                        speed_bps = session_bytes / elapsed
                        speed_mb = speed_bps / (1024 * 1024)
                        speed_label = f'{speed_mb:.2f} MiB/s' if speed_mb >= 1.0 else f'{max(1.0, speed_bps / 1024):.0f} KiB/s'
                        remaining_bytes = max(0, total_size - downloaded_bytes)
                        eta_str = paths.format_seconds_hms(remaining_bytes / speed_bps) if speed_bps > 1024 else ''
                        pct = round(min(99.9, (downloaded_bytes / total_size) * 100.0), 1)
                        dl_mb = downloaded_bytes / (1024 * 1024)
                        with concurrency_lock:
                            cur_conc = active_concurrency
                        cur_tag = f'{cur_conc}x auto' if auto_speed else f'{cur_conc}x parallel'
                        msg = f'[download] {pct:.1f}% of {total_mb:.1f} MiB at {speed_label} ({cur_tag})'
                        protocol.send_message({
                            'status': 'progress',
                            'message': msg,
                            'rawLine': f'{msg} ({dl_mb:.1f}/{total_mb:.1f} MiB)',
                            'percentage': pct,
                            'speed': speed_label,
                            'eta': eta_str,
                            'workers': cur_conc,
                            'stalled': False,
                        })

                # Launch hedged twin for tail straggler chunks when nothing new remains queued
                if not pending_ranges and not retry_chunks and 0 < len(active_range_futs) <= 2:
                    if chunk_durations:
                        sorted_durs = sorted(chunk_durations)
                        median_dur = sorted_durs[len(sorted_durs) // 2]
                    else:
                        median_dur = 4.0
                    hedge_threshold = max(12.0, median_dur * 3.5)
                    for fut, info_entry in list(in_flight.items()):
                        ckey = info_entry['range']
                        if ckey in hedged_keys or ckey in finished_keys:
                            continue
                        if (now_loop - info_entry['started']) >= hedge_threshold:
                            hedged_keys.add(ckey)
                            submit_chunk(ckey[0], ckey[1], is_hedged=True)

                submit_more()

            if protocol.pause_event.is_set() and meta_path:
                out_f.flush()
                _save_direct_meta(meta_path, total_size, completed_ranges, stem, out_ext)

        if protocol.pause_event.is_set():
            meta['preserve_temp_dir'] = True
            pct = round(min(99.9, (downloaded_bytes / total_size) * 100.0), 1)
            protocol.send_message({
                'status': 'paused',
                'tempDir': meta.get('temp_dir'),
                'percentage': pct,
                'message': 'Download paused (progress saved)',
            })
            return True

        if protocol.stop_event.is_set():
            return True

        needs_remux = (not is_audio_original) and ((url_ext != '.mp4') or bool(meta.get('has_disguised_ext')))
        if needs_remux:
            ffmpeg_path = os.path.join(base_path, 'ffmpeg.exe')
            if not os.path.isfile(ffmpeg_path):
                return False
            res = subprocess.run(
                [
                    ffmpeg_path, '-y', '-hide_banner', '-loglevel', 'error',
                    '-i', part_path, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', remux_part_path,
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=120,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            if res.returncode != 0 or not os.path.isfile(remux_part_path) or os.path.getsize(remux_part_path) <= 0:
                return False
            try:
                os.remove(part_path)
            except OSError:
                pass
            ready_part_path = remux_part_path
        else:
            ready_part_path = part_path

        saved_path, rename_err = paths.finalize_part_file(
            ready_part_path,
            final_path,
            on_retry=lambda: protocol.send_message({
                'status': 'progress',
                'message': 'Finalizing file (waiting for Windows file lock)...',
                'rawLine': 'Retrying file finalize due to temporary Windows lock...',
                'percentage': 100,
            }),
        )
        if saved_path:
            completed_ok = True
            if meta_path and os.path.exists(meta_path):
                try:
                    os.remove(meta_path)
                except OSError:
                    pass
            paths._record_downloaded_paths([saved_path])
            saved_size = None
            try:
                saved_size = os.path.getsize(saved_path)
            except OSError:
                pass
            success_msg = {
                'status': 'success',
                'filepath': saved_path,
                'filesize': saved_size,
                'message': 'Download complete!',
            }
            if downshifted_during_run and meta.get('url_host'):
                success_msg['domainHint'] = {
                    'host': meta['url_host'],
                    'maxSpeed': active_concurrency,
                }
            protocol.send_message(success_msg)
            return True

        protocol.send_message({
            'status': 'error',
            'message': f'Download finished, but rename was blocked ({rename_err}). File kept safely at: {ready_part_path}',
        })
        completed_ok = True
        return True

    except Exception as err:
        if protocol.pause_event.is_set() and meta_path:
            _save_direct_meta(meta_path, total_size, completed_ranges, stem, out_ext)
            meta['preserve_temp_dir'] = True
            pct = round(min(99.9, (downloaded_bytes / total_size) * 100.0), 1)
            protocol.send_message({
                'status': 'paused',
                'tempDir': meta.get('temp_dir'),
                'percentage': pct,
                'message': 'Download paused (progress saved)',
            })
            return True
        if protocol.stop_event.is_set():
            return True
        if (
            isinstance(err, urllib.error.HTTPError)
            and err.code in (403, 410)
            and downloaded_bytes > 0
            and meta.get('temp_dir')
            and meta_path
        ):
            _save_direct_meta(meta_path, total_size, completed_ranges, stem, out_ext)
            meta['preserve_temp_dir'] = True
            protocol.send_message({
                'status': 'error',
                'message': f'Stream link expired (HTTP {err.code}) — refresh tab & resume',
                'resumableTempDir': meta['temp_dir'],
                'needsTokenRefresh': True,
            })
            return True
        protocol.send_message({
            'status': 'progress',
            'rawLine': f'Parallel direct Range download fell back to yt-dlp ({err})',
            'logOnly': True,
        })
        return False
    finally:
        cancel_event.set()
        try:
            executor.shutdown(wait=False, cancel_futures=True)
        except TypeError:
            executor.shutdown(wait=False)
        conn_pool.close_all()
        if not completed_ok and not meta.get('preserve_temp_dir'):
            for tmp_p in (part_path, remux_part_path, meta_path):
                if tmp_p and os.path.exists(tmp_p):
                    try:
                        os.remove(tmp_p)
                    except OSError:
                        pass
