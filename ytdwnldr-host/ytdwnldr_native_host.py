"""Thin native messaging entrypoint dispatching actions into host modules."""

import os
import sys
import threading

_HOST_DIR = os.path.dirname(os.path.abspath(__file__))
if _HOST_DIR not in sys.path:
    sys.path.insert(0, _HOST_DIR)

from host import actions, downloader, media, paths, protocol, proxy

# Backward-compatible re-exports for direct module imports
get_base_path = paths.get_base_path
parse_time_to_seconds = paths.parse_time_to_seconds
format_seconds_hms = paths.format_seconds_hms
format_crop_filename_suffix = paths.format_crop_filename_suffix
get_unique_filepath = paths.get_unique_filepath
finalize_part_file = paths.finalize_part_file
resolve_output_path = paths.resolve_output_path
_validate_action_filepath = paths._validate_action_filepath
_cleanup_stopped_download_artifacts = paths._cleanup_stopped_download_artifacts
_record_downloaded_paths = paths._record_downloaded_paths

get_format_string = media.get_format_string
build_subtitle_langs_arg = media.build_subtitle_langs_arg
_build_output_template = media._build_output_template
build_download_command = media.build_download_command
_handle_ffmpeg_line = media._handle_ffmpeg_line
_salvage_live_recording = media._salvage_live_recording

try_fast_chunked_crop = proxy.try_fast_chunked_crop
do_download = downloader.do_download
update_ytdlp = actions.update_ytdlp
save_screenshot = actions.save_screenshot
handle_play_file = actions.handle_play_file
handle_open_folder = actions.handle_open_folder
handle_health_check = actions.handle_health_check
handle_pick_folder = actions.handle_pick_folder
handle_inspect_formats = actions.handle_inspect_formats
handle_check_ytdlp_update = actions.handle_check_ytdlp_update
install_or_update_tool = actions.install_or_update_tool
handle_download_direct_media = actions.handle_download_direct_media

stop_event = protocol.stop_event
save_stop_event = protocol.save_stop_event
pause_event = protocol.pause_event
send_message = protocol.send_message
get_message = protocol.get_message


def _run_background_stale_cleanup():
    """Run stale temp/artifact cleanup asynchronously so short actions stay instant."""
    try:
        paths.cleanup_stale_temp_files()
        paths.cleanup_stale_download_artifacts()
    except Exception:
        pass


def main():
    cleanup_started = False
    try:
        while True:
            message = protocol.get_message()
            if message is None:
                with protocol.process_lock:
                    proc = protocol.download_process
                if proc is not None and proc.poll() is None:
                    protocol.stop_event.set()
                    protocol.terminate_process_tree(proc)
                if protocol.download_thread is not None and protocol.download_thread.is_alive():
                    protocol.download_thread.join(timeout=2)
                break

            action = message.get('action')

            if action == 'download':
                if not cleanup_started:
                    cleanup_started = True
                    threading.Thread(target=_run_background_stale_cleanup, daemon=True).start()
                if protocol.download_thread is not None and protocol.download_thread.is_alive():
                    protocol.send_message({'status': 'error', 'message': 'A download is already running'})
                    continue
                protocol.stop_event.clear()
                protocol.save_stop_event.clear()
                protocol.pause_event.clear()
                protocol.download_thread = threading.Thread(target=downloader.do_download, args=(message,), daemon=True)
                protocol.download_thread.start()

            elif action == 'pause_download':
                protocol.pause_event.set()
                with protocol.process_lock:
                    proc = protocol.download_process
                if proc is not None:
                    protocol.terminate_process_tree(proc)
                if protocol.download_thread is not None and protocol.download_thread.is_alive():
                    protocol.download_thread.join(timeout=5)
                else:
                    protocol.send_message({'status': 'paused', 'message': 'No active download to pause.'})
                break

            elif action == 'stop_download':
                protocol.stop_event.set()
                with protocol.process_lock:
                    proc = protocol.download_process
                if proc is not None:
                    protocol.terminate_process_tree(proc)
                if protocol.download_thread is not None and protocol.download_thread.is_alive():
                    protocol.download_thread.join(timeout=5)
                protocol.send_message({'status': 'stopped', 'message': 'Download stopped by user'})
                break

            elif action == 'stop_and_save':
                protocol.save_stop_event.set()
                with protocol.process_lock:
                    proc = protocol.download_process
                if proc is not None and proc.poll() is None:
                    protocol._graceful_stop_process(proc, wait_timeout=3.5)
                if protocol.download_thread is not None and protocol.download_thread.is_alive():
                    protocol.download_thread.join(timeout=65)
                else:
                    protocol.send_message({'status': 'stopped', 'message': 'No active recording to save.'})
                break

            elif action == 'update_ytdlp':
                actions.update_ytdlp()
                break

            elif action == 'check_ytdlp_update':
                actions.handle_check_ytdlp_update()
                break

            elif action == 'install_or_update_tool':
                actions.install_or_update_tool(message)
                break

            elif action == 'save_screenshot':
                actions.save_screenshot(message)
                break

            elif action == 'play_file':
                actions.handle_play_file(message)
                break

            elif action == 'open_folder':
                actions.handle_open_folder(message)
                break

            elif action == 'health_check':
                actions.handle_health_check()
                break

            elif action == 'pick_folder':
                actions.handle_pick_folder(message)
                break

            elif action == 'inspect_formats':
                actions.handle_inspect_formats(message)
                break

            elif action == 'cleanup_partial':
                actions.handle_cleanup_partial(message)
                break

            elif action == 'download_direct_media':
                actions.handle_download_direct_media(message)
                break

            else:
                protocol.send_message({'status': 'error', 'message': f'Unknown action: {action}'})
                break

    except Exception as e:
        protocol.send_message({'status': 'error', 'message': str(e)})


if __name__ == '__main__':
    main()
