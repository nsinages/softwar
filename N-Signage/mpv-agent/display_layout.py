#!/usr/bin/env python3
"""N-Signage display layout: Horizontal or Vertical TV, applied to every image and video at playback.

The website offers two choices per display (stored as 'landscape' / 'portrait' everywhere else:
database, API, agent protocol, data/display.json):

  Horizontal ('landscape')  the TV stands normally. Media is shown as it is, fitted to the screen.
  Vertical   ('portrait')   the TV is physically mounted on its side. The picture is rotated 270°
                            so every image and video is upright for the viewer and fills the tall
                            screen (a 9:16 image or video fills it completely).

Media always keeps its own aspect ratio (no stretching, no cropping); the rest of the screen is
black. The files themselves are never modified, converted or duplicated.

Done with mpv's own options, so it applies to existing and new media alike:
  --video-rotate=0|90|270        rotate the picture for a vertical TV
  --keepaspect=yes, --panscan=0  fit inside the screen, never crop
  --video-margin-ratio-*=0       whole screen (resets any older layout)

Which way to rotate depends on how the TV was turned. 270 (clockwise) is the default; a TV turned
the other way needs NSIGNAGE_VERTICAL_ROTATION=90 in the player's environment.

The choice comes from data/display.json, written by the cloud agent (2.1-ns2+).
Standard library only (the Pi runs it with /usr/bin/python3).
"""
import json
import os
from pathlib import Path

ORIENTATIONS = ('landscape', 'portrait')
LABEL = {'landscape': 'Horizontal', 'portrait': 'Vertical'}
BACKGROUND = '#000000'


def vertical_rotation():
    """Degrees to rotate the picture for a vertical TV: 270 (default) or 90."""
    return 90 if os.environ.get('NSIGNAGE_VERTICAL_ROTATION', '').strip() == '90' else 270


def rotation(orientation):
    return vertical_rotation() if orientation == 'portrait' else 0


def read_orientation(path):
    """'landscape' or 'portrait' from display.json; 'landscape' if missing, unreadable or invalid."""
    try:
        with Path(path).open() as f:
            value = json.load(f).get('orientation')
        return value if value in ORIENTATIONS else 'landscape'
    except (OSError, ValueError, AttributeError):
        return 'landscape'


def viewer_screen(screen_w, screen_h, orientation):
    """The screen as the viewer sees it: a vertical TV shows the output turned on its side."""
    if screen_w <= 0 or screen_h <= 0:
        raise ValueError('screen size must be positive')
    return (screen_h, screen_w) if orientation == 'portrait' else (screen_w, screen_h)


def placed_rect(screen_w, screen_h, media_w, media_h, orientation):
    """Where the media appears for the viewer (x, y, w, h in the viewer's upright screen).

    Fitted inside the whole screen, centred, aspect ratio kept. Used by the tests.
    """
    if media_w <= 0 or media_h <= 0:
        raise ValueError('media size must be positive')
    vw, vh = viewer_screen(screen_w, screen_h, orientation)
    scale = min(vw / media_w, vh / media_h)
    w, h = media_w * scale, media_h * scale
    return ((vw - w) / 2, (vh - h) / 2, w, h)


def mpv_properties(screen_w, screen_h, orientation):
    """The layout as mpv runtime properties (set live over mpv's JSON IPC with set_property)."""
    viewer_screen(screen_w, screen_h, orientation)  # validates the size
    return {
        'keepaspect': True, 'panscan': 0.0, 'video-unscaled': 'no',
        'video-rotate': rotation(orientation),
        'video-margin-ratio-left': 0.0, 'video-margin-ratio-right': 0.0,
        'video-margin-ratio-top': 0.0, 'video-margin-ratio-bottom': 0.0,
    }


def mpv_options(screen_w, screen_h, orientation):
    """The same layout as mpv command-line options (also valid as mpv.conf lines without '--')."""
    p = mpv_properties(screen_w, screen_h, orientation)
    return [
        '--keepaspect=yes',
        '--panscan=0',
        '--video-unscaled=no',
        f'--video-rotate={p["video-rotate"]}',
        '--background=color',
        f'--background-color={BACKGROUND}',
        '--video-margin-ratio-left=0',
        '--video-margin-ratio-right=0',
        '--video-margin-ratio-top=0',
        '--video-margin-ratio-bottom=0',
    ]


if __name__ == '__main__':
    import sys
    # Usage: display_layout.py <display.json> <screen_w> <screen_h>  → prints mpv options, one per line
    if len(sys.argv) != 4:
        raise SystemExit('usage: display_layout.py <display.json> <screen_w> <screen_h>')
    print('\n'.join(mpv_options(int(sys.argv[2]), int(sys.argv[3]), read_orientation(sys.argv[1]))))
