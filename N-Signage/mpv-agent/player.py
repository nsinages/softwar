#!/usr/bin/env python3
"""N Signage player: ONE persistent mpv process, playlist reloaded over IPC."""
import json
import os
import socket
import subprocess
import sys
import time

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA_DIR = os.path.join(BASE_DIR, "media")
DATA_DIR = os.path.join(BASE_DIR, "data")
PLAYLIST = os.path.join(DATA_DIR, "playlist.m3u")
IPC_SOCKET = os.path.join(DATA_DIR, "mpv.sock")

IMAGE_DURATION = os.environ.get("IMAGE_DURATION", "10")
SCAN_INTERVAL = 3
MEDIA_EXT = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp",
             ".mp4", ".mkv", ".mov", ".avi", ".webm"}

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import display_layout  # noqa: E402  (portrait/landscape fitting, same folder)
DISPLAY_JSON = os.path.join(DATA_DIR, "display.json")
# Per-image display time chosen on the website ({"<file name>": seconds}), saved by the cloud agent
DURATIONS_JSON = os.path.join(DATA_DIR, "durations.json")
DURATION_MIN, DURATION_MAX = 1, 3600

WAYLAND_DISPLAY = os.environ.get("WAYLAND_DISPLAY", "wayland-0")
XDG_RUNTIME_DIR = os.environ.get("XDG_RUNTIME_DIR", "/run/user/1000")


def log(msg):
    print(msg, flush=True)


def wait_for_wayland():
    wayland_socket = os.path.join(XDG_RUNTIME_DIR, WAYLAND_DISPLAY)
    while not os.path.exists(wayland_socket):
        log("Waiting for Wayland display...")
        time.sleep(0.2)
    log(f"Wayland ready: {wayland_socket}")


VIDEO_EXT = {".mp4", ".mkv", ".mov", ".avi", ".webm"}
CODEC_CACHE = {}

def scan_media():
    files = []
    for name in os.listdir(MEDIA_DIR):
        path = os.path.join(MEDIA_DIR, name)
        if not os.path.isfile(path):
            continue

        ext = os.path.splitext(name)[1].lower()
        if ext not in MEDIA_EXT:
            continue

        if ext not in VIDEO_EXT:
            files.append(path)
            continue

        try:
            st = os.stat(path)
            signature = (st.st_mtime_ns, st.st_size)
            cached = CODEC_CACHE.get(path)

            if cached and cached[0] == signature:
                playable = cached[1]
            else:
                result = subprocess.run(
                    [
                        "ffprobe", "-v", "error",
                        "-select_streams", "v:0",
                        "-show_entries", "stream=codec_name",
                        "-of", "default=noprint_wrappers=1:nokey=1",
                        path
                    ],
                    capture_output=True, text=True,
                    timeout=8, check=True
                )
                playable = result.stdout.strip().lower() == "h264"
                CODEC_CACHE[path] = (signature, playable)

            if playable:
                files.append(path)
            else:
                log("Skipping unsupported video: " + name)

        except (OSError, subprocess.SubprocessError) as exc:
            log("Skipping unverified video: " + name)

    return sorted(files)


def read_durations(path=None):
    """{file name: seconds} from durations.json; {} when missing, unreadable or invalid."""
    try:
        with open(path or DURATIONS_JSON) as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {name: secs for name, secs in raw.items()
            if isinstance(name, str) and isinstance(secs, int) and not isinstance(secs, bool)
            and DURATION_MIN <= secs <= DURATION_MAX}


def custom_durations(files, durations):
    """Only the images in this playlist that have their own time: {path: seconds}."""
    out = {}
    for path in files:
        secs = durations.get(os.path.basename(path))
        if secs is not None and os.path.splitext(path)[1].lower() not in VIDEO_EXT:
            out[path] = secs
    return out


def load_commands(files, custom):
    """mpv IPC commands that load the playlist; an image with its own time gets it as a per-file option."""
    cmds = []
    for i, path in enumerate(files):
        cmd = {"name": "loadfile", "url": path, "flags": "replace" if i == 0 else "append"}
        if path in custom:
            cmd["options"] = f"image-display-duration={custom[path]}"
        cmds.append(cmd)
    return cmds


def load_playlist(files, custom):
    write_playlist(files)
    if custom:
        ok = True
        for cmd in load_commands(files, custom):
            reply = mpv_send(cmd)
            if not reply or reply.get("error") != "success":
                log(f"mpv refused per-image time ({(reply or {}).get('error')}); using the default for all")
                ok = False
                break
        if ok:
            log(f"Loading playlist ({len(files)} items, {len(custom)} with their own display time)")
            return
    log(f"Loading playlist ({len(files)} items)")
    mpv_command("loadlist", PLAYLIST, "replace")


def write_playlist(files):
    tmp = PLAYLIST + ".tmp"
    with open(tmp, "w") as fh:
        fh.write("\n".join(files) + "\n")
    os.replace(tmp, PLAYLIST)


def mpv_command(*args):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(2)
            s.connect(IPC_SOCKET)
            s.sendall((json.dumps({"command": list(args)}) + "\n").encode())
            return s.recv(4096).decode(errors="replace")
    except OSError as e:
        log(f"IPC error: {e}")
        return None


def mpv_request(*args):
    """Send one IPC command and return its reply (mpv event lines are skipped)."""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(2)
            s.connect(IPC_SOCKET)
            s.sendall((json.dumps({"command": list(args), "request_id": 1}) + "\n").encode())
            buf = b""
            while True:
                chunk = s.recv(4096)
                if not chunk:
                    return None
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if msg.get("request_id") == 1:
                        return msg
    except OSError as e:
        log(f"IPC error: {e}")
        return None


def mpv_send(command):
    """Send one IPC command object (named arguments) and return its reply."""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(2)
            s.connect(IPC_SOCKET)
            s.sendall((json.dumps({"command": command, "request_id": 2}) + "\n").encode())
            buf = b""
            while True:
                chunk = s.recv(4096)
                if not chunk:
                    return None
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if msg.get("request_id") == 2:
                        return msg
    except OSError as e:
        log(f"IPC error: {e}")
        return None


def screen_size():
    w = (mpv_request("get_property", "osd-width") or {}).get("data")
    h = (mpv_request("get_property", "osd-height") or {}).get("data")
    return (w, h) if w and h else None


def apply_layout(orientation, size):
    """Horizontal: fit media upright. Vertical: rotate 270 degrees (or 90) to fill a TV mounted on its side. Live, no mpv restart."""
    for name, value in display_layout.mpv_properties(size[0], size[1], orientation).items():
        mpv_request("set_property", name, value)
    log(f"Display layout: {orientation} ({size[0]}x{size[1]})")


def start_mpv():
    if os.path.exists(IPC_SOCKET):
        os.remove(IPC_SOCKET)
    cmd = [
        "mpv",
        "--fs",
        "--vo=gpu,wlshm",          # GPU scales/rotates; wlshm only if the GPU is unavailable
        "--gpu-context=wayland",
        "--hwdec=no",
        "--idle=yes",
        "--force-window=yes",
        "--keep-open=no",
        "--loop-playlist=inf",
        f"--image-display-duration={IMAGE_DURATION}",
        "--background-color=#000000",
        "--osc=no",
        "--osd-level=0",
        "--no-terminal",
        "--cursor-autohide=always",
        "--really-quiet",
        # Start already turned the right way, so the first video is never shown unrotated.
        f"--video-rotate={display_layout.rotation(display_layout.read_orientation(DISPLAY_JSON))}",
        f"--input-ipc-server={IPC_SOCKET}",
    ]
    log("Starting mpv: " + " ".join(cmd))
    proc = subprocess.Popen(cmd)
    for _ in range(100):
        if os.path.exists(IPC_SOCKET):
            break
        time.sleep(0.1)
    return proc


def main():
    os.makedirs(MEDIA_DIR, exist_ok=True)
    os.makedirs(DATA_DIR, exist_ok=True)
    wait_for_wayland()

    proc = start_mpv()
    current = None
    layout = None
    while proc.poll() is None:
        size = screen_size()
        if size:
            wanted = (display_layout.read_orientation(DISPLAY_JSON), size)
            if wanted != layout:
                apply_layout(*wanted)
                layout = wanted
        files = scan_media()
        custom = custom_durations(files, read_durations())
        if (files, custom) != current:
            current = (files, custom)
            if files:
                load_playlist(files, custom)
            else:
                log("No media found; showing black screen")
                mpv_command("stop")
        time.sleep(SCAN_INTERVAL)

    log(f"mpv exited with code {proc.returncode}")
    sys.exit(1)


if __name__ == "__main__":
    main()
