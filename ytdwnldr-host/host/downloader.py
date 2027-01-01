"""Background yt-dlp download worker with live stream recording and playlist progress."""

from collections import deque
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time

from host import media, paths, protocol, proxy

STALL_WARN_SECONDS = 45.0
STALL_ABORT_SECONDS = 110.0
STALL_CHECK_INTERVAL = 5.0
DOWNSHIFT_COOLDOWN_SECONDS = 4.0
DOWNSHIFT_COOLDOWN_BY_SPEED = {4: 4.0, 2: 10.0, 1: 20.0}
IMPERSONATE_SWITCH_COOLDOWN_SECONDS = 8.0
SKIP_STORM_COOLDOWN_SECONDS = 25.0


def get_downshift_cooldown_seconds(next_speed):
    """Return escalating cooldown delay before retrying at next_speed."""
    if DOWNSHIFT_COOLDOWN_SECONDS <= 0:
        return 0.0
    return float(DOWNSHIFT_COOLDOWN_BY_SPEED.get(next_speed, DOWNSHIFT_COOLDOWN_SECONDS))


def _sleep_cooldown(seconds, on_tick=None):
    """Sleep briefly in small slices so stop_event/pause_event cancel cooldown immediately."""
    try:
        dur = float(seconds or 0)
    except (TypeError, ValueError):
        dur = 0.0
    if dur <= 0:
        return
    waited = 0.0
    last_reported = None
    while waited < dur and not protocol.stop_event.is_set() and not protocol.pause_event.is_set():
        if callable(on_tick) and waited >= 1.0:
            remaining = max(0, int(math.ceil(dur - waited)))
            if remaining > 0 and remaining != last_reported:
                last_reported = remaining
                on_tick(remaining)
        step = min(0.2, dur - waited)
        time.sleep(step)
        waited += step


def _run_cooldown(seconds, status_prefix, workers=None):
    """Run an interruptible cooldown, emitting countdown status updates for longer waits."""
    if seconds <= 0:
        _sleep_cooldown(seconds)
        return
    if seconds >= 6.0:
        def _tick(rem):
            payload = {
                'status': 'progress',
                'message': f'{status_prefix} ({rem}s)...',
                'percentage': None,
            }
            if workers:
                payload['workers'] = workers
            protocol.send_message(payload)

        _sleep_cooldown(seconds, on_tick=_tick)
    else:
        _sleep_cooldown(seconds)


def _has_nonempty_files(directory):
    """Return True if directory contains at least one non-empty file."""
    if not directory or not os.path.isdir(directory):
        return False
    try:
        for _, _, filenames in os.walk(directory):
            for fname in filenames:
                fpath = os.path.join(_, fname)
                try:
                    if os.path.isfile(fpath) and os.path.getsize(fpath) > 0:
                        return True
                except OSError:
                    continue
    except OSError:
        pass
    return False


def _clear_temp_dir_contents(temp_dir):
    """Delete leftover files/subfolders inside temp_dir without removing temp_dir itself."""
    if not temp_dir or not os.path.isdir(temp_dir):
        return
    for entry in os.listdir(temp_dir):
        entry_path = os.path.join(temp_dir, entry)
        try:
            if os.path.isdir(entry_path):
                shutil.rmtree(entry_path, ignore_errors=True)
            else:
                os.remove(entry_path)
        except OSError:
            pass


def _safe_filesize(filepath):
    """Return file size in bytes or None if unavailable."""
    try:
        return os.path.getsize(filepath)
    except OSError:
        return None


def do_download(message, output_dir=None):
    """Handle the entire download process in a background worker thread."""
    cookie_file_path = None
    header_config_path = None
    job_temp_dir = None
    preserve_temp_dir = False
    meta = {}
    protocol.prevent_system_sleep()
    try:
        base_path = paths.get_base_path()
        yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
        if not os.path.exists(yt_dlp_path):
            protocol.send_message({'status': 'error', 'message': 'yt-dlp.exe not found'})
            return

        cookie_file_path = paths.create_temp_cookie_file(message.get('cookiesTxt'))
        sanitized_headers = paths.sanitize_custom_headers(message.get('customHeaders'))
        header_config_path = paths.create_temp_header_config(sanitized_headers)
        try:
            output_path = os.path.abspath(output_dir) if output_dir else paths.resolve_output_path(message.get('downloadDir'))
            os.makedirs(output_path, exist_ok=True)
            items_before = set(os.listdir(output_path)) if os.path.isdir(output_path) else set()
            resumed_temp_dir = paths.validate_resumable_temp_dir(message.get('resumeTempDir'), output_path)
            job_temp_dir = resumed_temp_dir or tempfile.mkdtemp(prefix='.yt_', dir=output_path)
            cmd, meta = media.build_download_command(
                message,
                base_path,
                output_path,
                cookie_file_path=cookie_file_path,
                header_config_path=header_config_path,
                temp_dir=job_temp_dir,
            )
        except ValueError as err:
            protocol.send_message({'status': 'error', 'message': str(err)})
            return

        if cookie_file_path:
            protocol.send_message({
                'status': 'progress',
                'rawLine': 'Using Chrome browser cookies for authentication',
                'logOnly': True
            })

        # Try fast 8 MiB chunked-Range proxy for single-video cropped downloads first
        if proxy.try_fast_chunked_crop(message, meta, base_path, output_path):
            return

        # Try fast multi-connection Range downloader for large direct external MP4 streams
        if proxy.try_fast_parallel_direct_download(message, meta, base_path, output_path):
            return

        # Reuse -J info JSON if try_fast_chunked_crop already scraped the page metadata
        info_json_path = meta.get('info_json_path')
        if info_json_path and os.path.isfile(info_json_path):
            if len(cmd) >= 2 and cmd[-2] == '--':
                cmd[-2:] = ['--load-info-json', info_json_path]
            protocol.send_message({
                'status': 'progress',
                'rawLine': 'Reusing extracted stream metadata (skipped duplicate page fetch)',
                'logOnly': True
            })

        if meta.get('has_crop_range') and meta.get('detected_hls') and not meta.get('is_hls_stream'):
            insert_at = cmd.index('--') if '--' in cmd else len(cmd)
            cmd[insert_at:insert_at] = ['--downloader-args', paths.HLS_FFMPEG_INPUT_ARGS]

        if meta.get('detected_nonstandard_ext') and not meta.get('has_disguised_ext'):
            if meta.get('has_crop_range'):
                muxer_fmt = 'matroska' if meta.get('format_type') == 'mp3' else 'mp4'
                media._inject_ffmpeg_output_muxer(cmd, muxer_fmt)
            if meta.get('format_type') == 'mp4' and '--remux-video' not in cmd:
                insert_at = cmd.index('--') if '--' in cmd else len(cmd)
                cmd[insert_at:insert_at] = ['--remux-video', 'mp4']

        if meta['has_crop_range']:
            crop_info = []
            if meta['crop_start']:
                crop_info.append(f"from {meta['crop_start']}")
            if meta['crop_end']:
                crop_info.append(f"to {meta['crop_end']}")

            if meta['exact_cut']:
                init_msg = (
                    f'Downloading & encoding clip (GPU {meta["gpu_encoder_name"]}): {" ".join(crop_info)}'
                    if meta['gpu_encoder_name']
                    else f'Downloading & encoding clip: {" ".join(crop_info)}'
                )
            else:
                init_msg = f'Downloading clip (fast lossless): {" ".join(crop_info)}'

            protocol.send_message({
                'status': 'progress',
                'message': init_msg,
                'rawLine': init_msg,
                'percentage': None
            })

        env = os.environ.copy()
        env['PYTHONIOENCODING'] = 'utf-8'
        env['PYTHONUTF8'] = '1'

        auto_speed = bool(meta.get('auto_speed'))
        current_speed = int(meta.get('concurrent_fragments', 2))
        used_aria2c = bool(meta.get('aria2c_path')) and ('--downloader' in cmd)
        crop_duration = meta['crop_duration']
        is_live_recording = bool(meta.get('is_live_hint') or meta.get('live_from_start'))
        live_duration_limit = meta.get('live_duration_seconds')
        learned_hints = {}
        tried_impersonate = bool(meta.get('use_impersonate'))
        tried_ipv4 = bool(meta.get('force_ipv4'))
        last_percentage = 0.0
        total_skipped_fragments = 0
        transient_recovery_count = 0
        highest_nonplaylist_pct = 0.0

        throttle_markers = (
            'http error 429',
            'too many requests',
            'http error 502',
            'bad gateway',
            'http error 503',
            'http error 504',
            'gateway timeout',
            'skipping fragment',
            'connection reset',
            'remotedisconnected',
            'timed out',
        )

        while True:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding='utf-8',
                errors='replace',
                universal_newlines=True,
                env=env,
                creationflags=subprocess.CREATE_NO_WINDOW
            )
            with protocol.process_lock:
                protocol.download_process = proc

            reported_files = []
            reported_seen = set()
            destination_files = []
            destination_seen = set()
            fallback_files = []
            fallback_seen = set()
            error_lines = []
            attempt_lines = deque(maxlen=60)
            skipped_fragments = 0
            consecutive_skips = 0
            max_frag_index_seen = -1
            throttle_timestamps = deque()
            proactive_downshift = False
            proactive_impersonate = False
            proactive_skip_recovery = False
            subtitles_embedded_ok = False
            no_subtitles_to_embed = False
            last_activity_at = time.monotonic()
            saw_progress = False
            stall_warned = False
            stalled_abort = False
            watchdog_stop = threading.Event()

            def _stall_watchdog():
                nonlocal stall_warned, stalled_abort
                while not watchdog_stop.wait(STALL_CHECK_INTERVAL):
                    if (
                        protocol.stop_event.is_set()
                        or protocol.pause_event.is_set()
                        or protocol.save_stop_event.is_set()
                        or is_live_recording
                        or proc.poll() is not None
                    ):
                        break
                    idle = time.monotonic() - last_activity_at
                    if saw_progress and not stall_warned and idle >= STALL_WARN_SECONDS:
                        stall_warned = True
                        protocol.send_message({
                            'status': 'progress',
                            'message': 'Connection stalled — waiting/reconnecting...',
                            'rawLine': f'No progress received for {int(idle)}s (stalled)...',
                            'stalled': True,
                            'workers': current_speed if not meta.get('is_youtube') else None,
                        })
                    if idle >= STALL_ABORT_SECONDS:
                        stalled_abort = True
                        protocol.terminate_process_tree(proc)
                        break

            stall_thread = threading.Thread(target=_stall_watchdog, daemon=True)
            stall_thread.start()

            live_timer = None
            auto_stop_lock = threading.Lock()

            def trigger_live_save_stop(reason_msg=None):
                with auto_stop_lock:
                    already_stopping = protocol.save_stop_event.is_set()
                    protocol.save_stop_event.set()
                if already_stopping:
                    return
                if reason_msg:
                    protocol.send_message({
                        'status': 'progress',
                        'message': reason_msg,
                        'rawLine': reason_msg,
                        'percentage': None,
                        'isLive': True,
                    })
                threading.Thread(target=protocol._graceful_stop_process, args=(proc, 3.5), daemon=True).start()

            def ensure_live_timer(remaining_seconds=None):
                nonlocal live_timer
                if is_live_recording and live_duration_limit and live_timer is None:
                    delay = remaining_seconds if remaining_seconds is not None else (live_duration_limit + 5)
                    delay = max(2.0, float(delay))
                    live_timer = threading.Timer(
                        delay,
                        lambda: trigger_live_save_stop('Duration limit reached — finalizing live recording...')
                    )
                    live_timer.daemon = True
                    live_timer.start()

            def handle_live_elapsed(elapsed):
                if is_live_recording and live_duration_limit:
                    if not meta.get('live_from_start') and live_timer is None:
                        remaining = max(5.0, (live_duration_limit - elapsed) + 10.0)
                        ensure_live_timer(remaining)
                    if elapsed >= live_duration_limit and not protocol.save_stop_event.is_set():
                        trigger_live_save_stop('Duration limit reached — finalizing live recording...')

            playlist_index = 0
            playlist_total = 0
            playlist_completed = 0
            playlist_title = ''
            playlist_item_title = ''
            playlist_item_pct = 0.0

            def get_playlist_progress():
                if not meta['download_playlist'] or playlist_total <= 0:
                    return None
                effective_completed = min(playlist_total, max(playlist_completed, max(0, playlist_index - 1)))
                overall = min(99.9, max(0.0, ((effective_completed + (playlist_item_pct / 100.0)) / playlist_total) * 100.0))
                return {
                    'index': max(1, min(playlist_total, playlist_index or 1)),
                    'total': playlist_total,
                    'overallPercentage': round(overall, 1),
                    'itemTitle': playlist_item_title,
                    'playlistTitle': playlist_title,
                }

            try:
                for raw_line in proc.stdout:
                    if protocol.stop_event.is_set() or protocol.pause_event.is_set():
                        break

                    line = raw_line.strip()
                    if not line:
                        continue
                    last_activity_at = time.monotonic()
                    stall_warned = False
                    attempt_lines.append(line)

                    if re.search(r'skipping fragment \d+', line, re.IGNORECASE):
                        skipped_fragments += 1
                        total_skipped_fragments += 1
                        consecutive_skips += 1

                    if not meta.get('is_youtube') and not is_live_recording:
                        lower_line = line.lower()
                        if any(marker in lower_line for marker in throttle_markers):
                            now_t = time.monotonic()
                            throttle_timestamps.append(now_t)
                            while throttle_timestamps and (now_t - throttle_timestamps[0]) > 45.0:
                                throttle_timestamps.popleft()
                            if len(throttle_timestamps) >= 4:
                                if auto_speed and current_speed > 1:
                                    protocol.send_message({'status': 'progress', 'rawLine': line, 'logOnly': True})
                                    proactive_downshift = True
                                    protocol.terminate_process_tree(proc)
                                    break
                                if (
                                    not tried_impersonate
                                    and media.is_impersonate_candidate_error(attempt_lines)
                                    and media.detect_impersonate_support(base_path)
                                ):
                                    protocol.send_message({'status': 'progress', 'rawLine': line, 'logOnly': True})
                                    proactive_impersonate = True
                                    protocol.terminate_process_tree(proc)
                                    break
                        if consecutive_skips >= 3:
                            if (
                                not tried_impersonate
                                and media.is_impersonate_candidate_error(attempt_lines)
                                and media.detect_impersonate_support(base_path)
                            ):
                                protocol.send_message({'status': 'progress', 'rawLine': line, 'logOnly': True})
                                proactive_impersonate = True
                                protocol.terminate_process_tree(proc)
                                break
                            if transient_recovery_count < 2 and media.is_transient_skip_error_lines(attempt_lines):
                                protocol.send_message({'status': 'progress', 'rawLine': line, 'logOnly': True})
                                proactive_skip_recovery = True
                                protocol.terminate_process_tree(proc)
                                break

                    if line.startswith('YTDWNLDR_DURATION:'):
                        dur_str = line[len('YTDWNLDR_DURATION:'):].strip()
                        try:
                            total_dur = float(dur_str)
                            if meta['has_crop_range'] and crop_duration is None and total_dur > 0:
                                crop_duration = max(1.0, total_dur - meta['start_seconds'])
                        except ValueError:
                            pass
                        continue

                    if line.startswith('YTDWNLDR_IS_LIVE:'):
                        live_val = line[len('YTDWNLDR_IS_LIVE:'):].strip().lower()
                        if live_val == 'true':
                            is_live_recording = True
                            protocol.send_message({
                                'status': 'progress',
                                'message': 'Recording live stream...',
                                'rawLine': 'Live stream detected — recording...',
                                'percentage': None,
                                'isLive': True,
                            })
                        elif live_val == 'false':
                            is_live_recording = False
                        continue

                    if line.startswith('YTDWNLDR_ITEM:'):
                        raw_item = line[len('YTDWNLDR_ITEM:'):]
                        idx_str, total_str, title_str = (raw_item.split('|', 2) + ['', '', ''])[:3]
                        if idx_str.strip().isdigit():
                            new_idx = int(idx_str.strip())
                            if new_idx != playlist_index:
                                playlist_item_pct = 0.0
                            playlist_index = new_idx
                        if total_str.strip().isdigit():
                            playlist_total = int(total_str.strip())
                        if playlist_index > 0:
                            playlist_completed = max(playlist_completed, playlist_index - 1)
                        cleaned_item_title = title_str.strip()
                        if cleaned_item_title and cleaned_item_title not in ('NA', 'None'):
                            playlist_item_title = cleaned_item_title
                        pl_prog = get_playlist_progress()
                        if playlist_total > 0 and playlist_item_title:
                            item_msg = f'Video {playlist_index} of {playlist_total}: {playlist_item_title}'
                        elif playlist_total > 0:
                            item_msg = f'Downloading item {playlist_index} of {playlist_total}...'
                        else:
                            item_msg = line
                        item_payload = {
                            'status': 'progress',
                            'message': item_msg,
                            'rawLine': line,
                            'percentage': 0.0,
                        }
                        if pl_prog is not None:
                            item_payload['playlistProgress'] = pl_prog
                        protocol.send_message(item_payload)
                        continue

                    if line.startswith('YTDWNLDR_FILEPATH:'):
                        path_part = line[len('YTDWNLDR_FILEPATH:'):]
                        paths._add_unique_path(reported_files, reported_seen, path_part)
                        if meta['download_playlist'] and playlist_total > 0:
                            playlist_completed = max(playlist_completed, playlist_index if playlist_index > 0 else playlist_completed + 1)
                            playlist_item_pct = 0.0
                        continue

                    if meta['download_playlist']:
                        pl_title_match = re.match(r'^\[download\]\s+Downloading playlist:\s+(.+)$', line)
                        if pl_title_match:
                            playlist_title = pl_title_match.group(1).strip()

                        pl_item_match = re.match(r'^\[download\]\s+Downloading item\s+(\d+)\s+of\s+(\d+)', line)
                        if pl_item_match:
                            playlist_index = int(pl_item_match.group(1))
                            playlist_total = int(pl_item_match.group(2))
                            playlist_completed = max(playlist_completed, max(0, playlist_index - 1))
                            playlist_item_pct = 0.0
                            playlist_item_title = ''

                    dest_match = re.match(r'^\[download\]\s+Destination:\s+(.+)$', line)
                    if dest_match:
                        paths._add_unique_path(destination_files, destination_seen, dest_match.group(1))

                    sub_match = re.match(r'^\[info\]\s+Writing video subtitles.*?to:\s+(.+)$', line)
                    if sub_match:
                        paths._add_unique_path(destination_files, destination_seen, sub_match.group(1))

                    already_match = re.match(r'^\[download\]\s+(.+?)\s+has already been downloaded', line)
                    if already_match:
                        already_path = already_match.group(1).strip().strip('"').strip("'")
                        if already_path and not paths._is_partial_or_temp_name(os.path.basename(already_path)):
                            paths._add_unique_path(reported_files, reported_seen, already_path)
                            if meta['download_playlist'] and playlist_total > 0:
                                playlist_completed = max(playlist_completed, playlist_index if playlist_index > 0 else playlist_completed + 1)
                                playlist_item_pct = 0.0

                    merger_match = re.match(r'^\[Merger\]\s+Merging formats into\s+"(.+?)"', line)
                    if merger_match:
                        paths._add_unique_path(fallback_files, fallback_seen, merger_match.group(1))
                        paths._add_unique_path(destination_files, destination_seen, merger_match.group(1))

                    audio_match = re.match(r'^\[ExtractAudio\]\s+(?:Destination:\s+|Not converting audio\s+)(.+?)(?:;|$)', line)
                    if audio_match:
                        paths._add_unique_path(fallback_files, fallback_seen, audio_match.group(1))
                        paths._add_unique_path(destination_files, destination_seen, audio_match.group(1))

                    line_lower = line.lower()
                    if '[embedsubtitle] embedding subtitles in' in line_lower:
                        subtitles_embedded_ok = True
                        no_subtitles_to_embed = False
                    elif "[embedsubtitle] there aren't any subtitles to embed" in line_lower:
                        no_subtitles_to_embed = True

                    if 'ERROR:' in line:
                        err_detail = line.split('ERROR:', 1)[1].strip()
                        if err_detail:
                            error_lines.append(err_detail)
                    elif ': error:' in line.lower():
                        err_detail = line.split(':', 1)[1].strip()
                        if err_detail:
                            error_lines.append(err_detail)

                    if media._handle_ffmpeg_line(
                        raw_line,
                        line,
                        crop_duration,
                        exact_cut=meta['exact_cut'],
                        playlist_progress=get_playlist_progress(),
                        is_live=is_live_recording,
                        live_duration=live_duration_limit,
                        on_elapsed=handle_live_elapsed,
                    ):
                        continue

                    parsed_prog = media.parse_ytdlp_progress_line(line)
                    percentage = parsed_prog['percentage']
                    frag_index = parsed_prog.get('frag_index')
                    frag_total = parsed_prog.get('frag_total')
                    is_zero_speed = parsed_prog['speed'].lower().startswith('0.00b')
                    if frag_index is not None and frag_index > max_frag_index_seen and not is_zero_speed:
                        max_frag_index_seen = frag_index
                        consecutive_skips = 0
                        if throttle_timestamps:
                            throttle_timestamps.popleft()
                    if percentage is not None:
                        saw_progress = True
                        if not meta['download_playlist']:
                            percentage = max(highest_nonplaylist_pct, percentage)
                            highest_nonplaylist_pct = percentage
                        last_percentage = percentage
                        if meta['download_playlist'] and playlist_total > 0:
                            playlist_item_pct = max(playlist_item_pct, min(100.0, percentage))

                    pl_prog = get_playlist_progress()
                    prog_msg = {
                        'status': 'progress',
                        'message': line,
                        'rawLine': line,
                        'percentage': percentage,
                        'stalled': False,
                    }
                    if parsed_prog['speed']:
                        prog_msg['speed'] = parsed_prog['speed']
                    if parsed_prog['eta']:
                        prog_msg['eta'] = parsed_prog['eta']
                    if frag_total and frag_index is not None:
                        prog_msg['fragProgress'] = f'{frag_index}/{frag_total}'
                    if total_skipped_fragments > 0:
                        prog_msg['skippedFragments'] = total_skipped_fragments
                    if not meta.get('is_youtube') and not is_live_recording:
                        prog_msg['workers'] = current_speed
                    if pl_prog is not None:
                        prog_msg['playlistProgress'] = pl_prog
                    if is_live_recording:
                        prog_msg['isLive'] = True
                    protocol.send_message(prog_msg)

                if (protocol.stop_event.is_set() or protocol.pause_event.is_set()) and proc.poll() is None:
                    protocol.terminate_process_tree(proc)

                return_code = proc.wait()
            finally:
                watchdog_stop.set()
                if live_timer is not None:
                    live_timer.cancel()
                    live_timer = None
                with protocol.process_lock:
                    if protocol.download_process is proc:
                        protocol.download_process = None

            if not protocol.stop_event.is_set() and not protocol.save_stop_event.is_set() and not protocol.pause_event.is_set():
                if (
                    return_code != 0
                    and used_aria2c
                    and not media.is_permanent_ytdlp_error(error_lines)
                    and (media.is_tls_error_lines(attempt_lines) or stalled_abort or not auto_speed)
                ):
                    _clear_temp_dir_contents(job_temp_dir)
                    learned_hints['skipAria2c'] = True
                    detail = f' ({error_lines[-1]})' if error_lines else ''
                    protocol.send_message({
                        'status': 'progress',
                        'message': 'aria2c failed (TLS/network error) — retrying with built-in downloader...',
                        'rawLine': f'aria2c failed{detail} — retrying with built-in yt-dlp downloader...',
                        'percentage': None,
                    })
                    cmd = media.strip_aria2c_args(cmd)
                    used_aria2c = False
                    continue

                if proactive_impersonate:
                    tried_impersonate = True
                    learned_hints['impersonate'] = True
                    if used_aria2c:
                        _clear_temp_dir_contents(job_temp_dir)
                        chunk_by_speed = {4: '4M', 2: '2M', 1: '1M'}
                        cmd = media.strip_aria2c_args(cmd, chunk_size=chunk_by_speed.get(current_speed, '10M'))
                        used_aria2c = False
                        learned_hints['skipAria2c'] = True
                    if '--impersonate' not in cmd:
                        cmd = media.add_flag_before_separator(cmd, '--impersonate', 'chrome')
                    cd_secs = 0.0 if DOWNSHIFT_COOLDOWN_SECONDS <= 0 else IMPERSONATE_SWITCH_COOLDOWN_SECONDS
                    imp_msg = {
                        'status': 'progress',
                        'message': 'Server throttling/502 errors — switching to Chrome TLS/HTTP2 & resuming...',
                        'rawLine': (
                            f'Repeated server errors — cooling down {int(cd_secs)}s and retrying with --impersonate chrome...'
                            if cd_secs > 0
                            else 'Repeated server errors — retrying with --impersonate chrome...'
                        ),
                        'percentage': None,
                    }
                    if not meta.get('is_youtube'):
                        imp_msg['workers'] = current_speed
                    if learned_hints and meta.get('url_host'):
                        imp_msg['domainHint'] = {'host': meta['url_host'], **learned_hints}
                    protocol.send_message(imp_msg)
                    _run_cooldown(
                        cd_secs,
                        'Cooling down before Chrome TLS/HTTP2 retry',
                        workers=current_speed if not meta.get('is_youtube') else None,
                    )
                    if protocol.stop_event.is_set() or protocol.pause_event.is_set():
                        break
                    continue

                if proactive_skip_recovery:
                    transient_recovery_count += 1
                    cd_secs = 0.0 if DOWNSHIFT_COOLDOWN_SECONDS <= 0 else SKIP_STORM_COOLDOWN_SECONDS
                    skip_msg = {
                        'status': 'progress',
                        'message': f'Server skipped {consecutive_skips} fragments in a row — cooling down {int(cd_secs)}s before resuming...',
                        'rawLine': f'Skip storm detected ({consecutive_skips} consecutive skipped fragments) — cooling down {int(cd_secs)}s before resuming...',
                        'percentage': None,
                    }
                    if not meta.get('is_youtube'):
                        skip_msg['workers'] = current_speed
                    protocol.send_message(skip_msg)
                    _run_cooldown(
                        cd_secs,
                        'Cooling down before resuming fragments',
                        workers=current_speed if not meta.get('is_youtube') else None,
                    )
                    if protocol.stop_event.is_set() or protocol.pause_event.is_set():
                        break
                    continue

                if (proactive_downshift or stalled_abort or (return_code != 0 and not media.is_permanent_ytdlp_error(error_lines))) and auto_speed:
                    next_speed = media.next_downshift_speed(current_speed)
                    if next_speed is not None:
                        cd_secs = get_downshift_cooldown_seconds(next_speed)
                        upgrade_impersonate = (
                            not meta.get('is_youtube')
                            and not tried_impersonate
                            and media.is_impersonate_candidate_error(attempt_lines)
                            and media.detect_impersonate_support(base_path)
                        )
                        new_cmd = media.set_concurrency_args(cmd, next_speed)
                        if upgrade_impersonate:
                            if '--downloader' in new_cmd:
                                chunk_by_speed = {4: '4M', 2: '2M', 1: '1M'}
                                new_cmd = media.strip_aria2c_args(new_cmd, chunk_size=chunk_by_speed.get(next_speed, '10M'))
                                learned_hints['skipAria2c'] = True
                            if '--impersonate' not in new_cmd:
                                new_cmd = media.add_flag_before_separator(new_cmd, '--impersonate', 'chrome')
                            tried_impersonate = True
                            learned_hints['impersonate'] = True
                        now_aria2c = '--downloader' in new_cmd
                        if used_aria2c and not now_aria2c:
                            _clear_temp_dir_contents(job_temp_dir)
                        if proactive_downshift or stalled_abort or saw_progress:
                            learned_hints['maxSpeed'] = next_speed
                        reason = (
                            'connection stalled'
                            if stalled_abort
                            else ('throttling/connection drops' if proactive_downshift else (error_lines[-1] if error_lines else f'exit code {return_code}'))
                        )
                        if upgrade_impersonate:
                            downshift_text = f'Problems at {current_speed}x — switching to Chrome TLS/HTTP2 & downshifting to {next_speed}x...'
                            downshift_raw = f'Speed {current_speed}x hit errors ({reason}) — cooling down & downshifting to {next_speed}x with --impersonate chrome...'
                        else:
                            downshift_text = f'Problems at {current_speed}x — cooling down & downshifting to {next_speed}x...'
                            downshift_raw = f'Speed {current_speed}x hit errors ({reason}) — cooling down & downshifting to {next_speed}x...'
                        down_msg = {
                            'status': 'progress',
                            'message': downshift_text,
                            'rawLine': downshift_raw,
                            'percentage': None,
                            'workers': next_speed,
                        }
                        if learned_hints and meta.get('url_host'):
                            down_msg['domainHint'] = {'host': meta['url_host'], **learned_hints}
                        protocol.send_message(down_msg)
                        _run_cooldown(cd_secs, f'Cooling down before resuming at {next_speed}x', workers=next_speed)
                        if protocol.stop_event.is_set() or protocol.pause_event.is_set():
                            break
                        cmd = new_cmd
                        current_speed = next_speed
                        used_aria2c = now_aria2c
                        continue

                if return_code != 0 and not meta.get('is_youtube') and not media.is_permanent_ytdlp_error(error_lines):
                    if not tried_ipv4 and (stalled_abort or media.is_ipv6_or_network_timeout_error(attempt_lines)):
                        tried_ipv4 = True
                        learned_hints['forceIpv4'] = True
                        cmd = media.add_flag_before_separator(cmd, '--force-ipv4')
                        protocol.send_message({
                            'status': 'progress',
                            'message': 'Network timeout — retrying with IPv4...',
                            'rawLine': 'Retrying with --force-ipv4 (preserving partial progress)...',
                            'percentage': None,
                        })
                        continue

                    if not tried_impersonate and media.is_impersonate_candidate_error(attempt_lines) and media.detect_impersonate_support(base_path):
                        tried_impersonate = True
                        learned_hints['impersonate'] = True
                        if used_aria2c:
                            _clear_temp_dir_contents(job_temp_dir)
                            cmd = media.strip_aria2c_args(cmd)
                            used_aria2c = False
                            learned_hints['skipAria2c'] = True
                        cmd = media.add_flag_before_separator(cmd, '--impersonate', 'chrome')
                        protocol.send_message({
                            'status': 'progress',
                            'message': 'Host throttled/blocked request — retrying with browser TLS impersonation...',
                            'rawLine': 'Retrying with --impersonate chrome...',
                            'percentage': None,
                        })
                        continue
            break

        if protocol.pause_event.is_set():
            preserve_temp_dir = True
            protocol.send_message({
                'status': 'paused',
                'tempDir': job_temp_dir,
                'percentage': last_percentage,
                'message': 'Download paused (progress saved)',
            })
            return

        if protocol.stop_event.is_set():
            removed = paths._cleanup_stopped_download_artifacts(
                output_path,
                items_before,
                destination_files,
                reported_files,
                temp_dir=job_temp_dir,
            )
            if removed > 0:
                protocol.send_message({
                    'status': 'progress',
                    'rawLine': f'Cleaned up {removed} partial file(s).',
                    'logOnly': True
                })
            return

        if protocol.save_stop_event.is_set():
            resolved_saved = []
            resolved_saved_seen = set()
            for candidate in reported_files + fallback_files:
                if os.path.isfile(candidate) and os.path.getsize(candidate) > 0:
                    paths._add_unique_path(resolved_saved, resolved_saved_seen, candidate)

            if resolved_saved:
                paths._record_downloaded_paths(resolved_saved)
                protocol.send_message({
                    'status': 'success',
                    'filepath': resolved_saved[0],
                    'filesize': _safe_filesize(resolved_saved[0]),
                    'message': 'Live recording saved!'
                })
                return

            protocol.send_message({
                'status': 'progress',
                'message': 'Finalizing live recording...',
                'rawLine': 'Remuxing captured live stream to playable file...',
                'percentage': None,
                'isLive': True,
            })
            saved_path, salvage_err = media._salvage_live_recording(
                output_path,
                items_before,
                destination_files,
                meta,
                base_path,
                temp_dir=job_temp_dir,
            )
            if saved_path:
                paths._record_downloaded_paths([saved_path])
                protocol.send_message({
                    'status': 'success',
                    'filepath': saved_path,
                    'filesize': _safe_filesize(saved_path),
                    'message': 'Live recording saved!'
                })
            else:
                paths._cleanup_stopped_download_artifacts(
                    output_path,
                    items_before,
                    destination_files,
                    reported_files,
                    temp_dir=job_temp_dir,
                )
                protocol.send_message({
                    'status': 'stopped',
                    'message': salvage_err or 'Stopped before any live video data was captured.'
                })
            return

        if return_code != 0:
            if error_lines:
                err_msg = error_lines[-1]
            else:
                err_msg = f'Download failed (exit code {return_code})'
            if len(err_msg) > 220:
                err_msg = err_msg[:217] + '...'

            err_payload = {'status': 'error', 'message': err_msg}
            has_partials = _has_nonempty_files(job_temp_dir)
            token_expired = media.is_token_expired_error(error_lines)
            if has_partials and (not media.is_permanent_ytdlp_error(error_lines) or token_expired):
                preserve_temp_dir = True
                err_payload['resumableTempDir'] = job_temp_dir
                if meta.get('is_sniffed_stream') and token_expired:
                    err_payload['needsTokenRefresh'] = True
            protocol.send_message(err_payload)
            return

        resolved_files = []
        resolved_seen = set()
        for candidate in reported_files + fallback_files:
            if os.path.exists(candidate):
                paths._add_unique_path(resolved_files, resolved_seen, candidate)

        if not resolved_files and os.path.isdir(output_path):
            items_after = set(os.listdir(output_path))
            new_items = {item for item in (items_after - items_before) if not item.startswith('.yt_')}
            valid_exts = ('.mp3', '.m4a', '.opus', '.ogg', '.wav', '.flac', '.webm') if meta['format_type'] == 'mp3' else ('.mp4', '.mkv', '.webm', '.avi')
            for item in sorted(new_items):
                item_path = os.path.join(output_path, item)
                if os.path.isfile(item_path) and item.lower().endswith(valid_exts):
                    paths._add_unique_path(resolved_files, resolved_seen, item_path)
                elif os.path.isdir(item_path):
                    for root, _, files in os.walk(item_path):
                        for name in sorted(files):
                            if name.lower().endswith(valid_exts):
                                paths._add_unique_path(resolved_files, resolved_seen, os.path.join(root, name))

        if not resolved_files:
            protocol.send_message({'status': 'error', 'message': 'Download failed or file could not be located.'})
            return

        crop_msg = ' (cropped)' if meta['has_crop_range'] else ''
        embedded_subs = (meta['format_type'] == 'mp4' and meta['include_subtitles'] and meta['embed_subtitles'])
        embedded_subs_missing = embedded_subs and no_subtitles_to_embed and not subtitles_embedded_ok
        external_subs = (meta['format_type'] == 'mp4' and meta['include_subtitles'] and not meta['embed_subtitles'])
        subtitle_count = paths._count_subtitles(resolved_files, output_path) if external_subs else 0

        if meta['download_playlist']:
            count = len(resolved_files)
            video_word = 'video' if count == 1 else 'videos'
            if embedded_subs:
                if embedded_subs_missing:
                    status_msg = f'Downloaded playlist{crop_msg}: {count} {video_word} (no matching subtitles found)'
                else:
                    status_msg = f'Downloaded playlist{crop_msg}: {count} {video_word} (subtitles embedded)'
            elif external_subs and subtitle_count > 0:
                sub_word = 'file' if subtitle_count == 1 else 'files'
                status_msg = f'Downloaded playlist{crop_msg}: {count} {video_word} with {subtitle_count} subtitle {sub_word}'
            else:
                status_msg = f'Downloaded playlist{crop_msg}: {count} {video_word}'
        elif embedded_subs:
            if embedded_subs_missing:
                status_msg = f'Download complete{crop_msg} (no matching subtitles found)'
            else:
                status_msg = f'Download complete{crop_msg} (subtitles embedded)!'
        elif external_subs:
            sub_word = 'file' if subtitle_count == 1 else 'files'
            status_msg = f'Downloaded to folder{crop_msg} with {subtitle_count} subtitle {sub_word}'
        else:
            status_msg = f'Download complete{crop_msg}!'

        if total_skipped_fragments > 0:
            frag_word = 'fragment' if total_skipped_fragments == 1 else 'fragments'
            status_msg = f'{status_msg} ({total_skipped_fragments} {frag_word} skipped by server)'
            protocol.send_message({
                'status': 'progress',
                'rawLine': f'WARNING: {total_skipped_fragments} {frag_word} could not be fetched from the server and were skipped.',
                'logOnly': True
            })

        paths._record_downloaded_paths(resolved_files)
        success_payload = {
            'status': 'success',
            'filepath': resolved_files[0],
            'filesize': _safe_filesize(resolved_files[0]),
            'message': status_msg
        }
        if learned_hints and meta.get('url_host'):
            success_payload['domainHint'] = {'host': meta['url_host'], **learned_hints}
        protocol.send_message(success_payload)

    except Exception as e:
        if not protocol.stop_event.is_set() and not protocol.pause_event.is_set():
            protocol.send_message({'status': 'error', 'message': str(e)})
    finally:
        protocol.allow_system_sleep()
        with protocol.process_lock:
            protocol.download_process = None
        for tmp_path in (cookie_file_path, header_config_path, meta.get('info_json_path')):
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        if not preserve_temp_dir and not meta.get('preserve_temp_dir') and job_temp_dir and os.path.isdir(job_temp_dir):
            for _ in range(3):
                shutil.rmtree(job_temp_dir, ignore_errors=True)
                if not os.path.isdir(job_temp_dir):
                    break
                time.sleep(0.15)
