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
try:
    import youtube  # noqa: E402  (YouTube links: ".yt" files, downloaded and played; same folder)
except ImportError:
    youtube = None
YOUTUBE_DIR = os.path.join(DATA_DIR, "youtube")
YT_CACHE = None
DISPLAY_JSON = os.path.join(DATA_DIR, "display.json")
# Per-image display time chosen on the website ({"<file name>": seconds}), saved by the cloud agent.
# durations.lua (same folder) reads it each time mpv opens a file, so it also holds on every loop.
DURATIONS_JSON = os.path.join(DATA_DIR, "durations.json")
DURATIONS_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "durations.lua")
# Freeze: {"file": "<media name>"} saved by the Pi's API (lan_upload.py, /lan-freeze) when the owner
# presses Freeze on the website. While it names a file that is on the Pi, the display shows ONLY that
# file: an image is held with no time limit (durations.lua), a video (or a YouTube link's downloaded
# video) plays on repeat. Unfreeze deletes the file and the playlist returns.
FREEZE_JSON = os.path.join(DATA_DIR, "freeze.json")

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
    links = []
    for name in sorted(os.listdir(MEDIA_DIR)):
        path = os.path.join(MEDIA_DIR, name)
        if not os.path.isfile(path):
            continue

        ext = os.path.splitext(name)[1].lower()
        if ext == ".yt" and YT_CACHE:
            # YouTube link: play its downloaded video in this file's place (skipped until downloaded)
            links.append(path)
            video = YT_CACHE.resolve(path)
            if video:
                files.append((name, video))
            continue
        if ext not in MEDIA_EXT:
            continue

        if ext not in VIDEO_EXT:
            files.append((name, path))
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
                files.append((name, path))
            else:
                log("Skipping unsupported video: " + name)

        except (OSError, subprocess.SubprocessError) as exc:
            log("Skipping unverified video: " + name)

    if YT_CACHE:
        YT_CACHE.prune(links)
    # playlist order = media file names (a YouTube video plays where its ".yt" file sorts)
    return [path for _, path in sorted(files)]


def read_freeze():
    """Name of the frozen media file, or None (no freeze, unreadable or bad name)."""
    try:
        with open(FREEZE_JSON) as fh:
            name = json.load(fh).get("file")
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name.startswith("."):
        return None
    if not os.path.isfile(os.path.join(MEDIA_DIR, name)):
        # The frozen image was deleted: forget the freeze, so a later upload with the same name
        # does not freeze the display again by surprise.
        try:
            os.remove(FREEZE_JSON)
            log(f"Frozen image {name} was deleted: freeze cleared")
        except OSError:
            pass
        return None
    return name


def choose_playlist(files, frozen):
    """(playlist, frozen name) to play: only the frozen file while it is on the Pi, else everything."""
    if frozen:
        path = os.path.join(MEDIA_DIR, frozen)
        if frozen.lower().endswith(".yt"):
            # YouTube link: its downloaded video is what is in the playlist (none until downloaded)
            path = YT_CACHE.resolve(path) if YT_CACHE else None
        if path and path in files:
            return [path], frozen
    return files, None


def load_playlist(files):
    write_playlist(files)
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
    if os.path.exists(DURATIONS_SCRIPT):
        cmd += [f"--script={DURATIONS_SCRIPT}",
                f"--script-opts=nsdurations-file={DURATIONS_JSON},nsdurations-freeze={FREEZE_JSON}"]
    else:
        log("durations.lua missing: every image uses the default display time (and Freeze cannot hold an image)")
    log("Starting mpv: " + " ".join(cmd))
    proc = subprocess.Popen(cmd)
    for _ in range(100):
        if os.path.exists(IPC_SOCKET):
            break
        time.sleep(0.1)
    return proc


def main():
    global YT_CACHE
    os.makedirs(MEDIA_DIR, exist_ok=True)
    os.makedirs(DATA_DIR, exist_ok=True)
    if youtube:
        YT_CACHE = youtube.Cache(YOUTUBE_DIR, log=log)
        log(f"YouTube links: yt-dlp {YT_CACHE.ytdlp or 'NOT INSTALLED'}, up to {YT_CACHE.max_height}p")
    else:
        log("youtube.py missing: YouTube links are not played")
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
        files, frozen = choose_playlist(scan_media(), read_freeze())
        # The frozen name is part of the state: unfreezing the only image must still reload it,
        # so durations.lua gives it back a normal display time.
        wanted_playlist = (files, frozen)
        if wanted_playlist != current:
            if frozen:
                log(f"Frozen: showing only {frozen}")
            elif current and current[1]:
                log("Unfrozen: back to the full playlist")
            current = wanted_playlist
            if files:
                load_playlist(files)
            else:
                log("No media found; showing black screen")
                mpv_command("stop")
        time.sleep(SCAN_INTERVAL)

    log(f"mpv exited with code {proc.returncode}")
    sys.exit(1)


if __name__ == "__main__":
    main()
