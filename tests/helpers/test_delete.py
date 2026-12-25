"""Fast delete: /lan-delete (lan_upload.py) and the cloud agent's early sync after files disappear.

    python tests/helpers/test_delete.py
"""
import importlib.util, json, os, shutil, sys, tempfile, time, types, unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT_DIR = os.path.join(HERE, '..', '..', 'N-Signage', 'mpv-agent')
if 'pwd' not in sys.modules:
    try:
        import pwd  # noqa: F401
    except ImportError:
        sys.modules['pwd'] = types.ModuleType('pwd')


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(AGENT_DIR, file))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


lan = load('lan_upload', 'lan_upload.py')
agent = load('cloud_agent', 'cloud_agent_v2.1.py')
DEV = '205b0538eeec019d'
SITE = {'Content-Type': 'text/plain', 'Origin': 'https://software.nsinages.in'}


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.media = self.dir / 'media'; self.media.mkdir()
        (self.dir / 'data').mkdir()
        ident = self.dir / 'data' / 'device_identity.json'
        ident.write_text(json.dumps({'device_id': DEV}))
        for f in ('a.jpg', 'b (1).png', 'clip.mp4', 'song.yt', 'notes.txt', '.upload_x.part'):
            (self.media / f).write_bytes(b'x')
        self.saved = (lan.MEDIA_DIR, lan.IDENTITY, agent.MEDIA)
        lan.MEDIA_DIR, lan.IDENTITY, agent.MEDIA = self.media, ident, self.media

    def tearDown(self):
        lan.MEDIA_DIR, lan.IDENTITY, agent.MEDIA = self.saved
        shutil.rmtree(self.dir)

    def left(self):
        return sorted(p.name for p in self.media.iterdir())


class LanDelete(Sandbox):
    def post(self, body, headers=SITE):
        from flask import Flask
        app = Flask('t'); lan.register(app)
        return app.test_client().post('/lan-delete', data=json.dumps(body), headers=headers)

    def test_many_files_in_one_request(self):
        r = self.post({'deviceId': DEV, 'files': ['a.jpg', 'b (1).png', 'clip.mp4', 'song.yt']})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json(), {'ok': True, 'deviceId': DEV, 'failed': [],
                                        'deleted': ['a.jpg', 'b (1).png', 'clip.mp4', 'song.yt']})
        self.assertEqual(r.headers['Cache-Control'], 'no-store')
        self.assertEqual(self.left(), ['.upload_x.part', 'notes.txt'])

    def test_already_gone_counts_as_deleted(self):
        self.assertEqual(self.post({'deviceId': DEV, 'files': ['gone.jpg']}).get_json()['deleted'], ['gone.jpg'])

    def test_bad_names_never_leave_the_media_folder(self):
        before = self.left()
        for bad in ('../data/device_identity.json', '..', '.upload_x.part', 'a/b.jpg', 'c:\\x.jpg', '', 5, 'notes.txt', 'x\x00.jpg'):
            r = self.post({'deviceId': DEV, 'files': [bad]})
            self.assertEqual(r.status_code, 400, bad)
        self.assertEqual(self.post({'deviceId': DEV, 'files': ['a.jpg', '../x.jpg']}).status_code, 400)
        self.assertEqual(self.left(), before, 'one bad name: nothing is deleted')
        self.assertTrue(lan.IDENTITY.exists())

    def test_refuses_other_display_other_website_and_bad_bodies(self):
        self.assertEqual(self.post({'deviceId': 'f' * 16, 'files': ['a.jpg']}).status_code, 409)
        self.assertEqual(self.post({'files': ['a.jpg']}).status_code, 409)
        self.assertEqual(self.post({'deviceId': DEV, 'files': ['a.jpg']}, {'Origin': 'https://evil.example'}).status_code, 403)
        for files in (None, 'a.jpg', [], ['a.jpg'] * 501):
            self.assertEqual(self.post({'deviceId': DEV, 'files': files}).status_code, 400)
        self.assertEqual(self.post(['x']).status_code, 400)
        self.assertIn('a.jpg', self.left())

    def test_one_failure_does_not_stop_the_others(self):
        real = Path.unlink
        def unlink(p, *a, **k):
            if p.name == 'a.jpg': raise PermissionError('no')
            return real(p, *a, **k)
        Path.unlink = unlink
        try: r = self.post({'deviceId': DEV, 'files': ['a.jpg', 'clip.mp4']}).get_json()
        finally: Path.unlink = real
        self.assertEqual(r['deleted'], ['clip.mp4'])
        self.assertEqual([f['name'] for f in r['failed']], ['a.jpg'])


class EarlySync(Sandbox):
    def agent(self):
        a = agent.Agent.__new__(agent.Agent)
        a.reported = {m['name'] for m in agent.media_list()}
        return a

    def timed(self, a, wait):
        t = time.monotonic(); a.wait(wait); return time.monotonic() - t

    def test_deleted_file_is_reported_within_seconds(self):
        a = self.agent()
        (self.media / 'a.jpg').unlink()
        self.assertLess(self.timed(a, 30), 3)

    def test_no_early_sync_without_a_deletion(self):
        a = self.agent()
        self.assertGreaterEqual(self.timed(a, 2), 1.9)
        (self.media / 'new.jpg').write_bytes(b'x')      # an upload keeps the normal rhythm
        self.assertGreaterEqual(self.timed(a, 2), 1.9)


if __name__ == '__main__':
    unittest.main()
