"""Uploads without a size limit: parts from the same-Wi-Fi window (/lan-part), one request
(/api/upload) and the hand-over from the remote-upload service (/lan-ingest).

    python tests/helpers/test_large_upload.py
"""
import collections, importlib.util, io, os, shutil, sys, tempfile, unittest
from pathlib import Path

PI = Path(__file__).resolve().parents[2] / 'N-Signage' / 'mpv-agent'
HOME = Path(tempfile.mkdtemp())
(HOME / 'app').mkdir()
for f in ('app.py', 'lan_upload.py', 'youtube.py'):
    shutil.copy(PI / f, HOME / 'app' / f)
sys.path.insert(0, str(HOME / 'app'))
spec = importlib.util.spec_from_file_location('pi_app', HOME / 'app' / 'app.py')
pi = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pi)
import lan_upload as lan

MEDIA = HOME / 'media'
lan.MEDIA_DIR = MEDIA
Usage = collections.namedtuple('Usage', 'total used free')
GB = 1024 ** 3
KEY = 'a1' * 12


class Uploads(unittest.TestCase):
    def setUp(self):
        shutil.rmtree(MEDIA, ignore_errors=True); MEDIA.mkdir()
        self.http = pi.app.test_client()
        self.real_usage = shutil.disk_usage
        self.free(50 * GB)

    def tearDown(self):
        shutil.disk_usage = self.real_usage

    def free(self, n):
        shutil.disk_usage = lambda _p: Usage(n, 0, n)

    def left(self):
        return sorted(p.name for p in MEDIA.iterdir())

    def part(self, data, offset, size, name='a.jpg', key=KEY, **kw):
        return self.http.post('/lan-part', query_string={'id': key, 'name': name, 'size': size, 'offset': offset}, data=data, **kw)

    def finish(self, size, name='a.jpg', key=KEY):
        return self.http.post('/lan-part-finish', query_string={'id': key, 'name': name, 'size': size})

    def test_parts_are_joined_and_a_lost_answer_resumes(self):
        data = os.urandom(300_000)
        self.assertEqual(self.part(data[:100_000], 0, 300_000).get_json(), {'received': 100_000})
        r = self.part(data[:100_000], 0, 300_000)          # the browser never saw the answer: sent again
        self.assertEqual((r.status_code, r.get_json()), (409, {'received': 100_000}))
        self.assertEqual(self.finish(300_000).status_code, 409)
        self.part(data[100_000:200_000], 100_000, 300_000)
        self.part(data[200_000:], 200_000, 300_000)
        r = self.finish(300_000)
        self.assertEqual((r.status_code, r.get_json()), (201, {'saved': 'a.jpg', 'converted': False}))
        self.assertEqual((MEDIA / 'a.jpg').read_bytes(), data)
        self.assertEqual(self.left(), ['a.jpg'])

    def test_size_is_only_limited_by_free_space(self):
        self.assertEqual(self.part(b'x', 0, 40 * GB, 'film.mp4').status_code, 200)
        self.assertEqual(self.part(b'x', 0, 60 * GB, 'film.mp4', key='b2' * 12).status_code, 507)
        self.assertIsNone(pi.app.config['MAX_CONTENT_LENGTH'])
        self.free(10 * 1024 ** 2)
        r = self.http.post('/api/upload', data={'file': (io.BytesIO(b'x' * 100), 'a.jpg')})
        self.assertEqual(r.status_code, 507)

    def test_bad_requests(self):
        self.assertEqual(self.part(b'x', 0, 1, key='../../etc/passwd').status_code, 400)
        self.assertEqual(self.part(b'x', 0, 1, name='run.sh').status_code, 400)
        self.assertEqual(self.part(b'xx', 0, 1).status_code, 400)
        self.assertEqual(self.part(b'x' * (lan.PART_BYTES + 1), 0, GB).status_code, 400)
        self.assertEqual(self.part(b'x', 0, 1, headers={'Origin': 'https://evil.example'}).status_code, 403)
        self.assertEqual(self.left(), [])

    def test_cancel_and_names(self):
        self.part(b'x', 0, 2)
        self.http.post('/lan-part-cancel', query_string={'id': KEY, 'name': 'a.jpg', 'size': 2})
        self.assertEqual(self.left(), [])
        self.part(b'x', 0, 1, name='../../evil.jpg')
        self.assertEqual(self.finish(1, name='../../evil.jpg').get_json()['saved'], 'evil.jpg')
        self.assertEqual(self.left(), ['evil.jpg'])

    def test_one_request_upload_is_received_in_the_media_folder(self):
        data = os.urandom(2_000_000)                       # above Werkzeug's in-memory size
        seen = []
        real = pi.tempfile.NamedTemporaryFile
        pi.tempfile.NamedTemporaryFile = lambda *a, **k: seen.append(k['dir']) or real(*a, **k)
        try:
            r = self.http.post('/api/upload', data={'file': (io.BytesIO(data), 'my photo.jpg')})
        finally:
            pi.tempfile.NamedTemporaryFile = real
        self.assertEqual((r.status_code, r.get_json()['saved']), (201, 'my_photo.jpg'))
        self.assertEqual(seen, [pi.MEDIA_DIR])
        self.assertEqual((MEDIA / 'my_photo.jpg').read_bytes(), data)
        r.close()
        self.assertEqual(self.left(), ['my_photo.jpg'])

    def test_youtube_links_still_work(self):
        link = b'{"type":"youtube","id":"dQw4w9WgXcQ"}'
        r = self.http.post('/api/upload', data={'file': (io.BytesIO(link), 'song.yt')})
        self.assertIn(r.status_code, (201, 400))
        r = self.http.post('/api/upload', data={'file': (io.BytesIO(b'junk'), 'song.yt')})
        self.assertEqual(r.status_code, 400)

    def test_ingest_moves_the_file_and_is_loopback_only(self):
        rtc = Path(pi.RTC_TMP_DIR); rtc.mkdir(parents=True, exist_ok=True)
        (rtc / 'rtc-123.part').write_bytes(b'picture')
        self.assertEqual(self.http.get('/lan-ingest').get_json(), {'ingest': True})
        body = {'part': 'rtc-123.part', 'name': 'a.jpg'}
        lan_ip = {'REMOTE_ADDR': '192.168.1.21'}
        self.assertEqual(self.http.post('/lan-ingest', json=body, environ_overrides=lan_ip).status_code, 403)
        for bad in ('../device_identity.json', 'rtc-9.part', 5, None):
            self.assertEqual(self.http.post('/lan-ingest', json={'part': bad, 'name': 'a.jpg'}).status_code, 400)
        r = self.http.post('/lan-ingest', json=body)
        self.assertEqual((r.status_code, r.get_json()['saved']), (201, 'a.jpg'))
        self.assertEqual((MEDIA / 'a.jpg').read_bytes(), b'picture')
        self.assertFalse((rtc / 'rtc-123.part').exists())

    def test_leftovers_are_removed_at_start(self):
        for n in ('.upload_x.part', '.converted_y.mp4', '.transfer-z.part', 'keep.jpg'):
            (MEDIA / n).write_bytes(b'x')
        pi.clean_leftovers()
        self.assertEqual(self.left(), ['.transfer-z.part', 'keep.jpg'])

    def test_older_app_gets_the_old_page(self):
        self.assertIn('data-part="8388608"', self.http.get('/lan-upload').get_data(as_text=True))
        self.assertIn('data-part="0"', lan.render())


if __name__ == '__main__':
    unittest.main(verbosity=1)
