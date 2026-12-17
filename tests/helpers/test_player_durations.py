"""Per-image display time in N-Signage/mpv-agent/player.py (pure parts; no mpv needed).

    python tests/helpers/test_player_durations.py
"""
import importlib.util, json, os, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT_DIR = os.path.join(HERE, '..', '..', 'N-Signage', 'mpv-agent')
sys.path.insert(0, AGENT_DIR)
spec = importlib.util.spec_from_file_location('player', os.path.join(AGENT_DIR, 'player.py'))
player = importlib.util.module_from_spec(spec)
spec.loader.exec_module(player)

M = '/home/ns/n-signage/media/'


class ReadDurations(unittest.TestCase):
    def write(self, text):
        fd, path = tempfile.mkstemp(suffix='.json')
        with os.fdopen(fd, 'w') as fh:
            fh.write(text)
        self.addCleanup(os.remove, path)
        return path

    def test_valid_entries_only(self):
        p = self.write(json.dumps({'a.png': 25, 'b.png': 0, 'c.png': 3601, 'd.png': '5', 'e.png': True, 'f.png': 2.5, 'g.jpg': 3600}))
        self.assertEqual(player.read_durations(p), {'a.png': 25, 'g.jpg': 3600})

    def test_missing_corrupt_or_wrong_type_is_empty(self):
        self.assertEqual(player.read_durations('/no/such/file.json'), {})
        self.assertEqual(player.read_durations(self.write('{oops')), {})
        self.assertEqual(player.read_durations(self.write('[1, 2]')), {})


class Commands(unittest.TestCase):
    def test_custom_only_for_images_in_playlist(self):
        files = [M + 'a.png', M + 'clip.mp4', M + 'z.jpg']
        self.assertEqual(player.custom_durations(files, {'a.png': 25, 'clip.mp4': 9, 'gone.png': 4}), {M + 'a.png': 25})

    def test_load_commands(self):
        files = [M + 'a.png', M + 'b.png', M + 'clip.mp4']
        cmds = player.load_commands(files, {M + 'b.png': 30})
        self.assertEqual(cmds, [
            {'name': 'loadfile', 'url': M + 'a.png', 'flags': 'replace'},
            {'name': 'loadfile', 'url': M + 'b.png', 'flags': 'append', 'options': 'image-display-duration=30'},
            {'name': 'loadfile', 'url': M + 'clip.mp4', 'flags': 'append'},
        ])

    def test_falls_back_to_loadlist_when_mpv_refuses(self):
        sent, legacy = [], []
        player.mpv_send = lambda c: (sent.append(c) or {'error': 'invalid parameter'})
        player.mpv_command = lambda *a: legacy.append(a)
        player.write_playlist = lambda files: None
        player.load_playlist([M + 'a.png', M + 'b.png'], {M + 'a.png': 5})
        self.assertEqual(len(sent), 1)
        self.assertEqual(legacy, [('loadlist', player.PLAYLIST, 'replace')])

    def test_no_custom_times_keeps_old_loadlist(self):
        sent, legacy = [], []
        player.mpv_send = lambda c: (sent.append(c) or {'error': 'success'})
        player.mpv_command = lambda *a: legacy.append(a)
        player.write_playlist = lambda files: None
        player.load_playlist([M + 'a.png'], {})
        self.assertEqual(sent, [])
        self.assertEqual(legacy, [('loadlist', player.PLAYLIST, 'replace')])

    def test_custom_times_sent_per_file(self):
        sent, legacy = [], []
        player.mpv_send = lambda c: (sent.append(c) or {'error': 'success'})
        player.mpv_command = lambda *a: legacy.append(a)
        player.write_playlist = lambda files: None
        player.load_playlist([M + 'a.png', M + 'b.png'], {M + 'b.png': 12})
        self.assertEqual([c['flags'] for c in sent], ['replace', 'append'])
        self.assertEqual(sent[1]['options'], 'image-display-duration=12')
        self.assertEqual(legacy, [])


if __name__ == '__main__':
    unittest.main(verbosity=1)
