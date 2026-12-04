"""Unit tests for N-Signage/mpv-agent/display_layout.py (playback-time portrait/landscape fitting).

Run: python tests/helpers/test_display_layout.py
Real pixel output on the Pi's MPV is covered by the hardware checklist, not here.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'N-Signage' / 'mpv-agent'))
import display_layout as dl  # noqa: E402

SCREENS = [(1920, 1080), (1280, 720), (3840, 2160), (1366, 768), (1280, 1024), (1024, 600)]
MEDIA = {  # real-world media shapes: portrait/landscape images and videos, square, ultra-wide
    'landscape video 1080p': (1920, 1080), 'portrait video 1080x1920': (1080, 1920),
    'portrait phone photo 3024x4032': (3024, 4032), 'landscape photo 4032x3024': (4032, 3024),
    'square image': (1080, 1080), 'ultra-wide banner': (3000, 600), 'tall banner': (600, 3000),
    '4:3 video': (640, 480), 'tiny image': (64, 40),
}
EPS = 1e-6


class Layout(unittest.TestCase):
    def test_landscape_on_16_9_screen_is_full_screen(self):
        self.assertEqual(dl.margin_ratios(1920, 1080, 'landscape'), {'left': 0, 'right': 0, 'top': 0, 'bottom': 0})
        self.assertEqual(dl.target_box(1920, 1080, 'landscape'), (0, 0, 1920, 1080))

    def test_portrait_on_16_9_screen_is_centred_9_16_with_side_bars(self):
        x, y, w, h = dl.target_box(1920, 1080, 'portrait')
        self.assertEqual((y, h), (0, 1080), 'full height')
        self.assertAlmostEqual(w, 607.5)
        self.assertAlmostEqual(x, (1920 - 607.5) / 2)
        m = dl.margin_ratios(1920, 1080, 'portrait')
        self.assertAlmostEqual(m['left'], 0.341797, places=6)
        self.assertEqual(m['left'], m['right'])
        self.assertEqual((m['top'], m['bottom']), (0, 0))

    def test_target_area_has_exact_aspect_and_fits_every_screen(self):
        for sw, sh in SCREENS:
            for o, aspect in dl.TARGET_ASPECT.items():
                x, y, w, h = dl.target_box(sw, sh, o)
                self.assertAlmostEqual(w / h, aspect, places=9)
                self.assertTrue(x >= -EPS and y >= -EPS and x + w <= sw + EPS and y + h <= sh + EPS)
                self.assertTrue(abs(w - sw) < EPS or abs(h - sh) < EPS, 'largest possible area')

    def test_every_media_shape_fits_without_stretch_or_crop(self):
        for sw, sh in SCREENS:
            for o in dl.ORIENTATIONS:
                bx, by, bw, bh = dl.target_box(sw, sh, o)
                for name, (mw, mh) in MEDIA.items():
                    x, y, w, h = dl.placed_rect(sw, sh, mw, mh, o)
                    with self.subTest(screen=(sw, sh), orientation=o, media=name):
                        self.assertAlmostEqual(w / h, mw / mh, places=9, msg='aspect ratio preserved')
                        self.assertTrue(x >= bx - EPS and y >= by - EPS, 'inside the area (no crop)')
                        self.assertTrue(x + w <= bx + bw + EPS and y + h <= by + bh + EPS, 'inside the area (no crop)')
                        self.assertTrue(abs(w - bw) < EPS or abs(h - bh) < EPS, 'fills the area in one dimension')
                        self.assertAlmostEqual(x - bx, bx + bw - (x + w), places=6, msg='centred horizontally')
                        self.assertAlmostEqual(y - by, by + bh - (y + h), places=6, msg='centred vertically')

    def test_portrait_video_fills_portrait_area_exactly(self):
        self.assertEqual(tuple(round(v, 3) for v in dl.placed_rect(1920, 1080, 1080, 1920, 'portrait')), (656.25, 0, 607.5, 1080))

    def test_landscape_video_in_portrait_area_letterboxed_inside_it(self):
        x, y, w, h = dl.placed_rect(1920, 1080, 1920, 1080, 'portrait')
        self.assertAlmostEqual(w, 607.5)
        self.assertAlmostEqual(h, 607.5 * 9 / 16)
        self.assertAlmostEqual(y, (1080 - h) / 2)

    def test_mpv_options_never_rotate_and_never_crop(self):
        for o in dl.ORIENTATIONS:
            opts = dl.mpv_options(1920, 1080, o)
            self.assertIn('--video-rotate=0', opts)
            self.assertIn('--panscan=0', opts)
            self.assertIn('--keepaspect=yes', opts)
            self.assertIn('--background-color=#000000', opts)
            self.assertFalse(any('rotate=9' in x or 'rotate=27' in x for x in opts))
        props = dl.mpv_properties(1920, 1080, 'portrait')
        self.assertEqual(props['video-rotate'], 0)
        self.assertAlmostEqual(props['video-margin-ratio-left'], 0.341797)

    def test_read_orientation(self):
        d = Path(tempfile.mkdtemp())
        p = d / 'display.json'
        self.assertEqual(dl.read_orientation(p), 'landscape', 'missing file')
        p.write_text(json.dumps({'orientation': 'portrait'}))
        self.assertEqual(dl.read_orientation(p), 'portrait')
        for bad in ('{oops', json.dumps({'orientation': 'sideways'}), json.dumps(['portrait'])):
            p.write_text(bad)
            self.assertEqual(dl.read_orientation(p), 'landscape')
        os.remove(p)

    def test_invalid_sizes_rejected(self):
        with self.assertRaises(ValueError):
            dl.target_box(0, 1080, 'portrait')
        with self.assertRaises(ValueError):
            dl.placed_rect(1920, 1080, 0, 10, 'portrait')


if __name__ == '__main__':
    result = unittest.main(exit=False, verbosity=1).result
    print(json.dumps({'tests': result.testsRun, 'failures': len(result.failures), 'errors': len(result.errors)}))
    sys.exit(0 if result.wasSuccessful() else 1)
