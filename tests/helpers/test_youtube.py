"""YouTube links on the Pi (N-Signage/mpv-agent/youtube.py + player.py; no network, mpv or yt-dlp needed).

The website sends a link as a small ".yt" JSON file; the Flask API checks it, the player downloads
the video with yt-dlp (a fake one here) and plays the download where the ".yt" file sorts.

    python tests/helpers/test_youtube.py
"""
import importlib.util, io, json, os, shutil, sys, tempfile, textwrap, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT_DIR = os.path.join(HERE, '..', '..', 'N-Signage', 'mpv-agent')
sys.path.insert(0, AGENT_DIR)
import youtube  # noqa: E402

spec = importlib.util.spec_from_file_location('player', os.path.join(AGENT_DIR, 'player.py'))
player = importlib.util.module_from_spec(spec)
spec.loader.exec_module(player)

ID = 'aqz-KE-bpKQ'


def link(url, **extra):
    return json.dumps({'type': 'youtube', 'v': 1, 'url': url, **extra}).encode()


class Links(unittest.TestCase):
    def test_video_id_forms(self):
        for url in (f'https://www.youtube.com/watch?v={ID}', f'https://youtube.com/watch?v={ID}&t=10s',
                    f'https://m.youtube.com/watch?feature=share&v={ID}', f'https://youtu.be/{ID}?si=x',
                    f'youtu.be/{ID}', f'https://www.youtube.com/shorts/{ID}', f'https://www.youtube.com/embed/{ID}',
                    f'https://www.youtube.com/live/{ID}', f'https://www.youtube-nocookie.com/embed/{ID}', ID):
            self.assertEqual(youtube.video_id(url), ID, url)

    def test_refused(self):
        for url in ('', 'https://example.com/watch?v=' + ID, 'https://www.youtube.com/playlist?list=PL123',
                    'https://www.youtube.com/watch?v=short', 'ftp://youtube.com/watch?v=' + ID,
                    'https://youtube.com.evil.example/watch?v=' + ID, 'https://www.youtube.com/@channel',
                    f'https://www.youtube.com/watch?v={ID}x', '--exec rm -rf', 'https://evil/' + ID):
            self.assertEqual(youtube.video_id(url), '', url)

    def test_parse_link(self):
        self.assertEqual(youtube.parse_link(link(f'https://youtu.be/{ID}')), ID)
        self.assertEqual(youtube.parse_link(link(f'https://youtu.be/{ID}').decode()), ID)
        self.assertEqual(youtube.parse_link(b'{"type":"video","url":"https://youtu.be/' + ID.encode() + b'"}'), '')
        self.assertEqual(youtube.parse_link(b'not json'), '')
        self.assertEqual(youtube.parse_link(b'\xff\xfe'), '')
        self.assertEqual(youtube.parse_link(link(f'https://youtu.be/{ID}', pad='x' * 3000)), '')   # too big
        self.assertEqual(youtube.canonical_url(ID), f'https://www.youtube.com/watch?v={ID}')

    def test_format_prefers_h264_within_height(self):
        f = youtube.format_selector(720)
        self.assertTrue(f.startswith('bv*[vcodec^=avc1][height<=720][fps<=30]+ba[acodec^=mp4a]/'))
        self.assertTrue(f.endswith('/b'))


FAKE_YTDLP = textwrap.dedent('''
    import sys, os, time
    args = sys.argv[1:]
    url = args[-1]
    tmpl = args[args.index('-o') + 1]
    assert args[-2] == '--', args
    assert '--no-playlist' in args and '--merge-output-format' in args
    if os.environ.get('FAKE_FAIL'):
        print('ERROR: [youtube] Video unavailable'); sys.exit(1)
    vid = url.rsplit('=', 1)[1]
    with open(tmpl.replace('%(ext)s', 'mp4'), 'wb') as f:
        f.write(b'video of ' + vid.encode())
    print('[download] 100%')
''')


class CacheTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.media = os.path.join(self.tmp, 'media')
        os.makedirs(self.media)
        self.cache_dir = os.path.join(self.tmp, 'data', 'youtube')
        fake = os.path.join(self.tmp, 'fake_ytdlp.py')
        with open(fake, 'w') as fh:
            fh.write(FAKE_YTDLP)
        self.orig = (youtube._nice, youtube.video_codec, youtube.RETRY_DELAYS)
        youtube._nice = lambda: []
        youtube.video_codec = lambda p: 'h264'
        self.logs = []
        self.cache = youtube.Cache(self.cache_dir, log=self.logs.append, ytdlp=[sys.executable, fake], max_height=720)

    def tearDown(self):
        youtube._nice, youtube.video_codec, youtube.RETRY_DELAYS = self.orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def add_link(self, name, vid=ID):
        path = os.path.join(self.media, name)
        with open(path, 'wb') as fh:
            fh.write(link(f'https://www.youtube.com/watch?v={vid}'))
        return path

    def wait_ready(self, path, secs=20):
        end = time.time() + secs
        while time.time() < end:
            got = self.cache.resolve(path)
            if got:
                return got
            time.sleep(0.1)
        self.fail('download never finished: ' + '\n'.join(self.logs))

    def test_download_then_play_then_delete(self):
        p = self.add_link('Promo.yt')
        self.assertIsNone(self.cache.resolve(p))                 # queued
        got = self.wait_ready(p)
        self.assertEqual(got, os.path.join(self.cache_dir, ID + '.mp4'))
        with open(got, 'rb') as fh:
            self.assertEqual(fh.read(), b'video of ' + ID.encode())
        self.assertFalse([n for n in os.listdir(self.cache_dir) if n.startswith('.dl-')])
        status = json.load(open(os.path.join(self.cache_dir, 'status.json')))
        self.assertEqual(status[ID]['state'], 'ready')
        # link deleted on the website -> download removed
        os.remove(p)
        self.cache.prune([])
        self.assertFalse(os.path.exists(got))

    def test_same_video_twice_downloads_once_and_stays_while_one_link_remains(self):
        a, b = self.add_link('A.yt'), self.add_link('B.yt')
        self.cache.resolve(a); self.cache.resolve(b)
        self.assertEqual(self.wait_ready(a), self.wait_ready(b))
        os.remove(a)
        self.cache.prune([b])
        self.assertTrue(os.path.exists(self.cache.video_path(ID)))

    def test_bad_link_is_ignored(self):
        p = os.path.join(self.media, 'Bad.yt')
        with open(p, 'wb') as fh:
            fh.write(b'{"type":"youtube","url":"https://example.com/x"}')
        self.assertIsNone(self.cache.resolve(p))
        self.assertEqual(self.cache.wanted, [])

    def test_failure_waits_before_retry(self):
        os.environ['FAKE_FAIL'] = '1'
        try:
            p = self.add_link('Gone.yt')
            self.cache.resolve(p)
            end = time.time() + 20
            while time.time() < end and (self.cache.state.get(ID) or {}).get('state') != 'failed':
                time.sleep(0.1)
            st = self.cache.state[ID]
            self.assertEqual(st['state'], 'failed')
            self.assertIn('Video unavailable', st['error'])
            self.assertGreater(st['retry_at'], time.time() + 60)
            self.assertIsNone(self.cache.resolve(p))
            self.assertEqual(self.cache.wanted, [])               # not re-queued before retry_at
        finally:
            del os.environ['FAKE_FAIL']

    def test_no_ytdlp(self):
        c = youtube.Cache(os.path.join(self.tmp, 'other'), log=self.logs.append, ytdlp='', max_height=720)
        ok, err = c._download(ID)
        self.assertFalse(ok)
        self.assertIn('yt-dlp is not installed', err)


class PlayerScan(unittest.TestCase):
    """player.scan_media puts the downloaded video where the .yt file sorts; skips it until ready."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.orig = (player.MEDIA_DIR, player.YT_CACHE, player.subprocess.run)
        player.MEDIA_DIR = self.tmp
        for n in ('a.jpg', 'c.png', 'notes.txt'):
            open(os.path.join(self.tmp, n), 'wb').close()
        with open(os.path.join(self.tmp, 'b.yt'), 'wb') as fh:
            fh.write(link(f'https://youtu.be/{ID}'))

        class FakeCache:
            ready = None
            pruned = None
            def resolve(self, path): return self.ready
            def prune(self, paths): self.pruned = paths
        player.YT_CACHE = FakeCache()

    def tearDown(self):
        player.MEDIA_DIR, player.YT_CACHE, player.subprocess.run = self.orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_order_and_skip(self):
        j = lambda n: os.path.join(self.tmp, n)
        self.assertEqual(player.scan_media(), [j('a.jpg'), j('c.png')])
        self.assertEqual(player.YT_CACHE.pruned, [j('b.yt')])
        player.YT_CACHE.ready = '/home/ns/n-signage/data/youtube/' + ID + '.mp4'
        self.assertEqual(player.scan_media(), [j('a.jpg'), player.YT_CACHE.ready, j('c.png')])


class FlaskUpload(unittest.TestCase):
    def setUp(self):
        try:
            import flask
        except ImportError:
            self.skipTest('flask not installed')
        self.tmp = tempfile.mkdtemp()
        self.app = flask.Flask(__name__)
        youtube.register(self.app, media_dir=self.tmp)

        @self.app.post('/api/upload')
        def upload():   # stands in for app.py's own handler (photos/videos)
            return flask.jsonify(saved='other'), 201
        self.client = self.app.test_client()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def post(self, name, data):
        return self.client.post('/api/upload', data={'file': (io.BytesIO(data), name)}, content_type='multipart/form-data')

    def test_valid_link_saved(self):
        body = link(f'https://youtu.be/{ID}')
        r = self.post('YouTube 2026-12-18 10-00-00.yt', body)
        self.assertEqual(r.status_code, 201)
        self.assertEqual(r.get_json(), {'saved': 'YouTube_2026-12-18_10-00-00.yt', 'converted': False})
        with open(os.path.join(self.tmp, 'YouTube_2026-12-18_10-00-00.yt'), 'rb') as fh:
            self.assertEqual(fh.read(), body)
        self.assertEqual([n for n in os.listdir(self.tmp) if n.startswith('.')], [])

    def test_invalid_link_refused(self):
        r = self.post('x.yt', b'{"type":"youtube","url":"https://evil.example/watch?v=' + ID.encode() + b'"}')
        self.assertEqual(r.status_code, 400)
        self.assertEqual(os.listdir(self.tmp), [])

    def test_other_files_untouched(self):
        r = self.post('photo.jpg', b'\xff\xd8\xff' + b'0' * 20)
        self.assertEqual(r.get_json(), {'saved': 'other'})


if __name__ == '__main__':
    unittest.main(verbosity=2)
