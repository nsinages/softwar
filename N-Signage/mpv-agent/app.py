"""N-Signage media API of the display (port 5000).

Uploads have no size limit: a file may be as large as the free space on the SD card. So nothing is
ever held in memory or in /tmp (a RAM disk on Raspberry Pi OS): every upload is written straight
into the media folder as a hidden ".upload_*.part" file and renamed when it is complete.

Three ways in, one way to save (store_upload):
  POST /api/upload            one multipart request
  POST /lan-part...           the same-Wi-Fi window sends a file in parts (lan_upload.py)
  POST /lan-ingest            loopback only: the remote-upload service hands over a finished file
"""
import json
import os
import re
import socket
import subprocess
import tempfile
import shutil
import getpass
from datetime import datetime, timezone

from flask import Flask, Request, jsonify, request, send_from_directory
from werkzeug.utils import secure_filename

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA_DIR = os.path.join(BASE_DIR, "media")

MEDIA_EXT = {
    ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp",
    ".mp4", ".mkv", ".mov", ".avi", ".webm",
    ".yt",  # YouTube link (youtube.py checks it; the player downloads and plays the video)
}
VIDEO_EXT = {".mp4", ".mkv", ".mov", ".avi", ".webm"}

RTC_TMP_DIR = os.path.join(BASE_DIR, "data", "rtc-tmp")   # finished files of the remote-upload service
RTC_PART_RX = re.compile(r"rtc-[0-9]+\.part")

STORAGE_MARGIN = 64 * 1024 * 1024     # always left free, so a full card never stops the display
MIN_CONVERSION_TIMEOUT = 3600         # seconds; long videos get CONVERSION_SPEED x their duration
CONVERSION_SPEED = 20


class DiskRequest(Request):
    """Receive uploaded files on the SD card, not in /tmp (RAM), so their size does not matter."""

    def _get_file_stream(self, total_content_length, content_type, filename=None, content_length=None):
        os.makedirs(MEDIA_DIR, exist_ok=True)
        return tempfile.NamedTemporaryFile("w+b", prefix=".upload_", suffix=".part", dir=MEDIA_DIR)


app = Flask(__name__)
app.request_class = DiskRequest
app.config["MAX_CONTENT_LENGTH"] = None   # no limit: free space is checked instead
STARTED = datetime.now(timezone.utc).isoformat()

def not_enough_space(size):
    """Would `size` more bytes leave the card (nearly) full?"""
    os.makedirs(MEDIA_DIR, exist_ok=True)
    return size + STORAGE_MARGIN > shutil.disk_usage(MEDIA_DIR).free


@app.before_request
def check_space():
    # before the body is read (and before youtube.py looks at the file)
    if request.method == "POST" and request.path in ("/api/upload", "/api/media") \
            and not_enough_space(request.content_length or 0):
        return jsonify(error="not enough free storage on the display"), 507
    return None


import lan_upload  # same-Wi-Fi upload helper page for the https website
lan_upload.register(app)
import youtube  # YouTube links: checks ".yt" uploads before they are saved
youtube.register(app)


def media_files():
    return sorted(
        f for f in os.listdir(MEDIA_DIR)
        if os.path.isfile(os.path.join(MEDIA_DIR, f))
        and os.path.splitext(f)[1].lower() in MEDIA_EXT
    )


def player_active():
    result = subprocess.run(
        ["systemctl", "is-active", "n-signage-player.service"],
        capture_output=True, text=True
    )
    return result.stdout.strip() == "active"


def video_codec(path):
    result = subprocess.run(
        [
            "ffprobe", "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=codec_name",
            "-of", "default=noprint_wrappers=1:nokey=1",
            path
        ],
        capture_output=True, text=True, check=True, timeout=30
    )
    return result.stdout.strip().lower()


@app.after_request
def cors(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    return response


def video_seconds(path):
    """Duration of a video in seconds, 0 when unknown."""
    try:
        result = subprocess.run(
            [
                "ffprobe", "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                path
            ],
            capture_output=True, text=True, check=True, timeout=30
        )
        return max(0.0, float(result.stdout.strip()))
    except (subprocess.SubprocessError, OSError, ValueError):
        return 0.0


def clean_leftovers():
    """Remove unfinished files of uploads that were cut off by a restart."""
    for name in os.listdir(MEDIA_DIR):
        if name.startswith((".upload_", ".converted_")):
            try:
                os.remove(os.path.join(MEDIA_DIR, name))
            except OSError:
                pass


@app.get("/api/status")
def status():
    ips = subprocess.run(
        ["hostname", "-I"], capture_output=True, text=True
    ).stdout.split()

    return jsonify(
        status="online",
        pi_username=os.environ.get("SUDO_USER") or getpass.getuser(),
        hostname=socket.gethostname(),
        ip=ips,
        started=STARTED,
        player="running" if player_active() else "stopped",
        media_count=len(media_files()),
    )


@app.get("/api/media")
def list_media():
    return jsonify(media=media_files())


@app.post("/api/media")
@app.post("/api/upload")
def upload_media():
    uploaded = request.files.get("file")

    if not uploaded or not uploaded.filename:
        return jsonify(error="no file"), 400

    upload_path = os.path.join(MEDIA_DIR, ".upload_" + next(tempfile._get_candidate_names()) + ".part")
    try:
        os.link(uploaded.stream.name, upload_path)   # already in the media folder: no second copy
    except (OSError, AttributeError, TypeError):
        uploaded.save(upload_path)
    return store_upload(upload_path, uploaded.filename)


@app.route("/lan-ingest", methods=["GET", "POST"])
def ingest_media():
    """The remote-upload service (same Pi) hands over a complete file: it is moved, never copied."""
    if request.remote_addr != "127.0.0.1":
        return jsonify(error="only for this display"), 403
    if request.method == "GET":
        return jsonify(ingest=True)
    try:
        body = json.loads(request.get_data(cache=False, as_text=True) or "{}")
        part, name = body["part"], body["name"]
    except (ValueError, KeyError, TypeError):
        return jsonify(error="bad request"), 400
    if not isinstance(part, str) or not isinstance(name, str) or not RTC_PART_RX.fullmatch(part):
        return jsonify(error="bad request"), 400
    path = os.path.join(RTC_TMP_DIR, part)
    if os.path.islink(path) or not os.path.isfile(path):
        return jsonify(error="received file not found"), 400
    return store_upload(path, name)


def store_upload(upload_path, filename):
    """
    Add the complete file `upload_path` (same filesystem as the media folder) to the media folder as
    `filename`, converting videos the display cannot play. Always takes `upload_path` away.
    """
    converted_path = None

    try:
        name = secure_filename(filename)
        if not name:
            return jsonify(error="invalid filename"), 400

        extension = os.path.splitext(name)[1].lower()
        if extension not in MEDIA_EXT:
            return jsonify(error="unsupported file type"), 400

        os.makedirs(MEDIA_DIR, exist_ok=True)

        file_size = os.path.getsize(upload_path)

        if extension in VIDEO_EXT:
            codec = video_codec(upload_path)

            if codec != "h264":
                # The converted copy is at most 4 Mbit/s video + 128 kbit/s audio (+15 %)
                seconds = video_seconds(upload_path)
                needed = int(seconds * (4_000_000 + 128_000) / 8 * 1.15) or file_size * 2
                if not_enough_space(needed):
                    return jsonify(error="not enough free storage for safe video conversion"), 507

                output_name = name
                output_extension = extension

                # WebM cannot contain H.264/AAC. Use a distinct MP4 name.
                if extension == ".webm":
                    output_name = os.path.splitext(name)[0] + "_converted.mp4"
                    output_extension = ".mp4"

                final_path = os.path.join(MEDIA_DIR, output_name)
                if os.path.exists(final_path):
                    return jsonify(error="destination filename already exists; existing media was preserved"), 409

                converted_path = os.path.join(
                    MEDIA_DIR,
                    ".converted_" + next(tempfile._get_candidate_names())
                    + output_extension
                )

                command = [
                    "ffmpeg", "-nostdin", "-y",
                    "-i", upload_path,
                    "-map", "0:v:0",
                    "-map", "0:a?",
                    "-c:v", "libx264",
                    "-preset", "ultrafast",
                    "-b:v", "4M",
                    "-maxrate", "4M",
                    "-bufsize", "8M",
                    "-pix_fmt", "yuv420p",
                    "-r", "25",
                    "-c:a", "aac",
                    "-b:a", "128k",
                ]

                if output_extension in {".mp4", ".mov"}:
                    command += ["-movflags", "+faststart"]
                elif output_extension == ".mkv":
                    command += ["-f", "matroska"]
                elif output_extension == ".avi":
                    command += ["-f", "avi"]

                command.append(converted_path)

                subprocess.run(
                    command,
                    capture_output=True,
                    text=True,
                    check=True,
                    timeout=max(MIN_CONVERSION_TIMEOUT, seconds * CONVERSION_SPEED)
                )

                if not os.path.isfile(converted_path) or os.path.getsize(converted_path) == 0:
                    raise RuntimeError("conversion produced no usable file")

                if video_codec(converted_path) != "h264":
                    raise RuntimeError("converted video failed H.264 verification")

                audio_check = subprocess.run(
                    [
                        "ffprobe", "-v", "error",
                        "-select_streams", "a:0",
                        "-show_entries", "stream=codec_name",
                        "-of", "default=noprint_wrappers=1:nokey=1",
                        converted_path
                    ],
                    capture_output=True, text=True, check=True, timeout=30
                )
                audio_codec = audio_check.stdout.strip()
                if audio_codec and audio_codec != "aac":
                    raise RuntimeError("converted audio failed AAC verification")

                if os.path.exists(final_path):
                    raise RuntimeError("destination appeared during conversion; existing media was preserved")

                final_name = output_name
                os.chmod(converted_path, 0o644)
                os.replace(converted_path, final_path)
                converted_path = None

                return jsonify(saved=final_name, converted=True), 201

        # Images and already-H.264 videos are saved without conversion.
        os.chmod(upload_path, 0o644)
        os.replace(upload_path, os.path.join(MEDIA_DIR, name))
        upload_path = None

        return jsonify(saved=name, converted=False), 201

    except subprocess.TimeoutExpired:
        app.logger.exception("Video processing timed out")
        return jsonify(error="video processing timed out; existing media was preserved"), 500

    except subprocess.CalledProcessError as error:
        app.logger.error("Media processing failed: %s", error.stderr[-2000:])
        return jsonify(error="video conversion failed; existing media was preserved"), 422

    except Exception:
        app.logger.exception("Media upload failed")
        return jsonify(error="media upload failed; existing media was preserved"), 500

    finally:
        for path in (upload_path, converted_path):
            if path and os.path.exists(path):
                os.remove(path)


app.config["NSIGNAGE_STORE"] = store_upload   # lan_upload.py saves uploads sent in parts with it


@app.get("/media/<name>")
def serve_media(name):
    safe_name = secure_filename(name)
    if not safe_name or safe_name != name:
        return jsonify(error="invalid filename"), 400
    if safe_name not in media_files():
        return jsonify(error="not found"), 404
    return send_from_directory(MEDIA_DIR, safe_name)


@app.get("/api/media/<name>")
def get_media(name):
    safe_name = secure_filename(name)
    if not safe_name or safe_name != name:
        return jsonify(error="invalid filename"), 400
    if safe_name not in media_files():
        return jsonify(error="not found"), 404
    return send_from_directory(MEDIA_DIR, safe_name)


@app.delete("/api/media/<name>")
def delete_media(name):
    safe_name = secure_filename(name)
    path = os.path.join(MEDIA_DIR, safe_name)

    if not safe_name or not os.path.isfile(path):
        return jsonify(error="not found"), 404

    os.remove(path)
    return jsonify(deleted=name)


if __name__ == "__main__":
    os.makedirs(MEDIA_DIR, exist_ok=True)
    clean_leftovers()
    app.run(host="0.0.0.0", port=5000)
