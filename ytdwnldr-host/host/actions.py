"""Self-update, screenshot saving, diagnostics, folder picker, format inspector, and playback actions."""

import base64
import concurrent.futures
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile

from host import media, paths, protocol


def _parse_ffmpeg_version(output_text):
    """Extract a clean version string from `ffmpeg -version` output."""
    if not output_text:
        return ''
    first_line = str(output_text).strip().splitlines()[0]
    m = re.search(r'ffmpeg\s+version\s+([^\s]+)', first_line, re.IGNORECASE)
    if not m:
        return ''
    token = m.group(1).strip()
    num_match = re.match(r'^(\d+(?:\.\d+)+)', token)
    if num_match:
        return num_match.group(1)
    return token[:24]


def _parse_aria2_version(output_text):
    """Extract a clean version string from `aria2c --version` output."""
    if not output_text:
        return ''
    first_line = str(output_text).strip().splitlines()[0]
    m = re.search(r'aria2\s+version\s+([^\s]+)', first_line, re.IGNORECASE)
    return m.group(1).strip() if m else ''


def _probe_tool_version(exe_path, flag, parser_fn):
    """Run an executable with a version flag and parse its version string safely."""
    if not exe_path or not os.path.isfile(exe_path):
        return ''
    try:
        res = subprocess.run(
            [exe_path, flag],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW
        )
        if res.returncode == 0 and res.stdout:
            return parser_fn(res.stdout)
    except Exception:
        pass
    return ''


def update_ytdlp():
    """Update yt-dlp to the latest version with a 120-second watchdog timeout."""
    try:
        base_path = paths.get_base_path()
        yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')

        if not os.path.exists(yt_dlp_path):
            protocol.send_message({'status': 'error', 'message': 'yt-dlp.exe not found'})
            return

        protocol.send_message({'status': 'progress', 'message': 'Checking for updates...'})

        cmd = [yt_dlp_path, '-U']
        process = None
        watchdog = None
        timed_out = False

        try:
            process = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding='utf-8',
                errors='replace',
                universal_newlines=True,
                creationflags=subprocess.CREATE_NO_WINDOW
            )

            def on_timeout():
                nonlocal timed_out
                timed_out = True
                protocol.terminate_process_tree(process)

            watchdog = threading.Timer(120.0, on_timeout)
            watchdog.daemon = True
            watchdog.start()

            output_lines = []
            for line in process.stdout:
                line = line.strip()
                if line:
                    output_lines.append(line)
                    protocol.send_message({'status': 'progress', 'message': line})

            return_code = process.wait()
            if timed_out:
                protocol.send_message({'status': 'error', 'message': 'Update timed out after 120 seconds'})
                return

            output_text = ' '.join(output_lines).lower()

            if return_code == 0:
                if 'it looks like you installed yt-dlp with a package manager' in output_text or 'use that to update' in output_text:
                    protocol.send_message({
                        'status': 'error',
                        'message': 'Please download latest yt-dlp.exe manually'
                    })
                elif 'is up to date' in output_text or 'already up to date' in output_text or 'up-to-date' in output_text:
                    protocol.send_message({
                        'status': 'success',
                        'message': 'yt-dlp is already up to date ✓'
                    })
                elif 'updated' in output_text or 'successfully' in output_text:
                    protocol.send_message({
                        'status': 'success',
                        'message': 'yt-dlp updated successfully! ✓'
                    })
                else:
                    protocol.send_message({
                        'status': 'success',
                        'message': 'Update check completed ✓'
                    })
            else:
                last_line = output_lines[-1] if output_lines else 'Update failed.'
                if len(last_line) > 160:
                    last_line = last_line[:157] + '...'
                protocol.send_message({
                    'status': 'error',
                    'message': f'Update failed: {last_line}'
                })
        except subprocess.TimeoutExpired:
            if process is not None:
                protocol.terminate_process_tree(process)
            protocol.send_message({'status': 'error', 'message': 'Update timed out'})
        except Exception as e:
            protocol.send_message({'status': 'error', 'message': f'Update error: {str(e)}'})
        finally:
            if watchdog is not None:
                watchdog.cancel()

    except Exception as e:
        protocol.send_message({'status': 'error', 'message': f'Update failed: {str(e)}'})


def save_screenshot(message):
    """Save a screenshot image from base64 data without overwriting same-second captures."""
    try:
        raw_image_data = str(message.get('imageData') or '').strip()
        if not raw_image_data:
            protocol.send_message({'status': 'error', 'message': 'Failed to save screenshot: Missing image data'})
            return

        ext = '.jpg'
        image_data = raw_image_data
        if ',' in raw_image_data:
            header, image_data = raw_image_data.split(',', 1)
            header_lower = header.lower()
            if 'image/png' in header_lower:
                ext = '.png'
            elif 'image/webp' in header_lower:
                ext = '.webp'

        image_data = re.sub(r'\s+', '', image_data)
        if not image_data:
            protocol.send_message({'status': 'error', 'message': 'Failed to save screenshot: Empty image payload'})
            return

        image_bytes = base64.b64decode(image_data, validate=True)
        if not image_bytes:
            protocol.send_message({'status': 'error', 'message': 'Failed to save screenshot: Decoded image was empty'})
            return

        timestamp = str(message.get('timestamp', '')).strip() or '0-00'
        timestamp = re.sub(r'[\r\n\t\x00-\x1f<>:"/\\|?*]+', '-', timestamp).strip('-') or '0-00'

        output_path = paths.resolve_output_path(message.get('downloadDir'))
        reserved_suffix = f'_at_{timestamp}_screenshot_99{ext}'
        base_len = len(os.path.abspath(output_path)) + 1
        avail_title = max(16, min(100, 236 - base_len - len(reserved_suffix)))
        title = paths.sanitize_filename_stem(message.get('title', 'YouTube Video'), default='YouTube Video', max_len=avail_title)

        base_stem = f"{title}_at_{timestamp}_screenshot"
        screenshot_filename = f"{base_stem}{ext}"
        screenshot_path = os.path.join(output_path, screenshot_filename)

        # Atomically claim a unique filename so rapid concurrent captures never overwrite each other
        counter = 1
        fd = None
        while True:
            if counter == 1:
                screenshot_filename = f"{base_stem}{ext}"
            else:
                screenshot_filename = f"{base_stem}_{counter}{ext}"
            screenshot_path = os.path.join(output_path, screenshot_filename)
            try:
                fd = os.open(screenshot_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o666)
                break
            except FileExistsError:
                counter += 1

        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(image_bytes)
        except Exception:
            try:
                if os.path.exists(screenshot_path):
                    os.remove(screenshot_path)
            except OSError:
                pass
            raise

        paths._record_downloaded_paths([screenshot_path])
        protocol.send_message({
            'status': 'success',
            'filename': screenshot_filename,
            'filepath': screenshot_path,
            'message': f'Screenshot saved: {screenshot_filename}'
        })

    except Exception as e:
        protocol.send_message({'status': 'error', 'message': f'Failed to save screenshot: {str(e)}'})


def handle_play_file(message):
    """Validate and open a downloaded media file with the OS default player."""
    valid_path, err = paths._validate_action_filepath(
        message.get('filepath'),
        raw_download_dir=message.get('downloadDir'),
        require_safe_play_ext=True,
    )
    if valid_path:
        os.startfile(valid_path)
        protocol.send_message({'status': 'success'})
    else:
        protocol.send_message({'status': 'error', 'message': err or 'Downloaded file could not be found.'})


def handle_open_folder(message):
    """Validate and reveal a downloaded file or folder in Windows Explorer."""
    valid_path, err = paths._validate_action_filepath(
        message.get('filepath'),
        raw_download_dir=message.get('downloadDir'),
        require_safe_play_ext=False,
    )
    if valid_path:
        try:
            if os.path.isdir(valid_path):
                subprocess.Popen(
                    ['explorer', os.path.normpath(valid_path)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL
                )
            else:
                subprocess.Popen(
                    ['explorer', '/select,', os.path.normpath(valid_path)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL
                )
        except Exception:
            parent = valid_path if os.path.isdir(valid_path) else os.path.dirname(valid_path)
            if parent and os.path.isdir(parent):
                os.startfile(parent)
        protocol.send_message({'status': 'success'})
    else:
        protocol.send_message({'status': 'error', 'message': err or 'Downloaded folder could not be found.'})


def handle_health_check():
    """Inspect host runtime environment, binary availability, GPU encoder, and JS runtime."""
    try:
        base_path = paths.get_base_path()
        yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
        ffmpeg_path = os.path.join(base_path, 'ffmpeg.exe')

        yt_dlp_found = os.path.isfile(yt_dlp_path)
        ffmpeg_found = os.path.isfile(ffmpeg_path)
        aria2c_path = media.detect_aria2c(base_path)
        aria2c_found = bool(aria2c_path)
        aria2c_local = os.path.isfile(os.path.join(base_path, 'aria2c.exe'))

        def _probe_ytdlp():
            if not yt_dlp_found:
                return ''
            return _probe_tool_version(
                yt_dlp_path,
                '--version',
                lambda s: s.strip().splitlines()[0].strip() if s and s.strip() else '',
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            f_yt = pool.submit(_probe_ytdlp)
            f_ff = pool.submit(_probe_tool_version, ffmpeg_path, '-version', _parse_ffmpeg_version) if ffmpeg_found else None
            f_ar = pool.submit(_probe_tool_version, aria2c_path, '--version', _parse_aria2_version) if aria2c_found else None
            f_gpu = pool.submit(media.detect_gpu_encoder, base_path)
            yt_dlp_version = f_yt.result()
            ffmpeg_version = f_ff.result() if f_ff else ''
            aria2c_version = f_ar.result() if f_ar else ''
            gpu_info = f_gpu.result()

        gpu_encoder = gpu_info[0] if gpu_info else None
        js_raw = media.detect_js_runtime(base_path)
        js_runtime = js_raw.split(':', 1)[0] if js_raw else None
        default_dir = os.path.join(os.path.expanduser('~'), 'Downloads')

        protocol.send_message({
            'status': 'success',
            'ok': True,
            'pythonVersion': platform.python_version(),
            'ytDlpFound': yt_dlp_found,
            'ytDlpVersion': yt_dlp_version,
            'ffmpegFound': ffmpeg_found,
            'ffmpegVersion': ffmpeg_version,
            'aria2cFound': aria2c_found,
            'aria2cLocal': aria2c_local,
            'aria2cVersion': aria2c_version,
            'gpuEncoder': gpu_encoder,
            'jsRuntime': js_runtime,
            'defaultDownloadDir': default_dir,
        })
    except Exception as err:
        protocol.send_message({'status': 'error', 'message': f'Health check failed: {err}'})


def handle_pick_folder(message):
    """Open a native folder selection dialog and return the chosen path."""
    raw_init = str(message.get('initialDir') or '').strip()
    initial_dir = os.path.join(os.path.expanduser('~'), 'Downloads')
    if raw_init:
        expanded = os.path.abspath(os.path.expandvars(os.path.expanduser(raw_init)))
        if os.path.isdir(expanded):
            initial_dir = expanded
    if not os.path.isdir(initial_dir):
        initial_dir = os.path.expanduser('~')

    chosen = ''
    tk_worked = False
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        try:
            root.withdraw()
            root.attributes('-topmost', True)
            root.update()
            chosen = filedialog.askdirectory(
                initialdir=initial_dir,
                title='Select WEBDWNLDR Download Folder',
                mustexist=True,
            ) or ''
            tk_worked = True
        finally:
            try:
                root.destroy()
            except Exception:
                pass
    except Exception:
        tk_worked = False

    if not tk_worked and os.name == 'nt':
        try:
            ps_script = (
                "Add-Type -AssemblyName System.Windows.Forms; "
                "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; "
                "$dlg.Description = 'Select WEBDWNLDR Download Folder'; "
                "$dlg.ShowNewFolderButton = $true; "
                "if ($env:YTDWNLDR_INITIAL_DIR -and (Test-Path $env:YTDWNLDR_INITIAL_DIR)) { "
                "$dlg.SelectedPath = $env:YTDWNLDR_INITIAL_DIR }; "
                "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { "
                "Write-Output $dlg.SelectedPath }"
            )
            env = os.environ.copy()
            env['YTDWNLDR_INITIAL_DIR'] = initial_dir
            res = subprocess.run(
                ['powershell.exe', '-NoProfile', '-STA', '-Command', ps_script],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding='utf-8',
                errors='replace',
                env=env,
                timeout=120,
                creationflags=subprocess.CREATE_NO_WINDOW
            )
            if res.returncode == 0:
                chosen = (res.stdout or '').strip()
        except Exception as err:
            protocol.send_message({'status': 'error', 'message': f'Could not open folder dialog: {err}'})
            return

    if chosen and os.path.isdir(chosen):
        protocol.send_message({'status': 'success', 'path': os.path.normpath(chosen)})
    else:
        protocol.send_message({'status': 'cancelled'})


def _classify_codec_family(vcodec):
    """Map raw yt-dlp vcodec string to a readable codec family label."""
    vc = str(vcodec or '').lower()
    if vc.startswith(('avc', 'h264')):
        return 'H.264'
    if vc.startswith('av01'):
        return 'AV1'
    if vc.startswith(('vp9', 'vp09')):
        return 'VP9'
    if vc.startswith(('hev', 'hvc', 'h265')):
        return 'HEVC'
    return vc.split('.')[0].upper() if vc and vc != 'none' else 'VIDEO'


def _clean_subtitle_display_name(raw_name):
    """Clean duplicated YouTube subtitle track names such as 'Turkish - Turkish' or 'English - en'."""
    name = str(raw_name or '').strip()
    if not name:
        return ''
    if ' - ' in name:
        left, right = name.rsplit(' - ', 1)
        left_s = left.strip()
        right_s = right.strip()
        right_plain = re.sub(r'\s*\[[^\]]+\]\s*$', '', right_s).strip()
        if left_s and right_s:
            if (
                left_s.lower() == right_s.lower()
                or left_s.lower() == right_plain.lower()
                or re.fullmatch(r'[a-zA-Z]{2,3}(?:-[A-Za-z0-9]{2,8})?', right_s)
            ):
                return left_s
    return name


def handle_inspect_formats(message):
    """Fetch available video formats and subtitle languages for a URL without downloading."""
    url = str(message.get('url') or '').strip()
    if not (url.startswith('http://') or url.startswith('https://')):
        protocol.send_message({'status': 'error', 'message': 'Invalid URL: must start with http:// or https://'})
        return

    base_path = paths.get_base_path()
    yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
    if not os.path.isfile(yt_dlp_path):
        protocol.send_message({'status': 'error', 'message': 'yt-dlp.exe not found'})
        return

    cookie_file_path = None
    header_config_path = None
    try:
        cookie_file_path = paths.create_temp_cookie_file(message.get('cookiesTxt'))
        custom_headers = paths.sanitize_custom_headers(message.get('customHeaders'))
        header_config_path = paths.create_temp_header_config(custom_headers)

        cmd = [yt_dlp_path, '--socket-timeout', '15']
        js_runtime = media.detect_js_runtime(base_path)
        if js_runtime:
            cmd.extend(['--js-runtimes', js_runtime])
        domain_profile = message.get('domainProfile') if isinstance(message.get('domainProfile'), dict) else {}
        if bool(message.get('forceIpv4', False)) or bool(domain_profile.get('forceIpv4', False)):
            cmd.append('--force-ipv4')
        if (
            not media.is_youtube_url(url)
            and (bool(message.get('impersonateBrowser', False)) or bool(domain_profile.get('impersonate', False)))
            and media.detect_impersonate_support(base_path)
        ):
            cmd.extend(['--impersonate', 'chrome'])
        for hdr_key, hdr_val in custom_headers.items():
            if header_config_path and hdr_key.lower() == 'cookie':
                continue
            cmd.extend(['--add-headers', f'{hdr_key}:{hdr_val}'])
        if header_config_path:
            cmd.extend(['--config-locations', header_config_path])
        if cookie_file_path:
            cmd.extend(['--cookies', cookie_file_path])

        cmd.extend(['--no-playlist', '--no-warnings', '-J', '--', url])

        env = os.environ.copy()
        env['PYTHONIOENCODING'] = 'utf-8'
        env['PYTHONUTF8'] = '1'

        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding='utf-8',
            errors='replace',
            env=env,
            creationflags=subprocess.CREATE_NO_WINDOW
        )
        try:
            stdout_data, stderr_data = proc.communicate(timeout=25)
        except subprocess.TimeoutExpired:
            protocol.terminate_process_tree(proc)
            protocol.send_message({'status': 'error', 'message': 'Format inspection timed out (25s).'})
            return

        if proc.returncode != 0 or not stdout_data.strip():
            err_lines = [ln.strip() for ln in (stderr_data or '').splitlines() if ln.strip()]
            err_msg = err_lines[-1] if err_lines else f'Inspection failed (exit code {proc.returncode})'
            if len(err_msg) > 200:
                err_msg = err_msg[:197] + '...'
            protocol.send_message({'status': 'error', 'message': err_msg})
            return

        info = json.loads(stdout_data)
        if isinstance(info, dict) and 'entries' in info and isinstance(info['entries'], list) and info['entries']:
            info = info['entries'][0] or info

        buckets = {}
        for fmt in (info.get('formats') or []):
            if not isinstance(fmt, dict):
                continue
            vcodec = fmt.get('vcodec')
            height = fmt.get('height')
            if not vcodec or str(vcodec).lower() == 'none':
                continue
            if not isinstance(height, int) or height <= 0:
                continue

            codec_family = _classify_codec_family(vcodec)
            tbr = float(fmt.get('tbr') or fmt.get('vbr') or 0)
            fps = fmt.get('fps')
            fps_num = float(fps) if isinstance(fps, (int, float)) else 0.0
            has_audio = bool(fmt.get('acodec') and str(fmt.get('acodec')).lower() != 'none')
            fsize = fmt.get('filesize') or fmt.get('filesize_approx')
            fsize_int = int(fsize) if isinstance(fsize, (int, float)) and fsize > 0 else None
            ext = str(fmt.get('ext') or 'mp4').lower()

            bucket_key = (height, codec_family)
            rank_score = (1 if ext == 'mp4' else 0, fps_num, tbr, fsize_int or 0)
            existing = buckets.get(bucket_key)
            if existing is None or rank_score > existing['score']:
                res_label = '4K' if height >= 2160 else f'{height}p'
                fps_label = f'{int(round(fps_num))}fps' if fps_num > 30 else ''
                label_parts = [res_label, codec_family]
                if fps_label:
                    label_parts.append(fps_label)
                buckets[bucket_key] = {
                    'score': rank_score,
                    'tbr': tbr,
                    'data': {
                        'formatId': str(fmt.get('format_id') or ''),
                        'height': height,
                        'fps': int(round(fps_num)) if fps_num > 0 else None,
                        'codec': codec_family,
                        'ext': ext,
                        'filesize': fsize_int,
                        'hasAudio': has_audio,
                        'label': ' '.join(label_parts),
                    },
                }

        sorted_formats = sorted(
            buckets.values(),
            key=lambda item: (
                item['data']['height'],
                1 if item['data']['codec'] == 'H.264' else 0,
                item['tbr'],
            ),
            reverse=True,
        )
        video_formats = [entry['data'] for entry in sorted_formats[:10] if entry['data']['formatId']]

        subtitles = info.get('subtitles') or {}
        subtitle_langs = [lang for lang in sorted(subtitles.keys()) if lang != 'live_chat'][:20]
        subtitle_names = {}
        for lang in subtitle_langs:
            entries = subtitles.get(lang) or []
            raw_sub_name = ''
            if isinstance(entries, list):
                for entry in entries:
                    if isinstance(entry, dict) and entry.get('name'):
                        raw_sub_name = entry.get('name')
                        break
            cleaned_sub_name = _clean_subtitle_display_name(raw_sub_name)
            if cleaned_sub_name:
                subtitle_names[lang] = cleaned_sub_name
        auto_caps = info.get('automatic_captions') or {}
        auto_caption_count = len([lang for lang in auto_caps.keys() if lang != 'live_chat'])

        protocol.send_message({
            'status': 'success',
            'info': {
                'title': str(info.get('title') or ''),
                'duration': info.get('duration'),
                'isLive': bool(info.get('is_live')),
                'uploader': str(info.get('uploader') or info.get('channel') or ''),
                'thumbnail': str(info.get('thumbnail') or ''),
                'videoFormats': video_formats,
                'subtitleLangs': subtitle_langs,
                'subtitleNames': subtitle_names,
                'autoCaptionCount': auto_caption_count,
            }
        })
    except Exception as err:
        protocol.send_message({'status': 'error', 'message': f'Format inspection failed: {err}'})
    finally:
        for tmp_path in (cookie_file_path, header_config_path):
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass


def _find_curl_exe():
    """Return path to curl.exe if available on this system."""
    if os.name == 'nt':
        sys32_curl = os.path.join(os.environ.get('SystemRoot', r'C:\Windows'), 'System32', 'curl.exe')
        if os.path.isfile(sys32_curl):
            return sys32_curl
    return shutil.which('curl')


def _parse_version_tuple(ver_str):
    """Parse dotted numeric version segments (e.g. '9.1' or '1.37.0') into an int tuple."""
    if not ver_str:
        return None
    m = re.search(r'(\d+(?:\.\d+)+)', str(ver_str).strip())
    if not m:
        return None
    try:
        return tuple(int(part) for part in m.group(1).split('.'))
    except ValueError:
        return None


def _is_version_up_to_date(installed_ver, latest_ver):
    """Return True if installed_ver is equal to or newer than latest_ver."""
    if not installed_ver or not latest_ver:
        return False
    inst_tuple = _parse_version_tuple(installed_ver)
    lat_tuple = _parse_version_tuple(latest_ver)
    if inst_tuple is not None and lat_tuple is not None:
        max_len = max(len(inst_tuple), len(lat_tuple))
        inst_padded = inst_tuple + (0,) * (max_len - len(inst_tuple))
        lat_padded = lat_tuple + (0,) * (max_len - len(lat_tuple))
        return inst_padded >= lat_padded
    return str(installed_ver).strip().lower() == str(latest_ver).strip().lower()


def _fetch_text_url(url, timeout=15):
    """Fetch remote text via Windows curl.exe (OS cert store), falling back to urllib."""
    curl_exe = _find_curl_exe()
    if curl_exe:
        res = subprocess.run(
            [
                curl_exe, '-fsSL',
                '--connect-timeout', '10',
                '--max-time', str(int(timeout)),
                '-H', 'User-Agent: WEBDWNLDR/1.0',
                url,
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=timeout + 5,
            creationflags=subprocess.CREATE_NO_WINDOW
        )
        if res.returncode != 0:
            err = (res.stderr or '').strip() or f'curl exited with code {res.returncode}'
            raise RuntimeError(err)
        return res.stdout

    req = urllib.request.Request(url, headers={'User-Agent': 'WEBDWNLDR/1.0'})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode('utf-8')


def _fetch_json_url(url, timeout=15):
    """Fetch and parse JSON via Windows curl.exe (OS cert store), falling back to urllib."""
    return json.loads(_fetch_text_url(url, timeout=timeout))


def _get_latest_ffmpeg_version():
    """Query gyan.dev's latest FFmpeg release version string, or '' on failure."""
    try:
        text = _fetch_text_url('https://www.gyan.dev/ffmpeg/builds/release-version', timeout=10)
        m = re.search(r'(\d+(?:\.\d+)+)', text or '')
        if m:
            return m.group(1)
    except Exception:
        pass

    curl_exe = _find_curl_exe()
    if curl_exe:
        try:
            res = subprocess.run(
                [
                    curl_exe, '-sI',
                    '--connect-timeout', '8',
                    '--max-time', '10',
                    '-H', 'User-Agent: WEBDWNLDR/1.0',
                    'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding='utf-8',
                errors='replace',
                timeout=12,
                creationflags=subprocess.CREATE_NO_WINDOW
            )
            loc_match = re.search(r'(?im)^location:\s*.*ffmpeg-(\d+(?:\.\d+)+)', res.stdout or '')
            if loc_match:
                return loc_match.group(1)
        except Exception:
            pass
    return ''


def _get_latest_ytdlp_version():
    """Query yt-dlp's latest release version tag without hitting GitHub API rate limits."""
    curl_exe = _find_curl_exe()
    if curl_exe:
        try:
            res = subprocess.run(
                [
                    curl_exe, '-sI',
                    '--connect-timeout', '8',
                    '--max-time', '10',
                    '-H', 'User-Agent: WEBDWNLDR/1.0',
                    'https://github.com/yt-dlp/yt-dlp/releases/latest',
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding='utf-8',
                errors='replace',
                timeout=12,
                creationflags=subprocess.CREATE_NO_WINDOW
            )
            loc_match = re.search(r'(?im)^location:\s*.*?/releases/tag/([^\s\r\n]+)', res.stdout or '')
            if loc_match:
                return loc_match.group(1).strip().lstrip('vV')
        except Exception:
            pass

    try:
        release_data = _fetch_json_url('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', timeout=10)
        tag = str(release_data.get('tag_name') or '').strip().lstrip('vV')
        if tag:
            return tag
    except Exception:
        pass
    return ''


def handle_check_ytdlp_update():
    """Compare installed yt-dlp.exe version against the latest GitHub release."""
    try:
        base_path = paths.get_base_path()
        yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
        if not os.path.isfile(yt_dlp_path):
            protocol.send_message({
                'status': 'success',
                'missing': True,
                'installedVersion': '',
                'latestVersion': '',
                'updateAvailable': False,
            })
            return

        installed_ver = _probe_tool_version(
            yt_dlp_path,
            '--version',
            lambda s: s.strip().splitlines()[0].strip(),
        )
        latest_ver = _get_latest_ytdlp_version()
        if not latest_ver:
            protocol.send_message({'status': 'error', 'message': 'Could not check latest yt-dlp version.'})
            return

        update_available = bool(installed_ver and not _is_version_up_to_date(installed_ver, latest_ver))
        protocol.send_message({
            'status': 'success',
            'missing': False,
            'installedVersion': installed_ver,
            'latestVersion': latest_ver,
            'updateAvailable': update_available,
        })
    except Exception as err:
        protocol.send_message({'status': 'error', 'message': f'yt-dlp update check failed: {err}'})


def _download_file_with_progress(url, dest_path, label, timeout=300):
    """Download a remote binary/archive to dest_path with throttled progress updates."""
    curl_exe = _find_curl_exe()
    if curl_exe:
        proc = subprocess.Popen(
            [
                curl_exe, '-fSL',
                '--connect-timeout', '15',
                '--max-time', str(int(timeout)),
                '--progress-meter',
                '-A', 'WEBDWNLDR/1.0',
                '-o', dest_path,
                url,
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW
        )
        buf = b''
        last_emit = 0.0
        err_tail = ''
        try:
            fd = proc.stderr.fileno()
            while True:
                chunk = os.read(fd, 512)
                if not chunk:
                    break
                buf += chunk
                parts = re.split(b'[\r\n]+', buf)
                buf = parts[-1]
                for raw_part in parts[:-1]:
                    line = raw_part.decode('utf-8', errors='replace').strip()
                    if not line:
                        continue
                    if 'curl:' in line.lower() or 'error' in line.lower():
                        err_tail = line
                    cols = line.split()
                    if cols and cols[0].isdigit() and len(cols) >= 4:
                        pct = min(100, max(0, int(cols[0])))
                        now = time.monotonic()
                        if (now - last_emit) >= 0.35 or pct == 100:
                            last_emit = now
                            if pct > 0:
                                msg = f'Downloading {label}... {pct}%'
                            elif cols[3] != '0':
                                msg = f'Downloading {label}... {cols[3]}'
                            else:
                                msg = f'Downloading {label}...'
                            protocol.send_message({
                                'status': 'progress',
                                'message': msg,
                                'rawLine': msg,
                                'percentage': pct if pct > 0 else None,
                            })
            rc = proc.wait(timeout=15)
        except Exception:
            protocol.terminate_process_tree(proc)
            raise

        if rc != 0 or not os.path.isfile(dest_path) or os.path.getsize(dest_path) == 0:
            raise RuntimeError(err_tail or f'Failed to download {label} (curl exit {rc})')
        return

    req = urllib.request.Request(url, headers={'User-Agent': 'WEBDWNLDR/1.0'})
    with urllib.request.urlopen(req, timeout=timeout) as resp, open(dest_path, 'wb') as out_f:
        total = int(resp.headers.get('Content-Length') or 0)
        received = 0
        last_emit = 0.0
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            out_f.write(chunk)
            received += len(chunk)
            now = time.monotonic()
            if total > 0 and ((now - last_emit) >= 0.35 or received >= total):
                last_emit = now
                pct = min(100, round((received / total) * 100))
                protocol.send_message({
                    'status': 'progress',
                    'message': f'Downloading {label}... {pct}%',
                    'percentage': pct,
                })
    if not os.path.isfile(dest_path) or os.path.getsize(dest_path) == 0:
        raise RuntimeError(f'Downloaded {label} file was empty.')


# Official SHA-256 fingerprints, published next to each download.
YTDLP_SUMS_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS'
FFMPEG_SUM_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256'
FFMPEG_FALLBACK_SUMS_URL = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256'
# aria2 publishes none for 1.37.0. Newer releases get one from GitHub automatically.
KNOWN_ARIA2_SHA256 = {
    'aria2-1.37.0-win-64bit-build1.zip': '67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288',
}


def _parse_sha256(text, filename):
    """Find filename's SHA-256 in a checksum list, or accept a file holding one bare hash."""
    lines = [line.split() for line in str(text or '').splitlines() if line.strip()]
    for parts in lines:
        if len(parts) == 2 and parts[1].lstrip('*') == filename and re.fullmatch(r'[0-9a-fA-F]{64}', parts[0]):
            return parts[0].lower()
    if len(lines) == 1 and len(lines[0]) == 1 and re.fullmatch(r'[0-9a-fA-F]{64}', lines[0][0]):
        return lines[0][0].lower()
    return None


def _verify_sha256(path, expected, label):
    """Raise unless the file matches its official fingerprint."""
    if not expected:
        raise RuntimeError(f'No official fingerprint found for {label}, so it was not installed.')
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            digest.update(chunk)
    if digest.hexdigest() != expected.lower():
        raise RuntimeError(f'{label} did not match its official fingerprint, so it was not installed.')


def _download_verified(url, dest_path, label, sums_url, timeout=300):
    """Download a file and check it against the publisher's SHA-256 list."""
    _download_file_with_progress(url, dest_path, label, timeout=timeout)
    for attempt in range(3):
        try:
            sums_text = _fetch_text_url(sums_url)
            break
        except Exception:
            if attempt == 2:
                raise
            time.sleep(1)
    _verify_sha256(dest_path, _parse_sha256(sums_text, url.rsplit('/', 1)[-1]), label)


def _replace_binary_safely(temp_exe_path, target_exe_path, retries=8, retry_delay=0.4):
    """Validate Windows PE header and atomically replace target_exe_path with lock retries."""
    if not os.path.isfile(temp_exe_path) or os.path.getsize(temp_exe_path) <= 1024:
        raise RuntimeError('Downloaded binary is missing or too small.')

    with open(temp_exe_path, 'rb') as f:
        magic = f.read(2)
    if magic != b'MZ':
        raise RuntimeError('Downloaded file is not a valid Windows executable.')

    last_err = ''
    for attempt in range(retries):
        try:
            os.replace(temp_exe_path, target_exe_path)
            return
        except OSError as err:
            last_err = str(err)
            is_transient = isinstance(err, PermissionError) or getattr(err, 'winerror', None) in (5, 32, 33)
            if not is_transient or attempt == retries - 1:
                break
            time.sleep(retry_delay)
    raise RuntimeError(f'Could not replace {os.path.basename(target_exe_path)}: {last_err}')


def _extract_exe_from_zip(zip_path, target_exe_name, dest_exe_path):
    """Extract target_exe_name from a release zip archive and install it safely."""
    target_lower = target_exe_name.lower()
    temp_part = f'{dest_exe_path}.{os.getpid()}.part'
    try:
        with zipfile.ZipFile(zip_path, 'r') as zf:
            matches = [
                info for info in zf.infolist()
                if not info.is_dir() and os.path.basename(info.filename).lower() == target_lower
            ]
            if not matches:
                raise RuntimeError(f'{target_exe_name} not found inside downloaded archive.')

            bin_matches = [info for info in matches if '/bin/' in info.filename.replace('\\', '/').lower()]
            chosen = bin_matches[0] if bin_matches else matches[0]
            with zf.open(chosen, 'r') as src, open(temp_part, 'wb') as dst:
                shutil.copyfileobj(src, dst, length=1024 * 256)

        _replace_binary_safely(temp_part, dest_exe_path)
    finally:
        if os.path.exists(temp_part):
            try:
                os.remove(temp_part)
            except OSError:
                pass


def install_or_update_tool(message):
    """Download or update yt-dlp, FFmpeg, or aria2c into the ytdwnldr-host directory."""
    tool = str(message.get('tool') or '').strip().lower()
    if tool not in ('yt-dlp', 'ffmpeg', 'aria2c'):
        protocol.send_message({'status': 'error', 'message': f'Unknown tool: {tool}'})
        return

    base_path = paths.get_base_path()

    if tool == 'yt-dlp':
        yt_dlp_path = os.path.join(base_path, 'yt-dlp.exe')
        if os.path.isfile(yt_dlp_path):
            update_ytdlp()
            return

        temp_part = f'{yt_dlp_path}.{os.getpid()}.part'
        try:
            protocol.send_message({'status': 'progress', 'message': 'Downloading yt-dlp.exe...'})
            _download_verified(
                'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
                temp_part,
                'yt-dlp',
                YTDLP_SUMS_URL,
                timeout=180,
            )
            _replace_binary_safely(temp_part, yt_dlp_path)
            ver = _probe_tool_version(yt_dlp_path, '--version', lambda s: s.strip().splitlines()[0].strip())
            ver_suffix = f' (v{ver})' if ver else ''
            protocol.send_message({
                'status': 'success',
                'tool': 'yt-dlp',
                'message': f'yt-dlp downloaded{ver_suffix} ✓',
            })
        except Exception as err:
            protocol.send_message({'status': 'error', 'message': f'yt-dlp download failed: {err}'})
        finally:
            if os.path.exists(temp_part):
                try:
                    os.remove(temp_part)
                except OSError:
                    pass
        return

    if tool == 'ffmpeg':
        ffmpeg_path = os.path.join(base_path, 'ffmpeg.exe')
        ffprobe_path = os.path.join(base_path, 'ffprobe.exe')
        existed = os.path.isfile(ffmpeg_path)
        action_word = 'updated' if existed else 'downloaded'
        if existed and os.path.isfile(ffprobe_path):
            protocol.send_message({'status': 'progress', 'message': 'Checking for FFmpeg updates...'})
            installed_ver = _probe_tool_version(ffmpeg_path, '-version', _parse_ffmpeg_version)
            latest_ver = _get_latest_ffmpeg_version()
            if _is_version_up_to_date(installed_ver, latest_ver):
                protocol.send_message({
                    'status': 'success',
                    'tool': 'ffmpeg',
                    'message': f'FFmpeg is already up to date (v{installed_ver}) ✓',
                })
                return

        zip_tmp = None
        try:
            fd, zip_tmp = tempfile.mkstemp(prefix='ytdwnldr_ffmpeg_', suffix='.zip')
            os.close(fd)
            protocol.send_message({'status': 'progress', 'message': 'Downloading FFmpeg release archive...'})
            try:
                _download_verified(
                    'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
                    zip_tmp,
                    'FFmpeg',
                    FFMPEG_SUM_URL,
                    timeout=360,
                )
            except Exception as primary_err:
                protocol.send_message({
                    'status': 'progress',
                    'message': 'Primary mirror unavailable — trying GitHub FFmpeg build...',
                    'rawLine': f'gyan.dev download failed ({primary_err}), falling back to BtbN GitHub build...',
                })
                _download_verified(
                    'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
                    zip_tmp,
                    'FFmpeg',
                    FFMPEG_FALLBACK_SUMS_URL,
                    timeout=360,
                )

            protocol.send_message({'status': 'progress', 'message': 'Extracting ffmpeg.exe & ffprobe.exe...'})
            _extract_exe_from_zip(zip_tmp, 'ffmpeg.exe', ffmpeg_path)
            try:
                _extract_exe_from_zip(zip_tmp, 'ffprobe.exe', ffprobe_path)
            except Exception:
                pass
            media.invalidate_gpu_encoder_cache()
            ver = _probe_tool_version(ffmpeg_path, '-version', _parse_ffmpeg_version)
            ver_suffix = f' (v{ver})' if ver else ''
            protocol.send_message({
                'status': 'success',
                'tool': 'ffmpeg',
                'message': f'FFmpeg {action_word}{ver_suffix} ✓',
            })
        except Exception as err:
            protocol.send_message({'status': 'error', 'message': f'FFmpeg install failed: {err}'})
        finally:
            if zip_tmp and os.path.exists(zip_tmp):
                try:
                    os.remove(zip_tmp)
                except OSError:
                    pass
        return

    if tool == 'aria2c':
        aria2c_path = os.path.join(base_path, 'aria2c.exe')
        existed = os.path.isfile(aria2c_path)
        action_word = 'updated' if existed else 'downloaded'
        zip_tmp = None
        try:
            protocol.send_message({'status': 'progress', 'message': 'Checking latest aria2 release...'})
            release_data = _fetch_json_url('https://api.github.com/repos/aria2/aria2/releases/latest', timeout=15)
            assets = release_data.get('assets') or []
            win_asset = next(
                (a for a in assets if 'win-64bit' in str(a.get('name') or '').lower() and str(a.get('name') or '').lower().endswith('.zip')),
                None,
            )
            if not win_asset or not win_asset.get('browser_download_url'):
                raise RuntimeError('No Windows 64-bit zip asset found in latest aria2 release.')

            if existed:
                installed_ver = _probe_tool_version(aria2c_path, '--version', _parse_aria2_version)
                latest_match = re.search(r'(\d+(?:\.\d+)+)', str(release_data.get('tag_name') or win_asset.get('name') or ''))
                latest_ver = latest_match.group(1) if latest_match else ''
                if _is_version_up_to_date(installed_ver, latest_ver):
                    protocol.send_message({
                        'status': 'success',
                        'tool': 'aria2c',
                        'message': f'aria2c is already up to date (v{installed_ver}) ✓',
                    })
                    return

            fd, zip_tmp = tempfile.mkstemp(prefix='ytdwnldr_aria2_', suffix='.zip')
            os.close(fd)
            _download_file_with_progress(
                win_asset['browser_download_url'],
                zip_tmp,
                'aria2c',
                timeout=180,
            )
            digest = str(win_asset.get('digest') or '')
            expected = digest[7:] if digest.startswith('sha256:') else KNOWN_ARIA2_SHA256.get(win_asset.get('name'))
            _verify_sha256(zip_tmp, expected, 'aria2c')
            protocol.send_message({'status': 'progress', 'message': 'Extracting aria2c.exe...'})
            _extract_exe_from_zip(zip_tmp, 'aria2c.exe', aria2c_path)
            ver = _probe_tool_version(aria2c_path, '--version', _parse_aria2_version)
            ver_suffix = f' (v{ver})' if ver else ''
            protocol.send_message({
                'status': 'success',
                'tool': 'aria2c',
                'message': f'aria2c {action_word}{ver_suffix} ✓',
            })
        except Exception as err:
            protocol.send_message({'status': 'error', 'message': f'aria2c install failed: {err}'})
        finally:
            if zip_tmp and os.path.exists(zip_tmp):
                try:
                    os.remove(zip_tmp)
                except OSError:
                    pass


def handle_cleanup_partial(message):
    """Delete a preserved .yt_* partial download folder after verifying path safety."""
    ok, err = paths.cleanup_preserved_temp_dir(
        message.get('tempDir'),
        raw_download_dir=message.get('downloadDir'),
    )
    if ok:
        protocol.send_message({'status': 'success'})
    else:
        protocol.send_message({'status': 'error', 'message': err or 'Failed to clean partial folder.'})


_DIRECT_MEDIA_CONTENT_TYPE_EXT = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
}
_SAFE_DIRECT_MEDIA_EXTS = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.webm', '.mov', '.m4v'}


def _parse_last_content_type(raw_headers_text):
    """Extract the final Content-Type value from curl -D header output (handling redirects)."""
    if not raw_headers_text:
        return ''
    last_ct = ''
    for line in str(raw_headers_text).splitlines():
        if line.lower().startswith('http/'):
            last_ct = ''
        elif line.lower().startswith('content-type:'):
            last_ct = line.split(':', 1)[1].split(';', 1)[0].strip().lower()
    return last_ct


def _resolve_direct_media_ext(content_type, url, kind):
    """Determine a safe file extension from HTTP Content-Type, URL path, or media kind."""
    ct = str(content_type or '').split(';', 1)[0].strip().lower()
    if ct in _DIRECT_MEDIA_CONTENT_TYPE_EXT:
        return _DIRECT_MEDIA_CONTENT_TYPE_EXT[ct]
    try:
        url_ext = os.path.splitext(urllib.parse.urlsplit(url).path or '')[1].lower()
        if url_ext in _SAFE_DIRECT_MEDIA_EXTS:
            return '.jpg' if url_ext == '.jpeg' else url_ext
    except Exception:
        pass
    return '.mp4' if str(kind or '').lower() == 'video' else '.jpg'


def _download_single_direct_item(item, output_path, referer='', user_agent=''):
    """Download one HTTP(S) image/video item into output_path using curl.exe or urllib."""
    if not isinstance(item, dict):
        raise ValueError('Invalid media item.')
    url = str(item.get('url') or '').strip()
    if not (url.startswith('http://') or url.startswith('https://')):
        raise ValueError('Invalid URL: must start with http:// or https://')

    kind = str(item.get('kind') or 'image').strip().lower()
    base_len = len(os.path.abspath(output_path)) + 1
    avail_stem = max(16, min(120, 236 - base_len - 12))
    stem = paths.sanitize_filename_stem(item.get('filename'), default='instagram_media', max_len=avail_stem)

    part_fd, part_path = tempfile.mkstemp(prefix='.ig_', suffix='.ytpart', dir=output_path)
    os.close(part_fd)
    hdr_fd, hdr_path = tempfile.mkstemp(prefix='ytdwnldr_dighdr_', suffix='.txt')
    os.close(hdr_fd)

    try:
        content_type = ''
        curl_exe = _find_curl_exe()
        if curl_exe:
            cmd = [
                curl_exe, '-fsSL',
                '--retry', '2',
                '--connect-timeout', '15',
                '--max-time', '90',
                '-D', hdr_path,
                '-o', part_path,
            ]
            if referer:
                cmd.extend(['-e', referer])
            if user_agent:
                cmd.extend(['-A', user_agent])
            cmd.append(url)
            res = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                encoding='utf-8',
                errors='replace',
                timeout=100,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            if res.returncode != 0:
                err_txt = (res.stderr or '').strip() or f'curl exited with code {res.returncode}'
                raise RuntimeError(err_txt)
            if os.path.isfile(hdr_path):
                with open(hdr_path, 'r', encoding='utf-8', errors='replace') as hf:
                    content_type = _parse_last_content_type(hf.read())
        else:
            req_headers = {}
            if referer:
                req_headers['Referer'] = referer
            if user_agent:
                req_headers['User-Agent'] = user_agent
            req = urllib.request.Request(url, headers=req_headers)
            with urllib.request.urlopen(req, timeout=90) as resp:
                content_type = resp.headers.get('Content-Type', '') or ''
                with open(part_path, 'wb') as out_f:
                    shutil.copyfileobj(resp, out_f, length=65536)

        if not os.path.isfile(part_path) or os.path.getsize(part_path) <= 0:
            raise RuntimeError('Downloaded file was empty.')

        ext = _resolve_direct_media_ext(content_type, url, kind)
        desired_path = os.path.join(output_path, f'{stem}{ext}')
        final_path, move_err = paths.finalize_part_file(part_path, desired_path)
        if not final_path:
            raise RuntimeError(move_err or 'Could not finalize downloaded file.')
        return final_path
    finally:
        for tmp_p in (hdr_path, part_path):
            if tmp_p and os.path.exists(tmp_p):
                try:
                    os.remove(tmp_p)
                except OSError:
                    pass


def handle_download_direct_media(message):
    """Download one or more direct HTTP(S) image/video URLs into the configured download folder."""
    items = message.get('items')
    if not isinstance(items, list) or len(items) == 0:
        protocol.send_message({'status': 'error', 'message': 'No media items provided.'})
        return
    if len(items) > 50:
        protocol.send_message({'status': 'error', 'message': 'Too many items in a single request (max 50).'})
        return

    try:
        output_path = paths.resolve_output_path(message.get('downloadDir'))
    except ValueError as err:
        protocol.send_message({'status': 'error', 'message': str(err)})
        return

    referer = str(message.get('referer') or '').replace('\r', '').replace('\n', '').strip()
    user_agent = str(message.get('userAgent') or '').replace('\r', '').replace('\n', '').strip()

    results = [None] * len(items)
    errors = []
    max_workers = min(3, len(items))
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        future_map = {
            pool.submit(_download_single_direct_item, item, output_path, referer, user_agent): idx
            for idx, item in enumerate(items)
        }
        for fut in concurrent.futures.as_completed(future_map):
            idx = future_map[fut]
            try:
                results[idx] = fut.result()
            except Exception as exc:
                errors.append(str(exc))

    saved_paths = [p for p in results if p]
    if saved_paths:
        paths._record_downloaded_paths(saved_paths)
        protocol.send_message({
            'status': 'success',
            'filepaths': saved_paths,
            'count': len(saved_paths),
            'failed': len(errors),
            'lastError': errors[0] if errors else '',
        })
    else:
        protocol.send_message({
            'status': 'error',
            'message': errors[0] if errors else 'Failed to download media.',
        })
