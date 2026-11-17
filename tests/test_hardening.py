"""Hardening tests: attachment upload + Range resume, CSP, static routes, traversal."""
import http.cookiejar
import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

SRC = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class Agent(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def do_GET(self):
        payload = json.dumps({'data': []}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


class HardeningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.base = Path(cls.temp.name)
        for name in ('serve.py', 'durable_streams.py', 'chat.html'):
            shutil.copy(SRC / name, cls.base / name)
        # the page now references app/boot.js + app/app.js; the gateway serves
        # them from DIR/app, so the harness must mirror that layout.
        shutil.copytree(SRC / 'app', cls.base / 'app')
        p = port()
        srv = http.server.ThreadingHTTPServer(('127.0.0.1', p), Agent)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        cls.srv = srv
        cls.port = port()
        env = os.environ.copy()
        env.update({'HERMES_WEB_PORT': str(cls.port), 'API_SERVER_KEY': 'testing-upstream',
                    'HERMES_WEB_ACCESS_KEY': 'testing-password',
                    'HERMES_API_BASE': f'http://127.0.0.1:{p}',
                    'HERMES_WEB_LOG': '0'})
        cls.proc = subprocess.Popen([sys.executable, 'serve.py'], cwd=cls.base, env=env,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        cls.client = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        for _ in range(60):
            try:
                cls.request('/auth/status')
                break
            except Exception:
                time.sleep(.05)
        else:
            raise RuntimeError('Gateway did not start')
        cls.request('/auth/login', 'POST', {'key': 'testing-password'})

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        cls.srv.shutdown()
        cls.temp.cleanup()

    @classmethod
    def request(cls, path, method='GET', body=None, raw=False, headers=None):
        if isinstance(body, (bytes, bytearray)):
            data = bytes(body)
        elif body is not None:
            data = json.dumps(body).encode()
        else:
            data = None
        hdrs = {'Content-Type': 'application/json'} if data is not None and not isinstance(body, (bytes, bytearray)) else {}
        if headers:
            hdrs.update(headers)
        req = urllib.request.Request(f'http://127.0.0.1:{cls.port}{path}', method=method,
                                     data=data, headers=hdrs)
        resp = cls.client.open(req, timeout=15)
        if raw:
            return resp
        with resp:
            return json.load(resp)

    # ---------- page + CSP ----------
    def test_page_served_with_strict_script_csp(self):
        with self.request('/chat/', raw=True) as r:
            self.assertEqual(r.status, 200)
            csp = r.headers.get('Content-Security-Policy', '')
            body = r.read().decode()
        self.assertIn("script-src 'self'", csp)
        self.assertNotIn("script-src 'self' 'unsafe-inline'", csp)
        # chat.html must no longer carry inline application scripts
        self.assertNotIn('<script>', body)
        self.assertIn('src="app/app.js"', body)

    def test_app_js_served_and_etag_304(self):
        with self.request('/app/app.js', raw=True) as r:
            self.assertEqual(r.status, 200)
            etag = r.headers.get('ETag')
            data = r.read()
        self.assertGreater(len(data), 10000)
        self.assertTrue(etag)
        try:
            self.request('/app/app.js', raw=True, headers={'If-None-Match': etag})
            self.fail('expected 304')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 304)

    def test_static_traversal_blocked(self):
        # urllib does not normalize dot-segments in the request target.
        for path in ('/app/../.localdata/access_key', '/app/%2e%2e/serve.py'):
            with self.subTest(path=path):
                try:
                    self.request(path, raw=True)
                    self.fail('expected 404')
                except urllib.error.HTTPError as e:
                    self.assertEqual(e.code, 404)

    # ---------- attachments: upload + Range resume ----------
    def test_upload_then_range_resume(self):
        blob = bytes((i * 37 + 11) & 0xFF for i in range(50_000))
        meta = self.request('/upload', 'POST', blob, headers={
            'Content-Type': 'application/octet-stream',
            'X-Filename': 'hardening.bin',
            'X-Mime-Type': 'application/octet-stream',
        })
        self.assertTrue(meta.get('media_url', '').startswith('/media/'))
        url = meta['media_url']
        with self.request(url, raw=True) as r:
            self.assertEqual(r.status, 200)
            self.assertEqual(r.read(), blob)
        # mid-range (206 is a success status: urllib returns it normally)
        with self.request(url, raw=True, headers={'Range': 'bytes=1000-1999'}) as r:
            self.assertEqual(r.status, 206)
            self.assertEqual(r.read(), blob[1000:2000])
            self.assertEqual(r.headers.get('Content-Range'), f'bytes 1000-1999/{len(blob)}')
        # open-ended suffix
        with self.request(url, raw=True, headers={'Range': 'bytes=49000-'}) as r:
            self.assertEqual(r.status, 206)
            self.assertEqual(r.read(), blob[49000:])
        # unsatisfiable
        try:
            self.request(url, raw=True, headers={'Range': f'bytes={len(blob)+10}-'})
            self.fail('expected 416')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 416)
        # two-segment reassembly equals original
        with self.request(url, raw=True, headers={'Range': 'bytes=0-24999'}) as r:
            first = r.read()
        with self.request(url, raw=True, headers={'Range': 'bytes=25000-'}) as r:
            second = r.read()
        self.assertEqual(first + second, blob)

    # ---------- login backoff ----------
    def test_login_backoff_then_success_resets(self):
        t0 = time.monotonic()
        try:
            self.request('/auth/login', 'POST', {'key': 'definitely-wrong'})
            self.fail('expected 403')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 403)
        first = time.monotonic() - t0
        self.assertGreaterEqual(first, 0.45)  # first failure already delays ~0.5s
        t0 = time.monotonic()
        try:
            self.request('/auth/login', 'POST', {'key': 'definitely-wrong'})
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 403)
        second = time.monotonic() - t0
        self.assertGreaterEqual(second, 0.9)  # exponential: ~1s
        ok = self.request('/auth/login', 'POST', {'key': 'testing-password'})
        self.assertTrue(ok['ok'])


if __name__ == '__main__':
    unittest.main()
