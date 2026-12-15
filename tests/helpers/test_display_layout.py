"""Unit tests for N-Signage/mpv-agent/display_layout.py (Horizontal / Vertical TV layout).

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
    def setUp(self):
        os.environ.pop('NSIGNAGE_VERTICAL_ROTATION', None)

    def test_horizontal_is_full_screen_without_rotation(self):
        p = dl.mpv_properties(1920, 1080, 'landscape')
        self.assertEqual(p['video-rotate'], 0)
        self.assertEqual([p[f'video-margin-ratio-{s}'] for s in ('left', 'right', 'top', 'bottom')], [0, 0, 0, 0])
        self.assertEqual(dl.placed_rect(1920, 1080, 1920, 1080, 'landscape'), (0, 0, 1920, 1080))

    def test_vertical_rotates_270_and_uses_the_whole_screen(self):
        p = dl.mpv_properties(1920, 1080, 'portrait')
        self.assertEqual(p['video-rotate'], 270, 'default direction matches the reference TV mounting')
        self.assertEqual([p[f'video-margin-ratio-{s}'] for s in ('left', 'right', 'top', 'bottom')], [0, 0, 0, 0],
                         'no black side strip any more: margins from the older layout are reset')
        self.assertEqual(dl.viewer_screen(1920, 1080, 'portrait'), (1080, 1920))

    def test_vertical_video_fills_vertical_tv_completely(self):
        self.assertEqual(dl.placed_rect(1920, 1080, 1080, 1920, 'portrait'), (0, 0, 1080, 1920))
        self.assertEqual(dl.placed_rect(1920, 1080, 2160, 3840, 'portrait'), (0, 0, 1080, 1920))

    def test_horizontal_media_on_vertical_tv_is_upright_and_letterboxed(self):
        x, y, w, h = dl.placed_rect(1920, 1080, 1920, 1080, 'portrait')
        self.assertEqual((x, w), (0, 1080), 'full width of the tall screen')
        self.assertAlmostEqual(h, 1080 * 9 / 16)
        self.assertAlmostEqual(y, (1920 - h) / 2, msg='centred, black above and below')

    def test_rotation_direction_can_be_flipped_for_a_tv_turned_the_other_way(self):
        os.environ['NSIGNAGE_VERTICAL_ROTATION'] = '90'
        self.assertEqual(dl.mpv_properties(1920, 1080, 'portrait')['video-rotate'], 90)
        self.assertEqual(dl.mpv_properties(1920, 1080, 'landscape')['video-rotate'], 0)
        os.environ['NSIGNAGE_VERTICAL_ROTATION'] = '45'
        self.assertEqual(dl.mpv_properties(1920, 1080, 'portrait')['video-rotate'], 270, 'only 90 or 270')

    def test_every_media_shape_fits_without_stretch_or_crop(self):
        for sw, sh in SCREENS:
            for o in dl.ORIENTATIONS:
                vw, vh = dl.viewer_screen(sw, sh, o)
                for name, (mw, mh) in MEDIA.items():
                    x, y, w, h = dl.placed_rect(sw, sh, mw, mh, o)
                    with self.subTest(screen=(sw, sh), orientation=o, media=name):
                        self.assertAlmostEqual(w / h, mw / mh, places=9, msg='aspect ratio preserved')
                        self.assertTrue(x >= -EPS and y >= -EPS and x + w <= vw + EPS and y + h <= vh + EPS, 'no crop')
                        self.assertTrue(abs(w - vw) < EPS or abs(h - vh) < EPS, 'as large as possible')
                        self.assertAlmostEqual(x, vw - (x + w), places=6, msg='centred horizontally')
                        self.assertAlmostEqual(y, vh - (y + h), places=6, msg='centred vertically')

    def test_mpv_options_match_properties_and_never_crop(self):
        for o, rot in (('landscape', 0), ('portrait', 270)):
            opts = dl.mpv_options(1920, 1080, o)
            self.assertIn(f'--video-rotate={rot}', opts)
            self.assertIn('--panscan=0', opts)
            self.assertIn('--keepaspect=yes', opts)
            self.assertIn('--background-color=#000000', opts)
            self.assertIn('--video-margin-ratio-left=0', opts)

    def test_labels(self):
        self.assertEqual(dl.LABEL, {'landscape': 'Horizontal', 'portrait': 'Vertical'})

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
            dl.viewer_screen(0, 1080, 'portrait')
        with self.assertRaises(ValueError):
            dl.placed_rect(1920, 1080, 0, 10, 'portrait')


if __name__ == '__main__':
    result = unittest.main(exit=False, verbosity=1).result
    print(json.dumps({'tests': result.testsRun, 'failures': len(result.failures), 'errors': len(result.errors)}))
    sys.exit(0 if result.wasSuccessful() else 1)
