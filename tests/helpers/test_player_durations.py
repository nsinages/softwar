"""Per-image display time on the Pi (N-Signage/mpv-agent/player.py + durations.lua; no mpv needed).

The bug: times were passed as `loadfile` options, which mpv forgets once the playlist loops, so the
website's time only held on the first pass. Now durations.lua sets a file-local option from an
on_load hook every time a file opens, and player.py only loads the playlist.

    python tests/helpers/test_player_durations.py
"""
import importlib.util, os, re, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT_DIR = os.path.join(HERE, '..', '..', 'N-Signage', 'mpv-agent')
sys.path.insert(0, AGENT_DIR)
spec = importlib.util.spec_from_file_location('player', os.path.join(AGENT_DIR, 'player.py'))
player = importlib.util.module_from_spec(spec)
spec.loader.exec_module(player)

LUA = open(os.path.join(AGENT_DIR, 'durations.lua'), encoding='utf-8').read()
M = '/home/ns/n-signage/media/'


class Player(unittest.TestCase):
    def start_cmd(self):
        seen = {}

        class P:
            def __init__(self, cmd): seen['cmd'] = cmd

        orig = (player.subprocess.Popen, player.os.path.exists, player.time.sleep)
        player.subprocess.Popen = P
        player.os.path.exists = lambda p: True
        player.time.sleep = lambda s: None
        try:
            player.os.remove = lambda p: None
            player.start_mpv()
        finally:
            player.subprocess.Popen, player.os.path.exists, player.time.sleep = orig
            player.os.remove = os.remove
        return seen['cmd']

    def test_mpv_gets_the_hook_and_the_durations_file(self):
        cmd = self.start_cmd()
        self.assertIn('--script=' + player.DURATIONS_SCRIPT, cmd)
        self.assertIn('--script-opts=nsdurations-file=' + player.DURATIONS_JSON + ',nsdurations-freeze=' + player.FREEZE_JSON, cmd)
        self.assertEqual(os.path.basename(player.DURATIONS_SCRIPT), 'durations.lua')
        self.assertEqual(os.path.dirname(player.DURATIONS_SCRIPT), os.path.dirname(os.path.abspath(player.__file__)))
        self.assertIn('--loop-playlist=inf', cmd)
        self.assertIn('--image-display-duration=' + player.IMAGE_DURATION, cmd)

    def test_playlist_is_plain_loadlist(self):
        sent = []
        orig = (player.mpv_command, player.write_playlist)
        player.mpv_command = lambda *a: sent.append(a)
        player.write_playlist = lambda files: None
        try:
            player.load_playlist([M + 'a.png', M + 'clip.mp4'])
        finally:
            player.mpv_command, player.write_playlist = orig
        self.assertEqual(sent, [('loadlist', player.PLAYLIST, 'replace')])

    def test_no_per_file_loadfile_options_left(self):
        with open(os.path.join(AGENT_DIR, 'player.py'), encoding='utf-8') as fh:
            src = fh.read()
        self.assertNotIn('image-display-duration={custom', src)
        self.assertNotIn('"options"', src)


class Hook(unittest.TestCase):
    """durations.lua: the parts that make it hold on every loop."""

    def test_runs_on_every_file_open(self):
        self.assertRegex(LUA, r'mp\.add_hook\("on_load",')

    def test_sets_file_local_option(self):
        # file-local: mpv resets it when the file ends, so images without a time use the default again
        self.assertIn('file-local-options/image-display-duration', LUA)

    def test_reads_the_file_player_passes(self):
        self.assertIn('options.read_options(opts, "nsdurations")', LUA)
        self.assertIn('nsdurations-file=', ' '.join(self_cmd()))

    def test_same_limits_as_agent_and_website(self):
        self.assertRegex(LUA, r'local MIN, MAX = 1, 3600')
        self.assertIn('secs ~= math.floor(secs)', LUA)

    def test_videos_skipped(self):
        exts = set(re.findall(r'(\w+) = true', LUA.split('local VIDEO')[1].split('\n')[0]))
        self.assertEqual(exts, {e.lstrip('.') for e in player.VIDEO_EXT})


def self_cmd():
    return Player('test_mpv_gets_the_hook_and_the_durations_file').start_cmd()


if __name__ == '__main__':
    unittest.main(verbosity=1)
