"""Freeze: the website's Freeze button makes the display show one image until Unfreeze.

Pi parts (no mpv needed): lan_upload.py /lan-freeze (saves data/freeze.json), player.py (plays only
the frozen image) and durations.lua (holds it with no time limit).

    python tests/helpers/test_freeze.py
"""
import importlib.util, json, os, shutil, sys, tempfile, unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT_DIR = os.path.join(HERE, '..', '..', 'N-Signage', 'mpv-agent')
sys.path.insert(0, AGENT_DIR)


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(AGENT_DIR, f'{name}.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


player = load('player')
lan = load('lan_upload')
LUA = open(os.path.join(AGENT_DIR, 'durations.lua'), encoding='utf-8').read()
DEV = '205b0538eeec019d'


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.media = self.dir / 'media'; self.media.mkdir()
        data = self.dir / 'data'; data.mkdir()
        (data / 'device_identity.json').write_text(json.dumps({'device_id': DEV}))
        for f in ('a.jpg', 'b.png', 'clip.mp4', 'song.yt', 'old.m4v', 'notes.txt'):
            (self.media / f).write_bytes(b'x')
        self.saved = (lan.MEDIA_DIR, lan.FREEZE, lan.IDENTITY, player.MEDIA_DIR, player.FREEZE_JSON, player.log)
        lan.MEDIA_DIR, lan.FREEZE, lan.IDENTITY = self.media, data / 'freeze.json', data / 'device_identity.json'
        player.MEDIA_DIR, player.FREEZE_JSON = str(self.media), str(data / 'freeze.json')
        player.log = lambda m: None
        self.freeze = data / 'freeze.json'

    def tearDown(self):
        (lan.MEDIA_DIR, lan.FREEZE, lan.IDENTITY, player.MEDIA_DIR, player.FREEZE_JSON, player.log) = self.saved
        shutil.rmtree(self.dir)


class Api(Sandbox):
    def client(self):
        from flask import Flask
        app = Flask('t')
        lan.register(app)
        return app.test_client()

    def test_freeze_and_unfreeze(self):
        status, r = lan.freeze_request({'deviceId': DEV, 'file': 'a.jpg'})
        self.assertEqual((status, r['file']), (200, 'a.jpg'))
        self.assertEqual(json.loads(self.freeze.read_text())['file'], 'a.jpg')
        self.assertEqual(lan.frozen_file(), 'a.jpg')
        status, r = lan.freeze_request({'deviceId': DEV, 'file': None})
        self.assertEqual((status, r['file']), (200, None))
        self.assertFalse(self.freeze.exists())
        self.assertIsNone(lan.frozen_file())

    def test_refuses_other_display_video_missing_and_bad_names(self):
        self.assertEqual(lan.freeze_request({'deviceId': 'ffffffffffffffff', 'file': 'a.jpg'})[0], 409)
        self.assertEqual(lan.freeze_request({'file': 'a.jpg'})[0], 409)
        self.assertEqual(lan.freeze_request({'deviceId': DEV, 'file': 'old.m4v'})[0], 400)
        self.assertEqual(lan.freeze_request({'deviceId': DEV, 'file': 'notes.txt'})[0], 400)
        self.assertEqual(lan.freeze_request({'deviceId': DEV, 'file': 'gone.jpg'})[0], 404)
        for bad in ('../x.jpg', 'a/b.jpg', '.hidden.jpg', '', 5, 'c:\\x.jpg'):
            self.assertIn(lan.freeze_request({'deviceId': DEV, 'file': bad})[0], (400,), bad)
        self.assertEqual(lan.freeze_request(['x'])[0], 400)
        self.assertFalse(self.freeze.exists())

    def test_videos_and_youtube_links_can_be_frozen(self):
        for name in ('clip.mp4', 'song.yt'):
            status, r = lan.freeze_request({'deviceId': DEV, 'file': name})
            self.assertEqual((status, r['file']), (200, name))
            self.assertEqual(lan.frozen_file(), name)

    def test_deleted_image_is_not_reported_frozen(self):
        lan.freeze_request({'deviceId': DEV, 'file': 'a.jpg'})
        (self.media / 'a.jpg').unlink()
        self.assertIsNone(lan.frozen_file())

    def test_http_routes(self):
        c = self.client()
        r = c.get('/lan-freeze')
        self.assertEqual(r.get_json(), {'deviceId': DEV, 'file': None})
        # text/plain body: no CORS preflight from the website
        body = json.dumps({'deviceId': DEV, 'file': 'b.png'})
        r = c.post('/lan-freeze', data=body, headers={'Content-Type': 'text/plain', 'Origin': 'https://software.nsinages.in'})
        self.assertEqual((r.status_code, r.get_json()['file']), (200, 'b.png'))
        self.assertEqual(c.get('/lan-freeze').get_json()['file'], 'b.png')
        self.assertEqual(r.headers['Cache-Control'], 'no-store')
        # the helper page posts from the Pi's own origin
        r = c.post('/lan-freeze', data=json.dumps({'deviceId': DEV, 'file': None}), headers={'Origin': 'http://localhost'})
        self.assertEqual(r.status_code, 200)
        self.assertIsNone(c.get('/lan-freeze').get_json()['file'])
        self.assertEqual(c.open('/lan-freeze', method='OPTIONS').status_code, 204)

    def test_other_websites_are_refused(self):
        r = self.client().post('/lan-freeze', data=json.dumps({'deviceId': DEV, 'file': 'a.jpg'}),
                               headers={'Origin': 'https://evil.example'})
        self.assertEqual(r.status_code, 403)
        self.assertFalse(self.freeze.exists())

    def test_local_dev_server_on_any_port_is_allowed(self):
        c = self.client()
        for origin in ('http://localhost:5174', 'http://127.0.0.1:5175', 'http://localhost'):
            r = c.post('/lan-freeze', data=json.dumps({'deviceId': DEV, 'file': 'a.jpg'}), headers={'Origin': origin})
            self.assertEqual(r.status_code, 200, origin)
        for origin in ('http://localhost.evil.example', 'https://localhost:5174.evil.example', 'http://192.168.1.5:5174'):
            r = c.post('/lan-freeze', data=json.dumps({'deviceId': DEV, 'file': 'a.jpg'}), headers={'Origin': origin})
            self.assertEqual(r.status_code, 403, origin)

    def test_bad_json(self):
        r = self.client().post('/lan-freeze', data='{nope', headers={'Origin': 'https://software.nsinages.in'})
        self.assertEqual(r.status_code, 400)

    def test_helper_page_handles_freeze_message(self):
        self.assertIn("m.type === 'ns-lan-freeze'", lan.PAGE)
        self.assertIn("x.open(set ? 'POST' : 'GET', '/lan-freeze')", lan.PAGE)


class Player(Sandbox):
    def paths(self, *names):
        return [os.path.join(player.MEDIA_DIR, n) for n in names]

    def test_no_freeze_plays_everything(self):
        files = self.paths('a.jpg', 'b.png', 'clip.mp4')
        self.assertIsNone(player.read_freeze())
        self.assertEqual(player.choose_playlist(files, None), (files, None))

    def test_frozen_plays_only_that_image(self):
        self.freeze.write_text(json.dumps({'file': 'b.png'}))
        files = self.paths('a.jpg', 'b.png', 'clip.mp4')
        self.assertEqual(player.choose_playlist(files, player.read_freeze()), (self.paths('b.png'), 'b.png'))

    def test_frozen_image_not_in_playlist_plays_everything(self):
        files = self.paths('a.jpg', 'clip.mp4')
        self.assertEqual(player.choose_playlist(files, 'b.png'), (files, None))

    def test_deleted_frozen_image_clears_the_freeze(self):
        self.freeze.write_text(json.dumps({'file': 'b.png'}))
        (self.media / 'b.png').unlink()
        self.assertIsNone(player.read_freeze())
        self.assertFalse(self.freeze.exists())

    def test_bad_freeze_file_is_ignored(self):
        for text in ('nope', '[]', json.dumps({'file': '../a.jpg'}), json.dumps({'file': 3})):
            self.freeze.write_text(text)
            self.assertIsNone(player.read_freeze(), text)

    def test_frozen_video_plays_alone(self):
        files = self.paths('a.jpg', 'b.png', 'clip.mp4')
        self.assertEqual(player.choose_playlist(files, 'clip.mp4'), (self.paths('clip.mp4'), 'clip.mp4'))

    def test_frozen_youtube_link_plays_its_downloaded_video(self):
        video = os.path.join(str(self.dir), 'data', 'youtube', 'abc.mp4')

        class Cache:
            def resolve(self, link):
                return video if link == os.path.join(player.MEDIA_DIR, 'song.yt') else None
        saved = player.YT_CACHE
        player.YT_CACHE = Cache()
        try:
            files = self.paths('a.jpg') + [video]
            self.assertEqual(player.choose_playlist(files, 'song.yt'), ([video], 'song.yt'))
            # not downloaded yet: normal playlist
            player.YT_CACHE.resolve = lambda link: None
            self.assertEqual(player.choose_playlist(files, 'song.yt'), (files, None))
        finally:
            player.YT_CACHE = saved

    def test_unfreezing_the_only_image_still_reloads(self):
        # main() compares (playlist, frozen): same single file, different freeze state → reload
        one = self.paths('a.jpg')
        self.assertNotEqual(player.choose_playlist(one, 'a.jpg'), player.choose_playlist(one, None))


class Hook(unittest.TestCase):
    def test_lua_holds_the_frozen_image(self):
        self.assertIn('local opts = { file = "", freeze = "" }', LUA)
        self.assertIn('mp.set_property("file-local-options/image-display-duration", "inf")', LUA)
        # freeze is checked before the per-image time, and returns so the time cannot override it
        self.assertLess(LUA.index('frozen_name()'), LUA.index('local secs = seconds_for(path)'))


if __name__ == '__main__':
    unittest.main()
