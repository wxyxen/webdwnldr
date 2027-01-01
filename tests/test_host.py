import http.server
import io
import json
import os
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile

HOST_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'ytdwnldr-host'))
if HOST_DIR not in sys.path:
    sys.path.insert(0, HOST_DIR)

from host import actions, downloader, media, paths, proxy


class _RangeMockHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    payload = b'0123456789ABCDEF' * 4096  # 64 KiB deterministic payload
    ignore_range = False
    content_type = 'video/mp4'
    fail_429_count = 0
    retry_after_header = None
    stall_first_offset = None
    stall_done = False
    recorded_ranges = []
    _state_lock = threading.Lock()

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        data = self.payload
        rng = self.headers.get('Range')
        if self.ignore_range or not rng:
            self.send_response(200)
            self.send_header('Content-Type', self.content_type)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Connection', 'keep-alive')
            self.end_headers()
            self.wfile.write(data)
            return

        # Parse bytes=start-end
        spec = rng.replace('bytes=', '').strip()
        start_str, end_str = spec.split('-', 1)
        start = int(start_str)
        end = int(end_str) if end_str else len(data) - 1
        end = min(end, len(data) - 1)

        with _RangeMockHandler._state_lock:
            _RangeMockHandler.recorded_ranges.append((start, end))

        if start > 0:
            send_429 = False
            with _RangeMockHandler._state_lock:
                if _RangeMockHandler.fail_429_count > 0:
                    _RangeMockHandler.fail_429_count -= 1
                    send_429 = True
            if send_429:
                self.send_response(429)
                if self.retry_after_header is not None:
                    self.send_header('Retry-After', str(self.retry_after_header))
                self.send_header('Content-Length', '0')
                self.send_header('Connection', 'keep-alive')
                self.end_headers()
                return

        should_stall = False
        with _RangeMockHandler._state_lock:
            if _RangeMockHandler.stall_first_offset is not None and start == _RangeMockHandler.stall_first_offset and not _RangeMockHandler.stall_done:
                _RangeMockHandler.stall_done = True
                should_stall = True

        slice_bytes = data[start:end + 1]

        self.send_response(206)
        self.send_header('Content-Type', self.content_type)
        self.send_header('Content-Range', f'bytes {start}-{end}/{len(data)}')
        self.send_header('Content-Length', str(len(slice_bytes)))
        self.send_header('Connection', 'keep-alive')
        self.end_headers()
        if should_stall:
            self.close_connection = True
            try:
                self.wfile.write(slice_bytes[:64])
                self.wfile.flush()
                time.sleep(0.35)
                self.wfile.write(slice_bytes[64:128])
                self.wfile.flush()
                time.sleep(0.35)
            except OSError:
                return
            return
        self.wfile.write(slice_bytes)


class _ThreadedTestServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        pass


class TestHostPathsAndMedia(unittest.TestCase):
    def test_time_parsing_and_formatting(self):
        self.assertEqual(paths.parse_time_to_seconds('45'), 45)
        self.assertEqual(paths.parse_time_to_seconds('01:30'), 90)
        self.assertEqual(paths.parse_time_to_seconds('1:02:03'), 3723)
        self.assertIsNone(paths.parse_time_to_seconds('1:75'))
        self.assertIsNone(paths.parse_time_to_seconds('-5'))
        self.assertEqual(paths.format_seconds_hms(90), '1:30')
        self.assertEqual(paths.format_seconds_hms(3723), '1:02:03')
        self.assertEqual(paths.format_crop_filename_suffix(10, 75), ' (0-10 to 1-15)')

    def test_sanitize_filename_stem_removes_newlines_control_and_illegal_chars(self):
        raw = '  Bad\r\nTitle\t\x07<>:"/\\|?*Name...  '
        self.assertEqual(paths.sanitize_filename_stem(raw), 'Bad Title Name')
        self.assertEqual(paths.sanitize_filename_stem('???***', default='Fallback'), 'Fallback')
        self.assertEqual(paths.sanitize_suggested_title('Line1\nLine2: Test?'), 'Line1 Line2 Test')
        self.assertEqual(paths.sanitize_suggested_title('???'), '')

    def test_build_output_template_respects_windows_max_path_budget(self):
        long_output_dir = r'C:\Users\VeryLongUserName\Downloads\Nested\Folder\Path\Subfolder\Deep'
        for download_playlist in (False, True):
            for use_sub_dir in (False, True):
                tpl = media._build_output_template(
                    long_output_dir,
                    download_playlist=download_playlist,
                    use_subtitle_folder=use_sub_dir,
                    suggested_title='A' * 120,
                    crop_suffix=' (1-00-00 to 2-00-00)',
                )
                # Worst-case expansion estimate: template itself stays compact relative to 236 budget
                rel_part = os.path.relpath(tpl, long_output_dir)
                self.assertLessEqual(len(os.path.abspath(long_output_dir)) + 1 + len(rel_part), 255)
                if not download_playlist and use_sub_dir:
                    self.assertIn('/', rel_part.replace('\\', '/'))

    def test_validate_action_filepath_security(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            media_file = os.path.join(tmpdir, 'video.mp4')
            exe_file = os.path.join(tmpdir, 'payload.exe')
            with open(media_file, 'wb') as f:
                f.write(b'data')
            with open(exe_file, 'wb') as f:
                f.write(b'MZ')

            # Rejects .exe inside allowed folder
            valid, err = paths._validate_action_filepath(exe_file, raw_download_dir=tmpdir, require_safe_play_ext=True)
            self.assertIsNone(valid)
            self.assertIn('unsupported', err.lower())

            # Accepts .mp4 inside explicit allowed download dir
            valid, err = paths._validate_action_filepath(media_file, raw_download_dir=tmpdir, require_safe_play_ext=True)
            self.assertIsNotNone(valid)
            self.assertIsNone(err)

            # Rejects outside path when not inside download dir or recorded paths
            with tempfile.TemporaryDirectory() as outside_dir:
                outside_mp4 = os.path.join(outside_dir, 'outside.mp4')
                with open(outside_mp4, 'wb') as f:
                    f.write(b'data')
                valid, err = paths._validate_action_filepath(outside_mp4, raw_download_dir=tmpdir, require_safe_play_ext=True)
                self.assertIsNone(valid)
                self.assertIn('outside', err.lower())

            # Rejects drive root and Windows system dir
            win_dir = os.environ.get('SystemRoot', r'C:\Windows')
            if os.path.isdir(win_dir):
                self.assertTrue(paths._is_system_or_root_dir(win_dir))
                valid, _ = paths._validate_action_filepath(win_dir, raw_download_dir=win_dir, require_safe_play_ext=False)
                self.assertIsNone(valid)
            self.assertTrue(paths._is_system_or_root_dir('C:\\'))

    def test_build_download_command_variants_and_header_config(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1. MP4 with custom inspected format, chapters, and SponsorBlock categories
            cmd, meta = media.build_download_command(
                {
                    'url': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                    'format': 'mp4',
                    'quality': '1080p',
                    'customFormatId': '137',
                    'customFormatHasAudio': False,
                    'skipSponsors': True,
                    'sponsorBlockCategories': ['sponsor', 'intro', 'invalid_cat', 'selfpromo'],
                    'embedChapters': True,
                },
                HOST_DIR,
                tmpdir,
            )
            self.assertIn('--embed-chapters', cmd)
            sb_idx = cmd.index('--sponsorblock-remove')
            self.assertEqual(cmd[sb_idx + 1], 'sponsor,intro,selfpromo')
            f_idx = cmd.index('-f')
            self.assertEqual(cmd[f_idx + 1], '137+bestaudio[ext=m4a]/137+bestaudio/137')
            self.assertEqual(meta['custom_format_id'], '137')

            # 2. Original / FLAC / WAV audio modes
            cmd_orig, _ = media.build_download_command(
                {'url': 'https://www.youtube.com/watch?v=abc', 'format': 'mp3', 'audioFormat': 'original'},
                HOST_DIR,
                tmpdir,
            )
            self.assertIn('-x', cmd_orig)
            self.assertNotIn('--audio-format', cmd_orig)
            self.assertIn('--embed-thumbnail', cmd_orig)

            cmd_flac, _ = media.build_download_command(
                {'url': 'https://www.youtube.com/watch?v=abc', 'format': 'mp3', 'audioFormat': 'flac'},
                HOST_DIR,
                tmpdir,
            )
            self.assertEqual(cmd_flac[cmd_flac.index('--audio-format') + 1], 'flac')

            cmd_wav, _ = media.build_download_command(
                {'url': 'https://www.youtube.com/watch?v=abc', 'format': 'mp3', 'audioFormat': 'wav'},
                HOST_DIR,
                tmpdir,
            )
            self.assertEqual(cmd_wav[cmd_wav.index('--audio-format') + 1], 'wav')
            self.assertNotIn('--embed-thumbnail', cmd_wav)

            # 3. Non-YouTube omits SponsorBlock and hides Cookie header via config file
            hdr_cfg = paths.create_temp_header_config({'Cookie': 'sid=secret_val', 'Referer': 'https://example.com/'})
            self.assertIsNotNone(hdr_cfg)
            try:
                cmd_web, _ = media.build_download_command(
                    {
                        'url': 'https://vimeo.com/123456',
                        'format': 'mp4',
                        'skipSponsors': True,
                        'customHeaders': {'Cookie': 'sid=secret_val', 'Referer': 'https://example.com/'},
                    },
                    HOST_DIR,
                    tmpdir,
                    header_config_path=hdr_cfg,
                )
                self.assertNotIn('--sponsorblock-remove', cmd_web)
                self.assertIn('--config-locations', cmd_web)
                self.assertIn(hdr_cfg, cmd_web)
                joined = ' '.join(cmd_web)
                self.assertNotIn('secret_val', joined)
                self.assertIn('Referer:https://example.com/', cmd_web)
            finally:
                if os.path.exists(hdr_cfg):
                    os.remove(hdr_cfg)

    def test_cleanup_stale_temp_files(self):
        stale_ck = paths.create_temp_cookie_file('.example.com\tTRUE\t/\tFALSE\t0\ta\tb')
        stale_info = paths.create_temp_info_json('{"id":"test"}')
        fresh_hdr = paths.create_temp_header_config({'Cookie': 'keep=1'})
        self.assertIsNotNone(stale_ck)
        self.assertIsNotNone(stale_info)
        self.assertIsNotNone(fresh_hdr)
        try:
            old_ts = time.time() - 90000
            os.utime(stale_ck, (old_ts, old_ts))
            os.utime(stale_info, (old_ts, old_ts))
            paths.cleanup_stale_temp_files(max_age_seconds=86400)
            self.assertFalse(os.path.exists(stale_ck))
            self.assertFalse(os.path.exists(stale_info))
            self.assertTrue(os.path.exists(fresh_hdr))
        finally:
            for p in (stale_ck, stale_info, fresh_hdr):
                if p and os.path.exists(p):
                    os.remove(p)

    def test_external_speed_flags_and_hls_persistent_args(self):
        self.assertIn('-http_persistent 1', paths.HLS_FFMPEG_INPUT_ARGS)
        self.assertIn('-multiple_requests 1', paths.HLS_FFMPEG_INPUT_ARGS)

        with tempfile.TemporaryDirectory() as tmpdir:
            orig_detect_aria = media.detect_aria2c
            try:
                # Without aria2c: non-YouTube native site receives --concurrent-fragments and --http-chunk-size 10M
                media.detect_aria2c = lambda _bp: None
                cmd_ext, _ = media.build_download_command(
                    {
                        'url': 'https://vimeo.com/987654',
                        'format': 'mp4',
                        'concurrentFragments': 16,
                    },
                    HOST_DIR,
                    tmpdir,
                )
                self.assertIn('--concurrent-fragments', cmd_ext)
                self.assertEqual(cmd_ext[cmd_ext.index('--concurrent-fragments') + 1], '8')
                self.assertIn('--http-chunk-size', cmd_ext)
                self.assertEqual(cmd_ext[cmd_ext.index('--http-chunk-size') + 1], '10M')

                # With aria2c: non-YouTube native site uses --downloader aria2c
                media.detect_aria2c = lambda _bp: r'C:\tools\aria2c.exe'
                cmd_aria, _ = media.build_download_command(
                    {
                        'url': 'https://vimeo.com/987654',
                        'format': 'mp4',
                        'concurrentFragments': 4,
                    },
                    HOST_DIR,
                    tmpdir,
                )
                self.assertIn('--downloader', cmd_aria)
                self.assertEqual(cmd_aria[cmd_aria.index('--downloader') + 1], r'C:\tools\aria2c.exe')
                self.assertNotIn('--http-chunk-size', cmd_aria)
            finally:
                media.detect_aria2c = orig_detect_aria

            # YouTube omits --concurrent-fragments and --http-chunk-size
            cmd_yt, _ = media.build_download_command(
                {
                    'url': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                    'format': 'mp4',
                    'concurrentFragments': 8,
                },
                HOST_DIR,
                tmpdir,
            )
            self.assertNotIn('--concurrent-fragments', cmd_yt)
            self.assertNotIn('--http-chunk-size', cmd_yt)

            # Live stream omits --concurrent-fragments and --http-chunk-size
            cmd_live, _ = media.build_download_command(
                {
                    'url': 'https://www.twitch.tv/videos/12345',
                    'format': 'mp4',
                    'concurrentFragments': 8,
                    'isLiveStream': True,
                },
                HOST_DIR,
                tmpdir,
            )
            self.assertNotIn('--concurrent-fragments', cmd_live)
            self.assertNotIn('--http-chunk-size', cmd_live)

            # Uncropped HLS stream includes HLS_FFMPEG_INPUT_ARGS with -f hls
            self.assertIn('-f hls', paths.HLS_FFMPEG_INPUT_ARGS)
            cmd_hls, _ = media.build_download_command(
                {
                    'url': 'https://media.example.net/master.m3u8?v=abc',
                    'format': 'mp4',
                    'isSniffedStream': True,
                    'sniffedStreamKind': 'hls',
                },
                HOST_DIR,
                tmpdir,
            )
            self.assertIn(paths.HLS_FFMPEG_INPUT_ARGS, cmd_hls)

            # Cropped/trimmed HLS stream includes HLS_FFMPEG_INPUT_ARGS and --download-sections
            cmd_hls_crop, meta_hls_crop = media.build_download_command(
                {
                    'url': 'https://media.example.net/master.m3u8?v=abc',
                    'format': 'mp4',
                    'enableCropping': True,
                    'cropStart': '0:04',
                    'cropEnd': '1:04',
                    'isSniffedStream': True,
                    'sniffedStreamKind': 'hls',
                },
                HOST_DIR,
                tmpdir,
            )
            self.assertIn(paths.HLS_FFMPEG_INPUT_ARGS, cmd_hls_crop)
            self.assertIn('--download-sections', cmd_hls_crop)
            self.assertEqual(cmd_hls_crop[cmd_hls_crop.index('--download-sections') + 1], '*4-64')
            self.assertTrue(meta_hls_crop['is_hls_stream'])

    def test_tool_version_parsers_and_zip_extraction(self):
        self.assertEqual(
            actions._parse_ffmpeg_version('ffmpeg version 7.1.1-essentials_build-www.gyan.dev Copyright (c) 2000-2025'),
            '7.1.1',
        )
        self.assertEqual(
            actions._parse_aria2_version('aria2 version 1.37.0\nCopyright (C) 2006, 2023 Tatsuhiro Tsujikawa'),
            '1.37.0',
        )
        self.assertTrue(actions._is_version_up_to_date('9.1', '9.1'))
        self.assertTrue(actions._is_version_up_to_date('9.1.0', '9.1'))
        self.assertTrue(actions._is_version_up_to_date('1.38.0', '1.37.0'))
        self.assertFalse(actions._is_version_up_to_date('7.1.1', '9.1'))
        self.assertFalse(actions._is_version_up_to_date('', '9.1'))
        self.assertFalse(actions._is_version_up_to_date('9.1', ''))

        with tempfile.TemporaryDirectory() as tmpdir:
            zip_path = os.path.join(tmpdir, 'release.zip')
            dest_exe = os.path.join(tmpdir, 'aria2c.exe')
            pe_bytes = b'MZ' + (b'\x90' * 2048)

            # Seed an existing binary to verify replacement
            with open(dest_exe, 'wb') as f:
                f.write(b'MZ' + (b'\x00' * 1500))

            with zipfile.ZipFile(zip_path, 'w') as zf:
                zf.writestr('aria2-1.37.0/bin/aria2c.exe', pe_bytes)

            actions._extract_exe_from_zip(zip_path, 'aria2c.exe', dest_exe)
            with open(dest_exe, 'rb') as f:
                self.assertEqual(f.read(), pe_bytes)

            # FFmpeg archive extracts both ffmpeg.exe and ffprobe.exe
            ff_zip = os.path.join(tmpdir, 'ffmpeg.zip')
            ffmpeg_dest = os.path.join(tmpdir, 'ffmpeg.exe')
            ffprobe_dest = os.path.join(tmpdir, 'ffprobe.exe')
            ff_bytes = b'MZ' + (b'\x11' * 2048)
            fp_bytes = b'MZ' + (b'\x22' * 2048)
            with zipfile.ZipFile(ff_zip, 'w') as zf:
                zf.writestr('ffmpeg-7.1.1/bin/ffmpeg.exe', ff_bytes)
                zf.writestr('ffmpeg-7.1.1/bin/ffprobe.exe', fp_bytes)
            actions._extract_exe_from_zip(ff_zip, 'ffmpeg.exe', ffmpeg_dest)
            actions._extract_exe_from_zip(ff_zip, 'ffprobe.exe', ffprobe_dest)
            with open(ffmpeg_dest, 'rb') as f:
                self.assertEqual(f.read(), ff_bytes)
            with open(ffprobe_dest, 'rb') as f:
                self.assertEqual(f.read(), fp_bytes)

            # Invalid non-PE payload should be rejected without overwriting existing binary
            bad_zip = os.path.join(tmpdir, 'bad.zip')
            with zipfile.ZipFile(bad_zip, 'w') as zf:
                zf.writestr('aria2c.exe', b'HTML_ERROR' * 300)
            with self.assertRaises(RuntimeError):
                actions._extract_exe_from_zip(bad_zip, 'aria2c.exe', dest_exe)
            with open(dest_exe, 'rb') as f:
                self.assertEqual(f.read(), pe_bytes)

    def test_downloads_are_rejected_unless_fingerprint_matches(self):
        good = 'a' * 64
        listing = f"{'b' * 64}  yt-dlp\n{good} *yt-dlp.exe\n"
        self.assertEqual(actions._parse_sha256(listing, 'yt-dlp.exe'), good)
        self.assertEqual(actions._parse_sha256(good.upper(), 'ffmpeg.zip'), good)
        self.assertIsNone(actions._parse_sha256(listing, 'other.exe'))
        self.assertIsNone(actions._parse_sha256('<html>Not found</html>', 'yt-dlp.exe'))

        with tempfile.TemporaryDirectory() as tmpdir:
            path = os.path.join(tmpdir, 'tool.zip')
            with open(path, 'wb') as f:
                f.write(b'hello')
            actions._verify_sha256(path, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', 'tool')
            for bad in (good, None, ''):
                with self.assertRaises(RuntimeError):
                    actions._verify_sha256(path, bad, 'tool')

    def test_health_check_includes_tool_versions(self):
        captured = []
        orig_send = actions.protocol.send_message
        actions.protocol.send_message = captured.append
        try:
            actions.handle_health_check()
        finally:
            actions.protocol.send_message = orig_send

        self.assertEqual(len(captured), 1)
        resp = captured[0]
        self.assertEqual(resp.get('status'), 'success')
        self.assertIn('ffmpegVersion', resp)
        self.assertIn('aria2cVersion', resp)
        self.assertIn('aria2cLocal', resp)
        if resp.get('ffmpegFound'):
            self.assertTrue(bool(resp.get('ffmpegVersion')))

    def test_trimmed_disguised_hls_php_playlist_end_to_end(self):
        yt_dlp_exe = os.path.join(HOST_DIR, 'yt-dlp.exe')
        ffmpeg_exe = os.path.join(HOST_DIR, 'ffmpeg.exe')
        if not (os.path.isfile(yt_dlp_exe) and os.path.isfile(ffmpeg_exe)):
            self.skipTest('yt-dlp.exe and ffmpeg.exe required for end-to-end HLS trim test')

        with tempfile.TemporaryDirectory() as tmpdir:
            seg_path = os.path.join(tmpdir, 'seg.jpg')
            subprocess.run(
                [
                    ffmpeg_exe, '-y', '-f', 'lavfi',
                    '-i', 'testsrc=duration=2:size=64x64:rate=10',
                    '-f', 'mpegts', seg_path,
                ],
                check=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            with open(seg_path, 'rb') as f:
                seg_bytes = f.read()

            class _DisguisedHlsHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format, *args):
                    pass

                def do_GET(self):
                    if self.path.startswith('/master.m3u8'):
                        body = b'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=64x64\n/l.php?v=abc\n'
                        self.send_response(200)
                        self.send_header('Content-Type', 'text/html; charset=utf-8')
                        self.send_header('Content-Length', str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                    elif self.path.startswith('/l.php'):
                        body = b'#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n/seg.jpg\n#EXT-X-ENDLIST\n'
                        self.send_response(200)
                        self.send_header('Content-Type', 'text/html; charset=utf-8')
                        self.send_header('Content-Length', str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                    elif self.path.startswith('/seg.jpg'):
                        self.send_response(200)
                        self.send_header('Content-Type', 'image/jpeg')
                        self.send_header('Content-Length', str(len(seg_bytes)))
                        self.end_headers()
                        self.wfile.write(seg_bytes)
                    else:
                        self.send_response(404)
                        self.end_headers()

            srv = _ThreadedTestServer(('127.0.0.1', 0), _DisguisedHlsHandler)
            port = srv.server_address[1]
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            try:
                job_temp = tempfile.mkdtemp(prefix='.yt_', dir=tmpdir)
                cmd, meta = media.build_download_command(
                    {
                        'url': f'http://127.0.0.1:{port}/master.m3u8?v=1',
                        'format': 'mp4',
                        'enableCropping': True,
                        'cropStart': '0:00',
                        'cropEnd': '0:01',
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                        'suggestedTitle': 'Bölüm – 632 Test',
                    },
                    HOST_DIR,
                    tmpdir,
                    temp_dir=job_temp,
                )
                self.assertTrue(meta['is_hls_stream'])
                self.assertEqual(meta['temp_dir'], job_temp)
                self.assertIn(f'home:{tmpdir}', cmd)
                self.assertIn(f'temp:{job_temp}', cmd)
                env = os.environ.copy()
                env['PYTHONIOENCODING'] = 'utf-8'
                env['PYTHONUTF8'] = '1'
                proc = subprocess.run(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding='utf-8',
                    errors='replace',
                    env=env,
                    timeout=30,
                )
                self.assertEqual(proc.returncode, 0, msg=proc.stdout)
                self.assertIn('Bölüm – 632 Test', proc.stdout)
                expected_out = os.path.join(tmpdir, 'Bölüm – 632 Test (0-00 to 0-01).mp4')
                self.assertTrue(os.path.isfile(expected_out), msg=proc.stdout)
                self.assertGreater(os.path.getsize(expected_out), 0)
            finally:
                srv.shutdown()
                srv.server_close()

    def test_isolated_temp_dir_cleanup_preserves_sibling_job(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            job_temp = tempfile.mkdtemp(prefix='.yt_', dir=tmpdir)
            cmd, meta = media.build_download_command(
                {'url': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'format': 'mp4'},
                HOST_DIR,
                tmpdir,
                temp_dir=job_temp,
            )
            self.assertEqual(meta['temp_dir'], job_temp)
            self.assertEqual(cmd[cmd.index('-P') + 1], f'home:{tmpdir}')
            p_indices = [i for i, tok in enumerate(cmd) if tok == '-P']
            self.assertEqual(len(p_indices), 2)
            self.assertEqual(cmd[p_indices[1] + 1], f'temp:{job_temp}')
            o_val = cmd[cmd.index('-o') + 1]
            self.assertFalse(os.path.isabs(o_val))

            sibling_part = os.path.join(tmpdir, 'sibling.mp4.part')
            with open(sibling_part, 'wb') as f:
                f.write(b'keep-me')
            job_part = os.path.join(job_temp, 'job.mp4.part')
            with open(job_part, 'wb') as f:
                f.write(b'delete-me')

            removed = paths._cleanup_stopped_download_artifacts(
                tmpdir,
                set(),
                [],
                [],
                temp_dir=job_temp,
            )
            self.assertEqual(removed, 1)
            self.assertFalse(os.path.exists(job_part))
            self.assertFalse(os.path.exists(job_temp))
            self.assertTrue(os.path.isfile(sibling_part))

    def test_concurrent_record_downloaded_paths_no_race_loss(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            reg_file = os.path.join(tmpdir, 'recent_files.json')
            orig_get_reg = paths._get_recent_files_registry_path
            paths._get_recent_files_registry_path = lambda: reg_file
            try:
                total_threads = 8
                target_paths = [os.path.join(tmpdir, f'video_{i}.mp4') for i in range(total_threads)]
                barrier = threading.Barrier(total_threads)
                errors = []

                def worker(p):
                    try:
                        barrier.wait(timeout=5)
                        paths._record_downloaded_paths([p])
                    except Exception as exc:
                        errors.append(exc)

                threads = [threading.Thread(target=worker, args=(p,)) for p in target_paths]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=10)

                self.assertEqual(errors, [])
                with open(reg_file, 'r', encoding='utf-8') as f:
                    recorded = json.load(f)
                self.assertEqual(len(recorded), total_threads)
                self.assertEqual(
                    {os.path.normcase(os.path.realpath(p)) for p in recorded},
                    {os.path.normcase(os.path.realpath(p)) for p in target_paths},
                )
            finally:
                paths._get_recent_files_registry_path = orig_get_reg

    def test_gpu_encoder_persistent_disk_cache_and_invalidation(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_ffmpeg = os.path.join(tmpdir, 'ffmpeg.exe')
            with open(fake_ffmpeg, 'wb') as f:
                f.write(b'MZ' + (b'\x00' * 128))
            cache_file = os.path.join(tmpdir, 'gpu_cache.json')

            orig_get_cache = paths._get_gpu_cache_path
            orig_sub_run = media.subprocess.run
            orig_cached = media._cached_gpu_encoder
            call_count = 0

            def fake_run(cmd, *args, **kwargs):
                nonlocal call_count
                call_count += 1
                rc = 0 if 'h264_nvenc' in cmd else 1
                return subprocess.CompletedProcess(cmd, rc)

            paths._get_gpu_cache_path = lambda: cache_file
            media.subprocess.run = fake_run
            media._cached_gpu_encoder = media._GPU_UNCHECKED
            try:
                first = media.detect_gpu_encoder(tmpdir)
                self.assertIsNotNone(first)
                self.assertEqual(first[0], 'h264_nvenc')
                self.assertEqual(call_count, 1)
                self.assertTrue(os.path.isfile(cache_file))

                # Simulate fresh process (reset in-memory cache) -> disk cache hit skips subprocess
                media._cached_gpu_encoder = media._GPU_UNCHECKED
                second = media.detect_gpu_encoder(tmpdir)
                self.assertEqual(second, first)
                self.assertEqual(call_count, 1)

                # Invalidation removes cache file and forces a fresh probe
                media.invalidate_gpu_encoder_cache()
                self.assertFalse(os.path.exists(cache_file))
                third = media.detect_gpu_encoder(tmpdir)
                self.assertEqual(third, first)
                self.assertEqual(call_count, 2)
            finally:
                paths._get_gpu_cache_path = orig_get_cache
                media.subprocess.run = orig_sub_run
                media._cached_gpu_encoder = orig_cached

    def test_strip_aria2c_args_preserves_other_flags_and_adds_chunk_size(self):
        cmd = [
            'yt-dlp.exe',
            '--concurrent-fragments', '4',
            '--downloader', r'C:\tools\aria2c.exe',
            '--downloader-args', 'aria2c:-x 4 -s 4 -k 1M',
            '--downloader-args', 'ffmpeg_i:-f hls',
            '--', 'https://example.com/video.mp4',
        ]
        stripped = media.strip_aria2c_args(cmd)
        self.assertNotIn('--downloader', stripped)
        self.assertNotIn(r'C:\tools\aria2c.exe', stripped)
        self.assertNotIn('aria2c:-x 4 -s 4 -k 1M', stripped)
        self.assertIn('ffmpeg_i:-f hls', stripped)
        self.assertIn('--http-chunk-size', stripped)
        chunk_idx = stripped.index('--http-chunk-size')
        self.assertEqual(stripped[chunk_idx + 1], '10M')
        self.assertLess(chunk_idx, stripped.index('--'))

    def test_do_download_retries_without_aria2c_on_tls_failure(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            with open(os.path.join(fake_base, 'aria2c.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)
            final_file = os.path.join(out_dir, 'video.mp4')

            seen_cmds = []

            class _FakeProc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 12345
                    seen_cmds.append(self.cmd)
                    if '--downloader' in self.cmd:
                        self.stdout = iter([
                            'SSL/TLS handshake failure: Error: (80090302)\n',
                            'ERROR: aria2c exited with code 1\n',
                        ])
                        self._rc = 1
                    else:
                        with open(final_file, 'wb') as out_f:
                            out_f.write(b'mp4data')
                        self.stdout = iter([
                            f'YTDWNLDR_FILEPATH:{final_file}\n',
                        ])
                        self._rc = 0

                def poll(self):
                    return self._rc

                def wait(self):
                    return self._rc

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            messages = []

            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: _FakeProc(cmd)
            downloader.protocol.send_message = messages.append
            paths._record_downloaded_paths = lambda _p: None
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            try:
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/video.mp4',
                        'format': 'mp4',
                        'concurrentFragments': 4,
                    },
                    output_dir=out_dir,
                )
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec

            self.assertEqual(len(seen_cmds), 2)
            self.assertIn('--downloader', seen_cmds[0])
            self.assertNotIn('--downloader', seen_cmds[1])
            self.assertIn('--http-chunk-size', seen_cmds[1])
            self.assertEqual(messages[-1].get('status'), 'success')
            self.assertEqual(messages[-1].get('filepath'), final_file)

    def test_auto_speed_ladder_and_command_helpers(self):
        self.assertEqual(media.next_downshift_speed(8), 4)
        self.assertEqual(media.next_downshift_speed(4), 2)
        self.assertEqual(media.next_downshift_speed(2), 1)
        self.assertIsNone(media.next_downshift_speed(1))
        self.assertTrue(media.is_permanent_ytdlp_error(['Unsupported URL: https://example.com']))
        self.assertFalse(media.is_permanent_ytdlp_error(['HTTP Error 429: Too Many Requests']))

        with tempfile.TemporaryDirectory() as tmpdir:
            orig_detect_aria = media.detect_aria2c
            media.detect_aria2c = lambda _bp: r'C:\tools\aria2c.exe'
            try:
                cmd, meta = media.build_download_command(
                    {'url': 'https://vimeo.com/12345', 'format': 'mp4', 'concurrentFragments': 'auto'},
                    HOST_DIR,
                    tmpdir,
                )
            finally:
                media.detect_aria2c = orig_detect_aria

            self.assertTrue(meta['auto_speed'])
            self.assertEqual(meta['concurrent_fragments'], 8)
            self.assertEqual(cmd[cmd.index('--concurrent-fragments') + 1], '8')
            aria_arg = cmd[cmd.index('--downloader-args') + 1]
            self.assertIn('-x 8 -s 8', aria_arg)

            cmd_4 = media.set_concurrency_args(cmd, 4)
            self.assertEqual(cmd_4[cmd_4.index('--concurrent-fragments') + 1], '4')
            self.assertIn('-x 4 -s 4', cmd_4[cmd_4.index('--downloader-args') + 1])

            cmd_1 = media.set_concurrency_args(cmd_4, 1)
            self.assertNotIn('--concurrent-fragments', cmd_1)
            self.assertNotIn('--downloader', cmd_1)
            self.assertIn('--http-chunk-size', cmd_1)

    def test_auto_speed_downshift_retries_and_permanent_fail_fast(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)
            final_file = os.path.join(out_dir, 'video.mp4')

            seen_cmds = []

            class _TransientFailProc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 22222
                    seen_cmds.append(self.cmd)
                    frags = self.cmd[self.cmd.index('--concurrent-fragments') + 1] if '--concurrent-fragments' in self.cmd else '1'
                    if frags in ('8', '4'):
                        self.stdout = iter(['ERROR: HTTP Error 429: Too Many Requests\n'])
                        self._rc = 1
                    else:
                        with open(final_file, 'wb') as out_f:
                            out_f.write(b'ok')
                        self.stdout = iter([f'YTDWNLDR_FILEPATH:{final_file}\n'])
                        self._rc = 0

                def poll(self):
                    return self._rc

                def wait(self):
                    return self._rc

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            orig_cd = downloader.DOWNSHIFT_COOLDOWN_SECONDS
            messages = []

            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: _TransientFailProc(cmd)
            downloader.protocol.send_message = messages.append
            paths._record_downloaded_paths = lambda _p: None
            downloader.DOWNSHIFT_COOLDOWN_SECONDS = 0
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            try:
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )

                self.assertEqual(len(seen_cmds), 3)
                self.assertEqual(seen_cmds[0][seen_cmds[0].index('--concurrent-fragments') + 1], '8')
                self.assertEqual(seen_cmds[1][seen_cmds[1].index('--concurrent-fragments') + 1], '4')
                self.assertEqual(seen_cmds[2][seen_cmds[2].index('--concurrent-fragments') + 1], '2')
                self.assertEqual(messages[-1].get('status'), 'success')
                self.assertTrue(any('downshifting to 4x' in str(m.get('message', '')) for m in messages))

                # Permanent errors must fail fast on attempt 1 without downshifting
                perm_cmds = []
                perm_msgs = []

                class _PermFailProc:
                    def __init__(self, cmd):
                        self.cmd = list(cmd)
                        self.pid = 33333
                        perm_cmds.append(self.cmd)
                        self.stdout = iter(['ERROR: Unsupported URL: https://example.com/bad\n'])

                    def poll(self):
                        return 1

                    def wait(self):
                        return 1

                downloader.subprocess.Popen = lambda cmd, **kwargs: _PermFailProc(cmd)
                downloader.protocol.send_message = perm_msgs.append
                downloader.do_download(
                    {
                        'url': 'https://example.com/bad',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(perm_cmds), 1)
                self.assertEqual(perm_msgs[-1].get('status'), 'error')
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec
                downloader.DOWNSHIFT_COOLDOWN_SECONDS = orig_cd

    def test_preserves_temp_dir_on_downshift_and_clears_on_aria2c_fallback(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)
            final_file = os.path.join(out_dir, 'video.mp4')

            seen_partial_on_retry = []

            class _DownshiftPartialProc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 44444
                    temp_arg = next((tok[5:] for tok in self.cmd if isinstance(tok, str) and tok.startswith('temp:')), '')
                    part_marker = os.path.join(temp_arg, 'video.mp4.part') if temp_arg else ''
                    frags = self.cmd[self.cmd.index('--concurrent-fragments') + 1] if '--concurrent-fragments' in self.cmd else '1'
                    if frags == '8':
                        if part_marker:
                            with open(part_marker, 'wb') as pf:
                                pf.write(b'partial-chunk')
                        self.stdout = iter(['ERROR: HTTP Error 429: Too Many Requests\n'])
                        self._rc = 1
                    else:
                        seen_partial_on_retry.append(bool(part_marker and os.path.isfile(part_marker)))
                        with open(final_file, 'wb') as out_f:
                            out_f.write(b'done')
                        self.stdout = iter([f'YTDWNLDR_FILEPATH:{final_file}\n'])
                        self._rc = 0

                def poll(self):
                    return self._rc

                def wait(self):
                    return self._rc

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            orig_aria = media.detect_aria2c
            orig_cd = downloader.DOWNSHIFT_COOLDOWN_SECONDS
            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: _DownshiftPartialProc(cmd)
            downloader.protocol.send_message = lambda _m: None
            paths._record_downloaded_paths = lambda _p: None
            media.detect_aria2c = lambda _bp: None
            downloader.DOWNSHIFT_COOLDOWN_SECONDS = 0
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            downloader.protocol.pause_event.clear()
            try:
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(seen_partial_on_retry, [True])

                # Switching away from aria2c on TLS error still clears incompatible .aria2 artifacts
                with open(os.path.join(fake_base, 'aria2c.exe'), 'wb') as f:
                    f.write(b'MZ')
                media.detect_aria2c = lambda _bp: os.path.join(fake_base, 'aria2c.exe')
                aria_marker_after_fallback = []

                class _AriaFallbackProc:
                    def __init__(self, cmd):
                        self.cmd = list(cmd)
                        self.pid = 44445
                        temp_arg = next((tok[5:] for tok in self.cmd if isinstance(tok, str) and tok.startswith('temp:')), '')
                        aria_file = os.path.join(temp_arg, 'dl.aria2') if temp_arg else ''
                        if '--downloader' in self.cmd:
                            if aria_file:
                                with open(aria_file, 'wb') as af:
                                    af.write(b'aria')
                            self.stdout = iter(['SSL/TLS handshake failure\n', 'ERROR: aria2c exited with code 1\n'])
                            self._rc = 1
                        else:
                            aria_marker_after_fallback.append(bool(aria_file and os.path.exists(aria_file)))
                            with open(final_file, 'wb') as out_f:
                                out_f.write(b'done')
                            self.stdout = iter([f'YTDWNLDR_FILEPATH:{final_file}\n'])
                            self._rc = 0

                    def poll(self):
                        return self._rc

                    def wait(self):
                        return self._rc

                downloader.subprocess.Popen = lambda cmd, **kwargs: _AriaFallbackProc(cmd)
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/video.mp4',
                        'format': 'mp4',
                        'concurrentFragments': 4,
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(aria_marker_after_fallback, [False])
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec
                media.detect_aria2c = orig_aria
                downloader.DOWNSHIFT_COOLDOWN_SECONDS = orig_cd

    def test_manual_aria2c_permanent_error_fails_fast(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            with open(os.path.join(fake_base, 'aria2c.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)

            seen_cmds = []
            msgs = []

            class _PermAriaProc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 55555
                    seen_cmds.append(self.cmd)
                    self.stdout = iter(['ERROR: HTTP Error 404: Not Found\n'])

                def poll(self):
                    return 1

                def wait(self):
                    return 1

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: _PermAriaProc(cmd)
            downloader.protocol.send_message = msgs.append
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            downloader.protocol.pause_event.clear()
            try:
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/missing.mp4',
                        'format': 'mp4',
                        'concurrentFragments': 4,
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(seen_cmds), 1)
                self.assertIn('--downloader', seen_cmds[0])
                self.assertEqual(msgs[-1].get('status'), 'error')
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send

    def test_sliding_window_throttle_downshift(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)
            final_file = os.path.join(out_dir, 'video.mp4')

            # Spread-out transient lines (>45s apart) should NOT trigger proactive downshift
            fake_clock = [100.0]

            class _SpreadProc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 66661
                    self._rc = 0

                def _lines(self):
                    for i in range(4):
                        fake_clock[0] += 60.0
                        yield f'[download] Got error: HTTP Error 429 ({i})\n'
                    with open(final_file, 'wb') as out_f:
                        out_f.write(b'ok')
                    yield f'YTDWNLDR_FILEPATH:{final_file}\n'

                @property
                def stdout(self):
                    return self._lines()

                def poll(self):
                    return self._rc

                def wait(self):
                    return self._rc

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            orig_mono = downloader.time.monotonic
            orig_aria = media.detect_aria2c
            orig_sleep_cd = downloader._sleep_cooldown
            spread_cmds = []
            spread_msgs = []
            cooldown_calls = []
            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: (spread_cmds.append(list(cmd)) or _SpreadProc(cmd))
            downloader.protocol.send_message = spread_msgs.append
            paths._record_downloaded_paths = lambda _p: None
            downloader.time.monotonic = lambda: fake_clock[0]
            media.detect_aria2c = lambda _bp: None
            downloader._sleep_cooldown = lambda sec, *_a, **_kw: cooldown_calls.append(sec)
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            downloader.protocol.pause_event.clear()
            try:
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(spread_cmds), 1)
                self.assertEqual(spread_msgs[-1].get('status'), 'success')
                self.assertEqual(cooldown_calls, [])

                # 4 throttle hits inside 45s (502 Bad Gateway) MUST proactively terminate, cool down, and downshift to 4x
                burst_cmds = []
                burst_msgs = []
                fake_clock[0] = 500.0

                class _BurstProc:
                    def __init__(self, cmd):
                        self.cmd = list(cmd)
                        self.pid = 66662
                        burst_cmds.append(self.cmd)
                        frags = self.cmd[self.cmd.index('--concurrent-fragments') + 1] if '--concurrent-fragments' in self.cmd else '1'
                        self._rc = 1 if frags == '8' else 0
                        self._frags = frags

                    def _lines(self):
                        if self._frags == '8':
                            for i in range(4):
                                fake_clock[0] += 2.0
                                yield f'[download] Got error: HTTP Error 502: Bad Gateway. Retrying ({i + 1}/15)...\n'
                        else:
                            with open(final_file, 'wb') as out_f:
                                out_f.write(b'ok')
                            yield f'YTDWNLDR_FILEPATH:{final_file}\n'

                    @property
                    def stdout(self):
                        return self._lines()

                    def poll(self):
                        return self._rc

                    def wait(self):
                        return self._rc

                downloader.subprocess.Popen = lambda cmd, **kwargs: _BurstProc(cmd)
                downloader.protocol.send_message = burst_msgs.append
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(burst_cmds), 2)
                self.assertEqual(burst_cmds[1][burst_cmds[1].index('--concurrent-fragments') + 1], '4')
                self.assertEqual(cooldown_calls, [downloader.get_downshift_cooldown_seconds(4)])
                self.assertEqual(burst_msgs[-1].get('status'), 'success')
                raw_lines = [m.get('rawLine', '') for m in burst_msgs]
                for idx in range(1, 5):
                    self.assertTrue(any(f'Retrying ({idx}/15)' in ln for ln in raw_lines))
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec
                downloader.time.monotonic = orig_mono
                media.detect_aria2c = orig_aria
                downloader._sleep_cooldown = orig_sleep_cd

    def test_network_resilience_flags_and_domain_profile(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            orig_aria = media.detect_aria2c
            try:
                media.detect_aria2c = lambda _bp: r'C:\tools\aria2c.exe'
                cmd_aria, _ = media.build_download_command(
                    {'url': 'https://vimeo.com/12345', 'format': 'mp4', 'concurrentFragments': 4},
                    HOST_DIR,
                    tmpdir,
                )
                self.assertIn('--socket-timeout', cmd_aria)
                self.assertEqual(cmd_aria[cmd_aria.index('--socket-timeout') + 1], '20')
                aria_args = cmd_aria[cmd_aria.index('--downloader-args') + 1]
                self.assertIn('--lowest-speed-limit=15K', aria_args)
                self.assertIn('--timeout=20', aria_args)
                self.assertIn('--max-tries=5', aria_args)

                # domainProfile caps auto speed, skips aria2c, enables --force-ipv4, and sets adaptive chunk size
                cmd_prof, meta_prof = media.build_download_command(
                    {
                        'url': 'https://slowcdn.example/video.mp4',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                        'domainProfile': {'maxSpeed': 2, 'skipAria2c': True, 'forceIpv4': True},
                    },
                    HOST_DIR,
                    tmpdir,
                )
                self.assertEqual(meta_prof['concurrent_fragments'], 2)
                self.assertEqual(cmd_prof[cmd_prof.index('--concurrent-fragments') + 1], '2')
                self.assertNotIn('--downloader', cmd_prof)
                self.assertIn('--force-ipv4', cmd_prof)
                self.assertEqual(cmd_prof[cmd_prof.index('--http-chunk-size') + 1], '2M')

                # set_concurrency_args adapts --http-chunk-size on native HTTP downshifts
                media.detect_aria2c = lambda _bp: None
                cmd_base, _ = media.build_download_command(
                    {'url': 'https://vimeo.com/12345', 'format': 'mp4', 'concurrentFragments': 'auto'},
                    HOST_DIR,
                    tmpdir,
                )
                cmd_4 = media.set_concurrency_args(cmd_base, 4)
                self.assertEqual(cmd_4[cmd_4.index('--http-chunk-size') + 1], '4M')
                cmd_2 = media.set_concurrency_args(cmd_4, 2)
                self.assertEqual(cmd_2[cmd_2.index('--http-chunk-size') + 1], '2M')
                cmd_1 = media.set_concurrency_args(cmd_2, 1)
                self.assertEqual(cmd_1[cmd_1.index('--http-chunk-size') + 1], '1M')
            finally:
                media.detect_aria2c = orig_aria

    def test_screenshot_max_path_and_partial_cleanup(self):
        import base64

        with tempfile.TemporaryDirectory() as tmpdir:
            deep_dir = os.path.join(tmpdir, 'very_long_' + ('nested_' * 10) + 'downloads')
            os.makedirs(deep_dir, exist_ok=True)
            fake_jpeg_bytes = b'\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9'
            fake_jpeg_b64 = base64.b64encode(fake_jpeg_bytes).decode('ascii')
            png_1x1 = (
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk'
                '+A8AAQUBAScY42YAAAAASUVORK5CYII='
            )
            png_1x1_bytes = base64.b64decode(png_1x1)
            sent = []
            orig_send = actions.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            actions.protocol.send_message = sent.append
            paths._record_downloaded_paths = lambda _p: None
            try:
                actions.save_screenshot({
                    'imageData': f'data:image/jpeg;base64,{fake_jpeg_b64}',
                    'timestamp': '12-34',
                    'title': 'X' * 160,
                    'downloadDir': deep_dir,
                })
                # Second capture at same second should create _2.jpg without overwriting
                actions.save_screenshot({
                    'imageData': f'data:image/jpeg;base64,{fake_jpeg_b64}',
                    'timestamp': '12-34',
                    'title': 'X' * 160,
                    'downloadDir': deep_dir,
                })
                # PNG data URL saves as .png with exact PNG bytes
                actions.save_screenshot({
                    'imageData': f'data:image/png;base64,{png_1x1}',
                    'timestamp': '0-05',
                    'title': 'PNG Test',
                    'downloadDir': tmpdir,
                })
                # Invalid base64 fails cleanly with error status
                actions.save_screenshot({
                    'imageData': 'data:image/jpeg;base64,!!!not-valid-base64!!!',
                    'timestamp': '0-01',
                    'title': 'Bad',
                    'downloadDir': tmpdir,
                })
            finally:
                actions.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec

            self.assertEqual(sent[0].get('status'), 'success')
            saved_fp = sent[0].get('filepath')
            self.assertTrue(os.path.isfile(saved_fp))
            self.assertLess(len(saved_fp), 260)
            with open(saved_fp, 'rb') as f:
                self.assertEqual(f.read(), fake_jpeg_bytes)

            self.assertEqual(sent[1].get('status'), 'success')
            saved_fp2 = sent[1].get('filepath')
            self.assertNotEqual(saved_fp, saved_fp2)
            self.assertTrue(saved_fp2.endswith('_2.jpg'))
            with open(saved_fp2, 'rb') as f:
                self.assertEqual(f.read(), fake_jpeg_bytes)

            self.assertEqual(sent[2].get('status'), 'success')
            saved_png = sent[2].get('filepath')
            self.assertTrue(saved_png.endswith('.png'))
            with open(saved_png, 'rb') as f:
                self.assertEqual(f.read(), png_1x1_bytes)

            self.assertEqual(sent[3].get('status'), 'error')

            # Partial dir validation & cleanup
            valid_yt = os.path.join(tmpdir, '.yt_partial_job')
            os.makedirs(valid_yt, exist_ok=True)
            with open(os.path.join(valid_yt, 'part.bin'), 'wb') as f:
                f.write(b'1234')

            non_yt = os.path.join(tmpdir, 'regular_dir')
            os.makedirs(non_yt, exist_ok=True)
            ok_bad, _ = paths.cleanup_preserved_temp_dir(non_yt, raw_download_dir=tmpdir)
            self.assertFalse(ok_bad)
            self.assertTrue(os.path.isdir(non_yt))

            ok_good, _ = paths.cleanup_preserved_temp_dir(valid_yt, raw_download_dir=tmpdir)
            self.assertTrue(ok_good)
            self.assertFalse(os.path.exists(valid_yt))

            # Stale cleanup removes only old .yt_* folders & .ytpart files
            old_yt = os.path.join(tmpdir, '.yt_stale')
            fresh_yt = os.path.join(tmpdir, '.yt_fresh')
            os.makedirs(old_yt, exist_ok=True)
            os.makedirs(fresh_yt, exist_ok=True)
            old_part = os.path.join(tmpdir, 'old.ytpart')
            with open(old_part, 'wb') as f:
                f.write(b'stale')
            old_ts = time.time() - 400000
            os.utime(old_yt, (old_ts, old_ts))
            os.utime(old_part, (old_ts, old_ts))
            removed = paths.cleanup_stale_download_artifacts([tmpdir], max_age_seconds=259200)
            self.assertEqual(removed, 2)
            self.assertFalse(os.path.exists(old_yt))
            self.assertFalse(os.path.exists(old_part))
            self.assertTrue(os.path.isdir(fresh_yt))

    def test_hls_retry_flags_and_fragment_progress_parser(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cmd_hls, _ = media.build_download_command(
                {
                    'url': 'https://cdn.example.com/hls/master.m3u8',
                    'format': 'mp4',
                    'isSniffedStream': True,
                    'sniffedStreamKind': 'hls',
                },
                HOST_DIR,
                tmpdir,
            )
            self.assertEqual(cmd_hls[cmd_hls.index('--extractor-retries') + 1], '5')
            self.assertIn('extractor:exp=2:15', cmd_hls)
            self.assertEqual(cmd_hls[cmd_hls.index('--retries') + 1], '6')
            self.assertEqual(cmd_hls[cmd_hls.index('--fragment-retries') + 1], '6')
            self.assertIn('http:exp=2:15', cmd_hls)
            self.assertIn('fragment:exp=2:20', cmd_hls)

            cmd_ext, _ = media.build_download_command(
                {'url': 'https://vimeo.com/12345', 'format': 'mp4'},
                HOST_DIR,
                tmpdir,
            )
            self.assertEqual(cmd_ext[cmd_ext.index('--extractor-retries') + 1], '5')
            self.assertEqual(cmd_ext[cmd_ext.index('--retries') + 1], '8')
            self.assertEqual(cmd_ext[cmd_ext.index('--fragment-retries') + 1], '10')

            cmd_yt, _ = media.build_download_command(
                {'url': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'format': 'mp4'},
                HOST_DIR,
                tmpdir,
            )
            self.assertEqual(cmd_yt[cmd_yt.index('--extractor-retries') + 1], '5')
            self.assertEqual(cmd_yt[cmd_yt.index('--retries') + 1], '15')
            self.assertEqual(cmd_yt[cmd_yt.index('--fragment-retries') + 1], '20')
            self.assertIn('http:exp=1:15', cmd_yt)
            self.assertIn('fragment:exp=2:25', cmd_yt)

        parsed = media.parse_ytdlp_progress_line(
            '[download]   4.1% of ~ 582.46MiB at    3.14MiB/s ETA 02:39 (frag 19/463)'
        )
        self.assertEqual(parsed['frag_index'], 19)
        self.assertEqual(parsed['frag_total'], 463)
        self.assertEqual(parsed['speed'], '3.14MiB/s')
        self.assertEqual(parsed['eta'], '02:39')
        self.assertEqual(parsed['percentage'], round((19 / 463) * 100.0, 1))

        parsed_unstable_est = media.parse_ytdlp_progress_line(
            '[download]   0.1% of ~ 304.36MiB at  198.86KiB/s ETA Unknown (frag 10/100)'
        )
        self.assertEqual(parsed_unstable_est['frag_index'], 10)
        self.assertEqual(parsed_unstable_est['frag_total'], 100)
        self.assertEqual(parsed_unstable_est['percentage'], 10.0)
        self.assertEqual(parsed_unstable_est['eta'], '')

    def test_already_downloaded_ignores_partial_frag_files(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)
            resume_dir = os.path.join(out_dir, '.yt_frag_test')
            os.makedirs(resume_dir, exist_ok=True)
            part_frag = os.path.join(resume_dir, 'video.mp4.part-Frag11')
            with open(part_frag, 'wb') as f:
                f.write(b'fragdata')
            final_file = os.path.join(out_dir, 'video.mp4')

            class _ResumeSuccessProc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 77771
                    self._rc = 0

                def _lines(self):
                    yield f'[download] {part_frag} has already been downloaded\n'
                    yield '[download]   1.9% of ~ 559.06MiB at      0.00B/s ETA Unknown (frag 10/463)\n'
                    with open(final_file, 'wb') as out_f:
                        out_f.write(b'ok')
                    yield f'YTDWNLDR_FILEPATH:{final_file}\n'

                @property
                def stdout(self):
                    return self._lines()

                def poll(self):
                    return self._rc

                def wait(self):
                    return self._rc

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            msgs = []
            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: _ResumeSuccessProc(cmd)
            downloader.protocol.send_message = msgs.append
            paths._record_downloaded_paths = lambda _p: None
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            downloader.protocol.pause_event.clear()
            try:
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'resumeTempDir': resume_dir,
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(msgs[-1].get('status'), 'success')
                self.assertEqual(msgs[-1].get('filepath'), final_file)

                # On stop cleanup, .part-Frag11 must still be deleted rather than treated as finished
                os.makedirs(resume_dir, exist_ok=True)
                with open(part_frag, 'wb') as f:
                    f.write(b'fragdata')

                class _ResumeStopProc:
                    def __init__(self, cmd):
                        self.cmd = list(cmd)
                        self.pid = 77772
                        self._rc = 1

                    def _lines(self):
                        yield f'[download] {part_frag} has already been downloaded\n'
                        downloader.protocol.stop_event.set()
                        yield '[download]   2.0% of ~ 500.00MiB at      0.00B/s ETA Unknown (frag 11/463)\n'

                    @property
                    def stdout(self):
                        return self._lines()

                    def poll(self):
                        return self._rc

                    def wait(self):
                        return self._rc

                downloader.subprocess.Popen = lambda cmd, **kwargs: _ResumeStopProc(cmd)
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'resumeTempDir': resume_dir,
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertFalse(os.path.exists(part_frag))
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec
                downloader.protocol.stop_event.clear()

    def test_proactive_impersonate_on_502_downshift_and_at_1x(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)
            final_file = os.path.join(out_dir, 'video.mp4')

            fake_clock = [100.0]
            seen_cmds_auto = []
            msgs_auto = []

            class _Auto502Proc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 88881
                    seen_cmds_auto.append(self.cmd)
                    self._rc = 0 if '--impersonate' in self.cmd else 1

                def _lines(self):
                    if '--impersonate' not in self.cmd:
                        for i in range(4):
                            fake_clock[0] += 1.0
                            yield f'[download] Got error: HTTP Error 502: Bad Gateway. Retrying ({i + 1}/6)...\n'
                    else:
                        with open(final_file, 'wb') as out_f:
                            out_f.write(b'ok')
                        yield f'YTDWNLDR_FILEPATH:{final_file}\n'

                @property
                def stdout(self):
                    return self._lines()

                def poll(self):
                    return self._rc

                def wait(self):
                    return self._rc

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            orig_mono = downloader.time.monotonic
            orig_aria = media.detect_aria2c
            orig_imp = media.detect_impersonate_support
            orig_cd = downloader.DOWNSHIFT_COOLDOWN_SECONDS
            orig_sleep_cd = downloader._sleep_cooldown
            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: _Auto502Proc(cmd)
            downloader.protocol.send_message = msgs_auto.append
            paths._record_downloaded_paths = lambda _p: None
            downloader.time.monotonic = lambda: fake_clock[0]
            media.detect_aria2c = lambda _bp: None
            media.detect_impersonate_support = lambda _bp: True
            downloader.DOWNSHIFT_COOLDOWN_SECONDS = 0
            downloader._sleep_cooldown = lambda *_a, **_kw: None
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            downloader.protocol.pause_event.clear()
            try:
                # Case A: auto mode 8x -> 4x engages --impersonate chrome + emits domainHint
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(seen_cmds_auto), 2)
                self.assertEqual(seen_cmds_auto[1][seen_cmds_auto[1].index('--concurrent-fragments') + 1], '4')
                self.assertIn('--impersonate', seen_cmds_auto[1])
                self.assertEqual(seen_cmds_auto[1][seen_cmds_auto[1].index('--impersonate') + 1], 'chrome')
                self.assertEqual(msgs_auto[-1].get('status'), 'success')
                hints = [m.get('domainHint') for m in msgs_auto if isinstance(m.get('domainHint'), dict)]
                self.assertTrue(any(h.get('impersonate') is True and h.get('maxSpeed') == 4 for h in hints))

                # Case B: manual 1x hitting 502 burst proactively restarts with --impersonate chrome
                seen_cmds_1x = []
                msgs_1x = []
                fake_clock[0] = 500.0

                class _OneX502Proc:
                    def __init__(self, cmd):
                        self.cmd = list(cmd)
                        self.pid = 88882
                        seen_cmds_1x.append(self.cmd)
                        self._rc = 0 if '--impersonate' in self.cmd else 1

                    def _lines(self):
                        if '--impersonate' not in self.cmd:
                            for i in range(4):
                                fake_clock[0] += 1.0
                                yield f'[download] Got error: HTTP Error 502: Bad Gateway. Retrying ({i + 1}/6)...\n'
                        else:
                            with open(final_file, 'wb') as out_f:
                                out_f.write(b'ok')
                            yield f'YTDWNLDR_FILEPATH:{final_file}\n'

                    @property
                    def stdout(self):
                        return self._lines()

                    def poll(self):
                        return self._rc

                    def wait(self):
                        return self._rc

                downloader.subprocess.Popen = lambda cmd, **kwargs: _OneX502Proc(cmd)
                downloader.protocol.send_message = msgs_1x.append
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 1,
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(seen_cmds_1x), 2)
                self.assertIn('--impersonate', seen_cmds_1x[1])
                self.assertEqual(seen_cmds_1x[1][seen_cmds_1x[1].index('--impersonate') + 1], 'chrome')
                self.assertEqual(msgs_1x[-1].get('status'), 'success')
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec
                downloader.time.monotonic = orig_mono
                media.detect_aria2c = orig_aria
                media.detect_impersonate_support = orig_imp
                downloader.DOWNSHIFT_COOLDOWN_SECONDS = orig_cd
                downloader._sleep_cooldown = orig_sleep_cd

    def test_single_dead_fragment_and_skip_storm_recovery(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_base = os.path.join(tmpdir, 'host')
            os.makedirs(fake_base, exist_ok=True)
            with open(os.path.join(fake_base, 'yt-dlp.exe'), 'wb') as f:
                f.write(b'MZ')
            out_dir = os.path.join(tmpdir, 'out')
            os.makedirs(out_dir, exist_ok=True)
            final_file = os.path.join(out_dir, 'video.mp4')

            fake_clock = [100.0]
            seen_cmds_a = []
            msgs_a = []

            class _HealthyProgressDecayProc:
                def __init__(self, cmd):
                    self.cmd = list(cmd)
                    self.pid = 99991
                    seen_cmds_a.append(self.cmd)
                    self._rc = 0

                def _lines(self):
                    for i in range(2):
                        fake_clock[0] += 1.0
                        yield f'[download] Got error: HTTP Error 502: Bad Gateway. Retrying ({i + 1}/6)...\n'
                    for frag_idx in (21, 22, 23):
                        fake_clock[0] += 1.0
                        yield f'[download]  {frag_idx}.0% of ~ 100.00MiB at    2.50MiB/s ETA 00:30 (frag {frag_idx}/100)\n'
                    for i in range(2):
                        fake_clock[0] += 1.0
                        yield f'[download] Got error: HTTP Error 502: Bad Gateway. Retrying ({i + 3}/6)...\n'
                    with open(final_file, 'wb') as out_f:
                        out_f.write(b'ok')
                    yield f'YTDWNLDR_FILEPATH:{final_file}\n'

                @property
                def stdout(self):
                    return self._lines()

                def poll(self):
                    return self._rc

                def wait(self):
                    return self._rc

            orig_get_base = paths.get_base_path
            orig_popen = downloader.subprocess.Popen
            orig_send = downloader.protocol.send_message
            orig_rec = paths._record_downloaded_paths
            orig_mono = downloader.time.monotonic
            orig_aria = media.detect_aria2c
            orig_imp = media.detect_impersonate_support
            orig_cd = downloader.DOWNSHIFT_COOLDOWN_SECONDS
            orig_sleep_cd = downloader._sleep_cooldown
            paths.get_base_path = lambda: fake_base
            downloader.subprocess.Popen = lambda cmd, **kwargs: _HealthyProgressDecayProc(cmd)
            downloader.protocol.send_message = msgs_a.append
            paths._record_downloaded_paths = lambda _p: None
            downloader.time.monotonic = lambda: fake_clock[0]
            media.detect_aria2c = lambda _bp: None
            media.detect_impersonate_support = lambda _bp: False
            downloader.DOWNSHIFT_COOLDOWN_SECONDS = 4.0
            cooldown_calls = []
            downloader._sleep_cooldown = lambda sec, *_a, **_kw: cooldown_calls.append(sec)
            downloader.protocol.stop_event.clear()
            downloader.protocol.save_stop_event.clear()
            downloader.protocol.pause_event.clear()
            try:
                # Case A: advancing fragments decay throttle timestamps so 1 dead frag does not downshift 4x
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 'auto',
                        'domainProfile': {'maxSpeed': 4},
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(seen_cmds_a), 1)
                self.assertEqual(cooldown_calls, [])
                self.assertEqual(msgs_a[-1].get('status'), 'success')

                # Case B: manual 1x with detect_impersonate_support=False recovers on 3-skip storm
                seen_cmds_b = []
                msgs_b = []
                cooldown_calls.clear()
                fake_clock[0] = 500.0

                class _SkipStormProc:
                    def __init__(self, cmd):
                        self.cmd = list(cmd)
                        self.pid = 99992
                        self.attempt = len(seen_cmds_b) + 1
                        seen_cmds_b.append(self.cmd)
                        self._rc = 1 if self.attempt == 1 else 0

                    def _lines(self):
                        if self.attempt == 1:
                            fake_clock[0] += 1.0
                            yield '[download] Got error: HTTP Error 502: Bad Gateway. Retrying (1/6)...\n'
                            for frag in (20, 21, 22):
                                fake_clock[0] += 1.0
                                yield f'[download] Skipping fragment {frag} ...\n'
                        else:
                            with open(final_file, 'wb') as out_f:
                                out_f.write(b'ok')
                            yield f'YTDWNLDR_FILEPATH:{final_file}\n'

                    @property
                    def stdout(self):
                        return self._lines()

                    def poll(self):
                        return self._rc

                    def wait(self):
                        return self._rc

                downloader.subprocess.Popen = lambda cmd, **kwargs: _SkipStormProc(cmd)
                downloader.protocol.send_message = msgs_b.append
                downloader.do_download(
                    {
                        'url': 'https://cdn.example.com/hls/master.m3u8',
                        'format': 'mp4',
                        'concurrentFragments': 1,
                        'isSniffedStream': True,
                        'sniffedStreamKind': 'hls',
                    },
                    output_dir=out_dir,
                )
                self.assertEqual(len(seen_cmds_b), 2)
                self.assertEqual(cooldown_calls, [downloader.SKIP_STORM_COOLDOWN_SECONDS])
                self.assertEqual(msgs_b[-1].get('status'), 'success')
                self.assertIn('(3 fragments skipped by server)', msgs_b[-1].get('message', ''))
            finally:
                paths.get_base_path = orig_get_base
                downloader.subprocess.Popen = orig_popen
                downloader.protocol.send_message = orig_send
                paths._record_downloaded_paths = orig_rec
                downloader.time.monotonic = orig_mono
                media.detect_aria2c = orig_aria
                media.detect_impersonate_support = orig_imp
                downloader.DOWNSHIFT_COOLDOWN_SECONDS = orig_cd
                downloader._sleep_cooldown = orig_sleep_cd


class TestRangeProxy(unittest.TestCase):
    def setUp(self):
        _RangeMockHandler.ignore_range = False
        _RangeMockHandler.content_type = 'video/mp4'
        _RangeMockHandler.fail_429_count = 0
        self.server = _ThreadedTestServer(('127.0.0.1', 0), _RangeMockHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        _RangeMockHandler.retry_after_header = None
        _RangeMockHandler.stall_first_offset = None
        _RangeMockHandler.stall_done = False
        _RangeMockHandler.recorded_ranges = []
        self.server.shutdown()
        self.server.server_close()

    def test_valid_chunked_range_proxy_streaming(self):
        url = f'http://127.0.0.1:{self.port}/media.mp4'
        expected = _RangeMockHandler.payload
        streams = [{'url': url, 'filesize': len(expected), 'http_headers': {}}]

        # Direct _fetch_chunk_bytes over _KeepAliveConnectionPool
        pool = proxy._KeepAliveConnectionPool(timeout=5)
        try:
            part1 = proxy._fetch_chunk_bytes(streams[0], 0, 19999, conn_pool=pool)
            part2 = proxy._fetch_chunk_bytes(streams[0], 20000, len(expected) - 1, conn_pool=pool)
            self.assertEqual(part1 + part2, expected)
        finally:
            pool.close_all()

        # Full ChunkedRangeProxy HTTP round-trip with per-instance token enforcement
        rp = proxy.ChunkedRangeProxy(streams)
        rp.start()
        try:
            req = urllib.request.Request(rp.stream_url(0), headers={'Range': 'bytes=100-4099'})
            with urllib.request.urlopen(req, timeout=5) as resp:
                self.assertEqual(resp.status, 206)
                got = resp.read()
                self.assertEqual(got, expected[100:4100])

            for bad_path in ('/0', '/wrongtoken/0'):
                bad_req = urllib.request.Request(f'http://127.0.0.1:{rp.port}{bad_path}')
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(bad_req, timeout=5)
                self.assertEqual(ctx.exception.code, 404)
                ctx.exception.close()
        finally:
            rp.stop()

    def test_rejects_http_200_on_nonzero_range_offset(self):
        _RangeMockHandler.ignore_range = True
        url = f'http://127.0.0.1:{self.port}/media.mp4'
        stream_info = {'url': url, 'filesize': len(_RangeMockHandler.payload), 'http_headers': {}}

        with self.assertRaises(urllib.error.URLError):
            proxy._open_upstream_range(stream_info, 1024, 2047)

        pool = proxy._KeepAliveConnectionPool(timeout=5)
        try:
            with self.assertRaises(urllib.error.URLError):
                pool.request_range(url, {}, 1024, 2047)
            with self.assertRaises(urllib.error.URLError):
                proxy._fetch_chunk_bytes(stream_info, 1024, 2047, conn_pool=pool)
        finally:
            pool.close_all()

    def test_fast_parallel_direct_download_and_fallbacks(self):
        large_payload = b'ABCDEFGHIJKLMNOP' * (320 * 1024)  # 5 MiB deterministic payload
        orig_payload = _RangeMockHandler.payload
        _RangeMockHandler.payload = large_payload
        orig_send = proxy.protocol.send_message
        orig_detect_aria = media.detect_aria2c
        proxy.protocol.send_message = lambda _msg: None
        media.detect_aria2c = lambda _bp: None
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                url = f'http://127.0.0.1:{self.port}/sample_video.mp4'
                msg = {
                    'url': url,
                    'format': 'mp4',
                    'isSniffedStream': True,
                    'sniffedStreamKind': 'video',
                    'concurrentFragments': 4,
                    'suggestedTitle': 'Test Direct MP4',
                }
                _, meta = media.build_download_command(msg, HOST_DIR, tmpdir)
                handled = proxy.try_fast_parallel_direct_download(msg, meta, HOST_DIR, tmpdir)
                self.assertTrue(handled)
                expected_file = os.path.join(tmpdir, 'Test Direct MP4.mp4')
                self.assertTrue(os.path.isfile(expected_file))
                with open(expected_file, 'rb') as f:
                    self.assertEqual(f.read(), large_payload)

                # Still handles direct video even when aria2c_path and cookie_file_path are set
                meta_with_aria_cookies = dict(meta)
                meta_with_aria_cookies['aria2c_path'] = r'C:\tools\aria2c.exe'
                meta_with_aria_cookies['cookie_file_path'] = r'C:\temp\cookies.txt'
                handled_with_aria = proxy.try_fast_parallel_direct_download(msg, meta_with_aria_cookies, HOST_DIR, tmpdir)
                self.assertTrue(handled_with_aria)

                # Ignores Range (200 OK) -> falls back cleanly (returns False)
                _RangeMockHandler.ignore_range = True
                handled_200 = proxy.try_fast_parallel_direct_download(msg, meta, HOST_DIR, tmpdir)
                self.assertFalse(handled_200)

                # text/html response on 206 -> falls back cleanly (returns False)
                _RangeMockHandler.ignore_range = False
                _RangeMockHandler.content_type = 'text/html'
                handled_html = proxy.try_fast_parallel_direct_download(msg, meta, HOST_DIR, tmpdir)
                self.assertFalse(handled_html)

                # Live mid-download downshift when server returns HTTP 429 in auto mode
                _RangeMockHandler.content_type = 'video/mp4'
                _RangeMockHandler.fail_429_count = 2
                downshift_msgs = []
                proxy.protocol.send_message = downshift_msgs.append
                auto_msg = {
                    'url': url,
                    'format': 'mp4',
                    'isSniffedStream': True,
                    'sniffedStreamKind': 'video',
                    'concurrentFragments': 'auto',
                    'suggestedTitle': 'Test Auto Downshift MP4',
                }
                _, auto_meta = media.build_download_command(auto_msg, HOST_DIR, tmpdir)
                handled_auto = proxy.try_fast_parallel_direct_download(auto_msg, auto_meta, HOST_DIR, tmpdir)
                self.assertTrue(handled_auto)
                expected_auto_file = os.path.join(tmpdir, 'Test Auto Downshift MP4.mp4')
                self.assertTrue(os.path.isfile(expected_auto_file))
                with open(expected_auto_file, 'rb') as f:
                    self.assertEqual(f.read(), large_payload)
                self.assertTrue(any('downshifting to' in str(m.get('message', '')).lower() for m in downshift_msgs))
        finally:
            _RangeMockHandler.payload = orig_payload
            _RangeMockHandler.ignore_range = False
            _RangeMockHandler.content_type = 'video/mp4'
            _RangeMockHandler.fail_429_count = 0
            proxy.protocol.send_message = orig_send
            media.detect_aria2c = orig_detect_aria

    def test_fetch_chunk_stall_watchdog_and_retry_after(self):
        url = f'http://127.0.0.1:{self.port}/stalled.mp4'
        expected = _RangeMockHandler.payload
        stream_info = {'url': url, 'filesize': len(expected), 'http_headers': {}}
        throttle_reasons = []
        _RangeMockHandler.stall_first_offset = 0
        _RangeMockHandler.stall_done = False
        _RangeMockHandler.fail_429_count = 0
        _RangeMockHandler.retry_after_header = 0
        pool = proxy._KeepAliveConnectionPool(timeout=5)
        try:
            got = proxy._fetch_chunk_bytes(
                stream_info,
                0,
                len(expected) - 1,
                conn_pool=pool,
                on_throttle=throttle_reasons.append,
                stall_min_bps=50 * 1024,
                stall_window_sec=0.2,
                retry_base_delay=0.1,
            )
            self.assertEqual(got, expected)
            self.assertIn('stalled connection', throttle_reasons)

            # Retry-After on HTTP 429 succeeds cleanly on retry
            _RangeMockHandler.fail_429_count = 1
            got2 = proxy._fetch_chunk_bytes(
                stream_info,
                1024,
                4095,
                conn_pool=pool,
                on_throttle=throttle_reasons.append,
                retry_base_delay=0.1,
            )
            self.assertEqual(got2, expected[1024:4096])
            self.assertIn('HTTP 429', throttle_reasons)
        finally:
            pool.close_all()

    def test_parallel_direct_download_pause_and_resume(self):
        large_payload = b'ZYXWVUTSRQPONMLK' * (320 * 1024)  # 5 MiB deterministic payload
        orig_payload = _RangeMockHandler.payload
        _RangeMockHandler.payload = large_payload
        orig_send = proxy.protocol.send_message
        orig_rec = paths._record_downloaded_paths
        proxy.protocol.pause_event.clear()
        proxy.protocol.stop_event.clear()
        paths._record_downloaded_paths = lambda _p: None
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                job_temp = tempfile.mkdtemp(prefix='.yt_', dir=tmpdir)
                url = f'http://127.0.0.1:{self.port}/resumable_video.mp4'
                msg = {
                    'url': url,
                    'format': 'mp4',
                    'isSniffedStream': True,
                    'sniffedStreamKind': 'video',
                    'concurrentFragments': 2,
                    'suggestedTitle': 'Resumable MP4',
                }
                _, meta = media.build_download_command(msg, HOST_DIR, tmpdir, temp_dir=job_temp)

                pause_msgs = []

                def _pause_on_first_chunk(m):
                    pause_msgs.append(m)
                    if m.get('status') == 'progress' and (m.get('percentage') or 0) > 0:
                        proxy.protocol.pause_event.set()

                proxy.protocol.send_message = _pause_on_first_chunk
                handled_pause = proxy.try_fast_parallel_direct_download(msg, meta, HOST_DIR, tmpdir)
                self.assertTrue(handled_pause)
                self.assertEqual(pause_msgs[-1].get('status'), 'paused')
                self.assertEqual(pause_msgs[-1].get('tempDir'), job_temp)
                meta_file = os.path.join(job_temp, 'direct.ytpart.meta.json')
                part_file = os.path.join(job_temp, 'direct.ytpart')
                self.assertTrue(os.path.isfile(meta_file))
                self.assertTrue(os.path.isfile(part_file))

                with open(meta_file, 'r', encoding='utf-8') as f:
                    saved_meta = json.load(f)
                already_done = sum(e - s + 1 for s, e in saved_meta.get('completed_ranges', []))
                self.assertGreater(already_done, 0)
                self.assertLess(already_done, len(large_payload))

                # Resume from preserved temp dir and verify only missing ranges are fetched
                proxy.protocol.pause_event.clear()
                _RangeMockHandler.recorded_ranges = []
                resume_msgs = []
                proxy.protocol.send_message = resume_msgs.append
                _, resume_meta = media.build_download_command(msg, HOST_DIR, tmpdir, temp_dir=job_temp)
                handled_resume = proxy.try_fast_parallel_direct_download(msg, resume_meta, HOST_DIR, tmpdir)
                self.assertTrue(handled_resume)
                self.assertEqual(resume_msgs[-1].get('status'), 'success')
                final_fp = os.path.join(tmpdir, 'Resumable MP4.mp4')
                self.assertTrue(os.path.isfile(final_fp))
                with open(final_fp, 'rb') as f:
                    self.assertEqual(f.read(), large_payload)
                # Metadata file should be cleaned up on completion
                self.assertFalse(os.path.exists(meta_file))
                # Chunks can finish out of order, so check that nothing already completed is fetched again
                for req_start, req_end in _RangeMockHandler.recorded_ranges:
                    if req_start == 0:
                        continue  # Initial probe
                    for done_start, done_end in saved_meta['completed_ranges']:
                        self.assertFalse(
                            req_start <= done_end and done_start <= req_end,
                            f'Re-fetched {req_start}-{req_end}, already had {done_start}-{done_end}',
                        )
        finally:
            _RangeMockHandler.payload = orig_payload
            proxy.protocol.pause_event.clear()
            proxy.protocol.stop_event.clear()
            proxy.protocol.send_message = orig_send
            paths._record_downloaded_paths = orig_rec

    def test_subtitle_embed_and_lang_expansion(self):
        self.assertEqual(media.build_subtitle_langs_arg('tr-wWErvev6RUY'), 'tr-wWErvev6RUY,-live_chat')
        self.assertEqual(media.build_subtitle_langs_arg('tr'), 'tr,tr-.*,-live_chat')

        with tempfile.TemporaryDirectory() as tmpdir:
            job_tmp = os.path.join(tmpdir, '.yt_test')
            os.makedirs(job_tmp, exist_ok=True)

            cmd_embed, _ = media.build_download_command(
                {
                    'url': 'https://www.youtube.com/watch?v=gsZauX8gwxo',
                    'format': 'mp4',
                    'includeSubtitles': True,
                    'embedSubtitles': True,
                    'subtitleLangs': 'tr-wWErvev6RUY',
                },
                HOST_DIR,
                tmpdir,
                temp_dir=job_tmp,
            )
            self.assertIn('--embed-subs', cmd_embed)
            self.assertIn('--write-subs', cmd_embed)
            self.assertIn('--write-auto-subs', cmd_embed)
            self.assertEqual(cmd_embed[cmd_embed.index('--sub-langs') + 1], 'tr-wWErvev6RUY,-live_chat')
            self.assertIn(f'subtitle:{job_tmp}', cmd_embed)

            cmd_ext, _ = media.build_download_command(
                {
                    'url': 'https://www.youtube.com/watch?v=gsZauX8gwxo',
                    'format': 'mp4',
                    'includeSubtitles': True,
                    'embedSubtitles': False,
                    'subtitleLangs': 'tr-wWErvev6RUY',
                },
                HOST_DIR,
                tmpdir,
                temp_dir=job_tmp,
            )
            self.assertNotIn('--embed-subs', cmd_ext)
            self.assertIn('--write-subs', cmd_ext)
            self.assertIn('--write-auto-subs', cmd_ext)
            self.assertNotIn(f'subtitle:{job_tmp}', cmd_ext)

    def test_subtitle_display_name_cleanup(self):
        self.assertEqual(actions._clean_subtitle_display_name('Turkish - Turkish'), 'Turkish')
        self.assertEqual(actions._clean_subtitle_display_name('English - en'), 'English')
        self.assertEqual(
            actions._clean_subtitle_display_name('German (Germany) - German (Germany)'),
            'German (Germany)',
        )
        self.assertEqual(actions._clean_subtitle_display_name('Indonesian - Indonesian [id]'), 'Indonesian')
        self.assertEqual(actions._clean_subtitle_display_name('French (Canada)'), 'French (Canada)')

    def test_handle_check_ytdlp_update(self):
        sent = []
        orig_send = actions.protocol.send_message
        orig_isfile = actions.os.path.isfile
        orig_probe = actions._probe_tool_version
        orig_latest = actions._get_latest_ytdlp_version
        actions.protocol.send_message = sent.append
        actions.os.path.isfile = lambda p: str(p).lower().endswith('yt-dlp.exe')
        try:
            actions._probe_tool_version = lambda *_args, **_kwargs: '2026.03.01'
            actions._get_latest_ytdlp_version = lambda: '2026.04.01'
            actions.handle_check_ytdlp_update()
            self.assertEqual(
                sent[-1],
                {
                    'status': 'success',
                    'missing': False,
                    'installedVersion': '2026.03.01',
                    'latestVersion': '2026.04.01',
                    'updateAvailable': True,
                },
            )

            actions._probe_tool_version = lambda *_args, **_kwargs: '2026.04.01'
            actions._get_latest_ytdlp_version = lambda: '2026.04.01'
            actions.handle_check_ytdlp_update()
            self.assertFalse(sent[-1]['updateAvailable'])

            actions._probe_tool_version = lambda *_args, **_kwargs: '2026.05.01'
            actions.handle_check_ytdlp_update()
            self.assertFalse(sent[-1]['updateAvailable'])
        finally:
            actions.protocol.send_message = orig_send
            actions.os.path.isfile = orig_isfile
            actions._probe_tool_version = orig_probe
            actions._get_latest_ytdlp_version = orig_latest

    def test_instagram_story_plugin_html_parsers(self):
        import importlib.util

        plugin_path = os.path.join(
            HOST_DIR,
            'yt-dlp-plugins',
            'webdwnldr_ig_story',
            'yt_dlp_plugins',
            'extractor',
            'instagram_story.py',
        )
        self.assertTrue(os.path.isfile(plugin_path))
        spec = importlib.util.spec_from_file_location('webdwnldr_ig_story_test', plugin_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # extract_fb_dtsg_from_html across all three formats
        self.assertEqual(
            mod.extract_fb_dtsg_from_html('{"dtsg":{"token":"NAc123:45:67"}}'),
            'NAc123:45:67',
        )
        self.assertEqual(
            mod.extract_fb_dtsg_from_html('["DTSGInitialData",[],{"token":"NAc_init_tok"}]'),
            'NAc_init_tok',
        )
        self.assertEqual(
            mod.extract_fb_dtsg_from_html('{"f":"NAc_f_tok:12:345"}'),
            'NAc_f_tok:12:345',
        )

        # extract_user_id_from_html avoids viewer session user appearing earlier in HTML
        viewer_first_html = (
            '<script type="application/json" data-sjs>'
            '{"viewer":{"user":{"id":"111111111","username":"logged_in_viewer"}},'
            '"require":[["RelayPrefetchedStreamCache",[],{"__bbox":{"result":{"data":'
            '{"xdt_api__v1__feed__reels_media":{"reels_media":[{"id":"987654321",'
            '"user":{"pk":"987654321","username":"target_creator","full_name":"Target Creator"},'
            '"items":[{"pk":"4040037897416550214","video_versions":[{"url":"https://cdn.example.com/s.mp4"}]}]}]}}'
            '}}}]]}'
            '</script>'
        )
        self.assertEqual(
            mod.extract_user_id_from_html(viewer_first_html, username='target_creator'),
            '987654321',
        )
        self.assertEqual(
            mod.extract_user_id_from_html('{"reel_ids_arr":["555666777"]}', username='anyone'),
            '555666777',
        )
        self.assertEqual(
            mod.extract_user_id_from_html('{"profile_id":"222333444"}'),
            '222333444',
        )

        # extract_reels_from_html + select_matching_reel for xdt_api__v1__feed__reels_media
        reels = mod.extract_reels_from_html(viewer_first_html)
        self.assertEqual(len(reels), 1)
        matched = mod.select_matching_reel(
            reels,
            user_id='987654321',
            story_id='4040037897416550214',
            username='target_creator',
        )
        self.assertIsNotNone(matched)
        self.assertEqual(matched['id'], '987654321')

        # extract_reels_from_html + select_matching_reel for xdt_api__v1__feed__reels_media__connection
        highlight_html = (
            '<script type="application/json" data-sjs>'
            '{"data":{"xdt_api__v1__feed__reels_media__connection":{"edges":['
            '{"node":{"id":"highlight:18090946048123978","title":"Trips","items":[{"pk":"9001"}]}}'
            ']}}}'
            '</script>'
        )
        hl_reels = mod.extract_reels_from_html(highlight_html)
        self.assertEqual(len(hl_reels), 1)
        hl_match = mod.select_matching_reel(hl_reels, story_id='18090946048123978', username='highlights')
        self.assertIsNotNone(hl_match)
        self.assertEqual(hl_match['title'], 'Trips')

        bare_hl_html = highlight_html.replace('highlight:18090946048123978', '18090946048123978')
        bare_hl_reels = mod.extract_reels_from_html(bare_hl_html)
        bare_match = mod.select_matching_reel(bare_hl_reels, story_id='18090946048123978', username='highlights')
        self.assertIsNotNone(bare_match)
        self.assertEqual(bare_match['id'], '18090946048123978')

    def test_permanent_error_markers_include_login_and_photo_story(self):
        self.assertTrue(media.is_permanent_ytdlp_error(['[instagram:story] 404: You need to log in to access this content.']))
        self.assertTrue(media.is_permanent_ytdlp_error(['This Instagram story is a photo (no video stream available)']))
        self.assertTrue(media.is_permanent_ytdlp_error(['No video stories found in this reel (only photos)']))
        self.assertTrue(media.is_permanent_ytdlp_error(['[Instagram] audio: Video info extraction failed: HTTP Error 400: Bad Request']))
        self.assertFalse(media.is_permanent_ytdlp_error(['HTTP Error 429: Too Many Requests']))
        self.assertFalse(media.is_permanent_ytdlp_error(['HTTP Error 502: Bad Gateway']))

    def test_ytdlp_loads_webdwnldr_instagram_story_plugin(self):
        yt_dlp_exe = os.path.join(HOST_DIR, 'yt-dlp.exe')
        if not os.path.isfile(yt_dlp_exe):
            self.skipTest('yt-dlp.exe required to verify plugin discovery')

        res = subprocess.run(
            [yt_dlp_exe, '-v', '--simulate', '--socket-timeout', '1', 'http://127.0.0.1:1/'],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=15,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        out = res.stdout or ''
        self.assertIn('webdwnldr_ig_story', out)
        self.assertIn('Extractor Plugins: webdwnldr (InstagramStoryIE)', out)
        self.assertNotIn('instagram_story.py', out)
        self.assertNotIn('Failed to load plugin', out)

    def test_handle_download_direct_media_single_carousel_and_validation(self):
        jpg_bytes = b'\xff\xd8\xff\xe0FAKEJPEGDATA'
        mp4_bytes = b'\x00\x00\x00\x18ftypmp42FAKEMP4DATA'

        class _DirectMediaHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                if self.path == '/pic':
                    self.send_response(200)
                    self.send_header('Content-Type', 'image/jpeg')
                    self.send_header('Content-Length', str(len(jpg_bytes)))
                    self.end_headers()
                    self.wfile.write(jpg_bytes)
                elif self.path == '/vid':
                    self.send_response(200)
                    self.send_header('Content-Type', 'video/mp4')
                    self.send_header('Content-Length', str(len(mp4_bytes)))
                    self.end_headers()
                    self.wfile.write(mp4_bytes)
                else:
                    self.send_response(404)
                    self.end_headers()

        srv = _ThreadedTestServer(('127.0.0.1', 0), _DirectMediaHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        with tempfile.TemporaryDirectory() as tmpdir:
            reg_file = os.path.join(tmpdir, 'recent_files.json')
            orig_get_reg = paths._get_recent_files_registry_path
            orig_send = actions.protocol.send_message
            messages = []
            paths._get_recent_files_registry_path = lambda: reg_file
            actions.protocol.send_message = messages.append
            try:
                # 1. Single image download + duplicate filename safety
                actions.handle_download_direct_media({
                    'downloadDir': tmpdir,
                    'items': [{'url': f'http://127.0.0.1:{port}/pic', 'filename': 'creator_ABC', 'kind': 'image'}],
                })
                resp1 = messages[-1]
                self.assertEqual(resp1['status'], 'success')
                self.assertEqual(resp1['count'], 1)
                p1 = resp1['filepaths'][0]
                self.assertTrue(p1.endswith('creator_ABC.jpg'))
                with open(p1, 'rb') as f:
                    self.assertEqual(f.read(), jpg_bytes)

                actions.handle_download_direct_media({
                    'downloadDir': tmpdir,
                    'items': [{'url': f'http://127.0.0.1:{port}/pic', 'filename': 'creator_ABC', 'kind': 'image'}],
                })
                resp1_dup = messages[-1]
                self.assertEqual(resp1_dup['status'], 'success')
                self.assertTrue(resp1_dup['filepaths'][0].endswith('creator_ABC (2).jpg'))

                # 2. Carousel batch download preserves order & detects Content-Type extensions
                actions.handle_download_direct_media({
                    'downloadDir': tmpdir,
                    'items': [
                        {'url': f'http://127.0.0.1:{port}/pic', 'filename': 'car_XYZ_1', 'kind': 'image'},
                        {'url': f'http://127.0.0.1:{port}/vid', 'filename': 'car_XYZ_2', 'kind': 'video'},
                    ],
                })
                resp2 = messages[-1]
                self.assertEqual(resp2['status'], 'success')
                self.assertEqual(resp2['count'], 2)
                self.assertTrue(resp2['filepaths'][0].endswith('car_XYZ_1.jpg'))
                self.assertTrue(resp2['filepaths'][1].endswith('car_XYZ_2.mp4'))
                with open(resp2['filepaths'][1], 'rb') as f:
                    self.assertEqual(f.read(), mp4_bytes)
                self.assertIn(os.path.normcase(os.path.realpath(resp2['filepaths'][1])), paths._load_recorded_paths())

                # 3. Rejects non-HTTP(S) URLs and verifies .gif is in SAFE_PLAY_EXTENSIONS
                self.assertIn('.gif', paths.SAFE_PLAY_EXTENSIONS)
                actions.handle_download_direct_media({
                    'downloadDir': tmpdir,
                    'items': [{'url': 'file:///C:/Windows/win.ini', 'filename': 'bad', 'kind': 'image'}],
                })
                resp3 = messages[-1]
                self.assertEqual(resp3['status'], 'error')
                self.assertIn('http://', resp3['message'])
            finally:
                paths._get_recent_files_registry_path = orig_get_reg
                actions.protocol.send_message = orig_send
                srv.shutdown()
                srv.server_close()


if __name__ == '__main__':
    unittest.main()
