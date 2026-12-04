#!/usr/bin/env python3
"""N-Signage display layout: fit media into a 16:9 (landscape) or 9:16 (portrait) area at playback time.

The TV stays physically landscape and Linux/HDMI output is never rotated. Portrait means: every
image and video is shown inside a vertical 9:16 area centred on the screen, with black bars on
the left and right. Media keeps its own aspect ratio (no stretching, no cropping); the files
themselves are never modified, converted or duplicated.

This is done with mpv's own playback options, so it applies to existing and new media alike:
  --video-margin-ratio-{left,right,top,bottom}  boxes the picture into the target area
  --keepaspect=yes, --panscan=0                 fit inside that area, never crop
  --background=color --background-color=...     fill around the picture (black)
  --video-rotate=0, --video-unscaled=no         no rotation, always scaled to fit

The orientation comes from data/display.json, written by the cloud agent (2.1-ns2+).
Standard library only (the Pi runs it with /usr/bin/python3).
"""
import json
from pathlib import Path

ORIENTATIONS = ('landscape', 'portrait')
TARGET_ASPECT = {'landscape': 16 / 9, 'portrait': 9 / 16}
BACKGROUND = '#000000'


def read_orientation(path):
    """'landscape' or 'portrait' from display.json; 'landscape' if missing, unreadable or invalid."""
    try:
        with Path(path).open() as f:
            value = json.load(f).get('orientation')
        return value if value in ORIENTATIONS else 'landscape'
    except (OSError, ValueError, AttributeError):
        return 'landscape'


def target_box(screen_w, screen_h, orientation):
    """Largest centred rectangle of the target aspect that fits the screen: (x, y, w, h) in pixels."""
    if screen_w <= 0 or screen_h <= 0:
        raise ValueError('screen size must be positive')
    aspect = TARGET_ASPECT.get(orientation, TARGET_ASPECT['landscape'])
    if screen_w / screen_h > aspect:          # screen wider than target → bars left/right
        h = screen_h
        w = screen_h * aspect
    else:                                     # screen taller than target → bars top/bottom
        w = screen_w
        h = screen_w / aspect
    return ((screen_w - w) / 2, (screen_h - h) / 2, w, h)


def margin_ratios(screen_w, screen_h, orientation):
    """mpv video-margin-ratio values (fractions of the window) that box the picture into the target area."""
    x, y, w, h = target_box(screen_w, screen_h, orientation)
    lr = round(x / screen_w, 6)
    tb = round(y / screen_h, 6)
    return {'left': lr, 'right': lr, 'top': tb, 'bottom': tb}


def mpv_options(screen_w, screen_h, orientation):
    """Command-line options for mpv (also valid as mpv.conf lines without the leading '--')."""
    m = margin_ratios(screen_w, screen_h, orientation)
    return [
        '--keepaspect=yes',
        '--panscan=0',
        '--video-unscaled=no',
        '--video-rotate=0',
        '--background=color',
        f'--background-color={BACKGROUND}',
        f'--video-margin-ratio-left={m["left"]}',
        f'--video-margin-ratio-right={m["right"]}',
        f'--video-margin-ratio-top={m["top"]}',
        f'--video-margin-ratio-bottom={m["bottom"]}',
    ]


def mpv_properties(screen_w, screen_h, orientation):
    """The same layout as mpv runtime properties (for a live change over mpv's JSON IPC: set_property)."""
    m = margin_ratios(screen_w, screen_h, orientation)
    return {
        'keepaspect': True, 'panscan': 0.0, 'video-unscaled': 'no', 'video-rotate': 0,
        'video-margin-ratio-left': m['left'], 'video-margin-ratio-right': m['right'],
        'video-margin-ratio-top': m['top'], 'video-margin-ratio-bottom': m['bottom'],
    }


def placed_rect(screen_w, screen_h, media_w, media_h, orientation):
    """Where the media ends up on screen (x, y, w, h): what mpv does with the options above.

    Used by the tests to prove fitting: aspect ratio kept, fully inside the target area, centred.
    """
    if media_w <= 0 or media_h <= 0:
        raise ValueError('media size must be positive')
    bx, by, bw, bh = target_box(screen_w, screen_h, orientation)
    scale = min(bw / media_w, bh / media_h)
    w, h = media_w * scale, media_h * scale
    return (bx + (bw - w) / 2, by + (bh - h) / 2, w, h)


if __name__ == '__main__':
    import sys
    # Usage: display_layout.py <display.json> <screen_w> <screen_h>  → prints mpv options, one per line
    if len(sys.argv) != 4:
        raise SystemExit('usage: display_layout.py <display.json> <screen_w> <screen_h>')
    print('\n'.join(mpv_options(int(sys.argv[2]), int(sys.argv[3]), read_orientation(sys.argv[1]))))
