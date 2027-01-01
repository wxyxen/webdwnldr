"""Native messaging wire protocol, shared locks/events, and subprocess lifecycle helpers."""

import ctypes
import json
import os
import struct
import subprocess
import sys
import threading

# Shared synchronization primitives and active download handle
send_lock = threading.Lock()
process_lock = threading.Lock()
stop_event = threading.Event()
save_stop_event = threading.Event()
pause_event = threading.Event()
download_process = None
download_thread = None

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001


def prevent_system_sleep():
    """Keep Windows awake (without blocking display sleep) while an active download runs."""
    if os.name != 'nt':
        return
    try:
        ctypes.windll.kernel32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
    except Exception:
        pass


def allow_system_sleep():
    """Restore normal Windows idle sleep behavior once downloads finish or stop."""
    if os.name != 'nt':
        return
    try:
        ctypes.windll.kernel32.SetThreadExecutionState(ES_CONTINUOUS)
    except Exception:
        pass


def get_message():
    """Read a native messaging frame from stdin and decode it, or return None on EOF."""
    raw_length = sys.stdin.buffer.read(4)
    if not raw_length or len(raw_length) < 4:
        return None
    message_length = struct.unpack('@I', raw_length)[0]
    if message_length == 0:
        return None
    raw_message = sys.stdin.buffer.read(message_length)
    if not raw_message or len(raw_message) < message_length:
        return None
    return json.loads(raw_message.decode('utf-8'))


def send_message(message_content):
    """Send a thread-safe native messaging frame to stdout."""
    encoded_content = json.dumps(message_content).encode('utf-8')
    encoded_length = struct.pack('@I', len(encoded_content))
    with send_lock:
        try:
            sys.stdout.buffer.write(encoded_length)
            sys.stdout.buffer.write(encoded_content)
            sys.stdout.buffer.flush()
        except (BrokenPipeError, OSError, ValueError):
            pass


def terminate_process_tree(proc):
    """Terminate a subprocess and all of its child processes (e.g., yt-dlp + ffmpeg)."""
    if proc is None or proc.poll() is not None:
        return

    if os.name == 'nt':
        try:
            subprocess.run(
                ['taskkill', '/F', '/T', '/PID', str(proc.pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW
            )
        except Exception:
            pass

    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=1)
        except Exception:
            pass

    if proc.poll() is None:
        try:
            proc.kill()
        except Exception:
            pass


def _graceful_stop_process(proc, wait_timeout=3.5):
    """Ask a running yt-dlp/ffmpeg process to flush and exit cleanly before force-killing."""
    if proc is None or proc.poll() is not None:
        return

    if getattr(proc, 'stdin', None) is not None:
        try:
            proc.stdin.write('q\n')
            proc.stdin.flush()
            proc.stdin.close()
        except Exception:
            pass

    try:
        proc.wait(timeout=wait_timeout)
    except subprocess.TimeoutExpired:
        terminate_process_tree(proc)
    except Exception:
        terminate_process_tree(proc)
