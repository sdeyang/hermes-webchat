"""Hardening tests: attachment upload + Range resume, CSP, static routes, traversal."""
import http.cookiejar
import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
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
    created = 0
    approvals = []  # (path, body) for POST /v1/runs/{id}/approval

    def do_GET(self):
        # run projection: the approval proxy reads execution_generation here
        if self.path.startswith('/v1/runs/'):
            if 'gone' in self.path:
                return self._send(409, {'error': {'message': 'stale_generation',
                                                  'code': 'stale_generation'}})
            return self._send(200, {'status': 'waiting_for_approval',
                                    'execution_generation': 7})
        payload = json.dumps({'data': []}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _send(self, status, obj):
        payload = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        # stand-in for POST /api/sessions: hand back a fresh session id
        length = int(self.headers.get('Content-Length', '0') or '0')
        raw = self.rfile.read(length) if length else b''
        if self.path.startswith('/v1/runs/') and self.path.endswith('/approval'):
            # stand-in for the gateway approval bridge (#58856). The authority
            # layer rejects any body whose keys are not exactly
            # {request_id, execution_generation, choice}.
            try:
                body = json.loads(raw.decode() or '{}')
            except Exception:
                body = {}
            Agent.approvals.append((self.path, body))
            if set(body) != {'request_id', 'execution_generation', 'choice'}:
                return self._send(400, {'error': {'message': 'invalid_params',
                                                  'code': 'invalid_params'}})
            if 'gone' in self.path:
                return self._send(409, {'error': {'message': 'Run has no pending approval',
                                                  'code': 'approval_not_pending'}})
            return self._send(200, {'object': 'hermes.run.approval_response',
                                    'run_id': self.path.split('/')[3],
                                    'choice': body.get('choice'), 'resolved': 1})
        Agent.created += 1
        return self._send(201, {'session': {'id': f'sess-created-{Agent.created}'}})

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
        # state.db stand-in so _session_exists (sub-links) sees a known session
        cls.state_db = cls.base / 'state.db'
        con = sqlite3.connect(cls.state_db)
        con.execute('CREATE TABLE sessions (id TEXT PRIMARY KEY)')
        con.execute("INSERT INTO sessions VALUES ('sess-test-1')")
        con.commit()
        con.close()
        env = os.environ.copy()
        env.update({'HERMES_WEB_PORT': str(cls.port), 'API_SERVER_KEY': 'testing-upstream',
                    'HERMES_WEB_ACCESS_KEY': 'testing-password',
                    'HERMES_STATE_DB': str(cls.state_db),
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

    # ---------- per-session sub-links ----------
    def test_session_link_lifecycle(self):
        # mint is idempotent per session
        d = self.request('/local/session-link', 'POST', {'op': 'create', 'sid': 'sess-test-1'})
        slug = d['link']
        self.assertRegex(slug, r'^[a-z0-9]{10}$')
        d2 = self.request('/local/session-link', 'POST', {'op': 'create', 'sid': 'sess-test-1'})
        self.assertEqual(d2['link'], slug)
        self.assertFalse(d2['created'])
        # the slug serves the chat page at the domain root
        with self.request('/' + slug, raw=True) as r:
            self.assertEqual(r.status, 200)
            self.assertIn('text/html', r.headers.get('Content-Type', ''))
            body = r.read().decode()
        self.assertIn('src="app/app.js"', body)
        # trailing slash canonicalises to the bare slug
        class _NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        noredirect = urllib.request.build_opener(_NoRedirect)
        try:
            noredirect.open(f'http://127.0.0.1:{self.port}/{slug}/', timeout=15)
            self.fail('expected 302')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 302)
            self.assertEqual(e.headers.get('Location'), '/' + slug)
        # resolve returns the session pointer (authed)
        r = self.request('/local/session-link', 'POST', {'op': 'resolve', 'link': slug})
        self.assertEqual(r['sid'], 'sess-test-1')
        # dead-but-slug-shaped path (revoked link / back-button to an old slug):
        # the page is served so the browser lands in the chat, not on a JSON
        # error blob; resolveSlugInUrl falls back to the normal open path.
        with self.request('/zznotaslug', raw=True) as r:
            self.assertEqual(r.status, 200)
            self.assertIn('text/html', r.headers.get('Content-Type', ''))
        try:
            self.request('/local/session-link', 'POST', {'op': 'resolve', 'link': 'zznotaslug'})
            self.fail('expected 400')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
        # a link can never be minted for a nonexistent session
        try:
            self.request('/local/session-link', 'POST', {'op': 'create', 'sid': 'sess-missing'})
            self.fail('expected 400')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
        # revoke_sid kills the pointer: resolve errors, path still serves the page
        self.request('/local/session-link', 'POST', {'op': 'revoke_sid', 'sid': 'sess-test-1'})
        try:
            self.request('/local/session-link', 'POST', {'op': 'resolve', 'link': slug})
            self.fail('expected 400')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
        with self.request('/' + slug, raw=True) as r:
            self.assertEqual(r.status, 200)

    def test_non_slug_unknown_path_still_404(self):
        # the page fallback is slug-SHAPED only: anything else keeps the JSON 404
        for path in ('/nope', '/toolongslugpath12345678', '/chat/../etc', '/favicon.ico'):
            with self.subTest(path=path):
                try:
                    self.request(path, raw=True)
                    self.fail('expected 404')
                except urllib.error.HTTPError as e:
                    self.assertEqual(e.code, 404)

    def test_session_link_requires_auth(self):
        # a slug grants nothing: the CRUD API is cookie-gated
        anon = urllib.request.build_opener()
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}/local/session-link',
                                     method='POST', data=b'{"op":"create","sid":"sess-test-1"}',
                                     headers={'Content-Type': 'application/json'})
        try:
            anon.open(req, timeout=15)
            self.fail('expected 401')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 401)

    def test_open_redirect_for_new_tab(self):
        # /open mints (or reuses) the sub-link and 302s to it
        class _NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        jar = http.cookiejar.CookieJar()
        noredirect = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPCookieProcessor(jar))
        # log the bare opener in first
        login = urllib.request.Request(f'http://127.0.0.1:{self.port}/auth/login', method='POST',
                                       data=json.dumps({'key': 'testing-password'}).encode(),
                                       headers={'Content-Type': 'application/json'})
        noredirect.open(login, timeout=15).read()
        # urllib raises 302 as HTTPError when redirect_request returns None
        try:
            noredirect.open(f'http://127.0.0.1:{self.port}/open?sid=sess-test-1', timeout=15)
            self.fail('expected 302')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 302)
            loc = e.headers.get('Location')
        self.assertRegex(loc or '', r'^/[a-z0-9]{10}$')
        # idempotent: same sid -> same slug
        try:
            noredirect.open(f'http://127.0.0.1:{self.port}/open?sid=sess-test-1', timeout=15)
            self.fail('expected 302')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 302)
            self.assertEqual(e.headers.get('Location'), loc)
        # the slug actually serves the page
        with self.request(loc, raw=True) as r:
            self.assertEqual(r.status, 200)
        # nonexistent session -> 404
        try:
            noredirect.open(f'http://127.0.0.1:{self.port}/open?sid=sess-missing', timeout=15)
            self.fail('expected 404')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 404)
        # anonymous -> 401 (route grants nothing without the cookie)
        try:
            urllib.request.build_opener(_NoRedirect).open(
                urllib.request.Request(f'http://127.0.0.1:{self.port}/open?sid=sess-test-1'), timeout=15)
            self.fail('expected 401')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 401)
        # cleanup
        self.request('/local/session-link', 'POST', {'op': 'revoke_sid', 'sid': 'sess-test-1'})

    def test_open_new_session_for_new_tab(self):
        # /open?op=new creates a session via the upstream and 302s to a fresh slug
        class _NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        jar = http.cookiejar.CookieJar()
        noredirect = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPCookieProcessor(jar))
        login = urllib.request.Request(f'http://127.0.0.1:{self.port}/auth/login', method='POST',
                                       data=json.dumps({'key': 'testing-password'}).encode(),
                                       headers={'Content-Type': 'application/json'})
        noredirect.open(login, timeout=15).read()
        # with a group: the session must land in the group's assign map
        grp = self.request('/local/groups', 'POST', {'op': 'create', 'name': '新标签组'})
        gid = grp['groups'][-1]['id']
        try:
            noredirect.open(f'http://127.0.0.1:{self.port}/open?op=new&group={gid}', timeout=15)
            self.fail('expected 302')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 302)
            loc = e.headers.get('Location')
        self.assertRegex(loc or '', r'^/[a-z0-9]{10}$')
        # each op=new mints a NEW slug (not idempotent like sid mode)
        try:
            noredirect.open(f'http://127.0.0.1:{self.port}/open?op=new', timeout=15)
            self.fail('expected 302')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 302)
            self.assertNotEqual(e.headers.get('Location'), loc)
        # the links db knows both new sessions; check assignment + page serving
        links = json.loads((self.base / '.localdata' / 'session_links.json').read_text())
        slug1 = (loc or '').lstrip('/')
        self.assertIn(slug1, links)
        sid1 = links[slug1]['sid']
        groups_db = json.loads((self.base / '.localdata' / 'groups.json').read_text())
        self.assertEqual(groups_db['default']['assign'].get(sid1), gid)
        # the slug serves the chat page once the session exists upstream
        con = sqlite3.connect(self.state_db)
        for v in links.values():
            con.execute('INSERT OR IGNORE INTO sessions VALUES (?)', (v['sid'],))
        con.commit()
        con.close()
        with self.request(loc, raw=True) as r:
            self.assertEqual(r.status, 200)
            self.assertIn('src="app/app.js"', r.read().decode())
        # unknown group is tolerated (session still created)
        try:
            noredirect.open(f'http://127.0.0.1:{self.port}/open?op=new&group=grp_nosuch', timeout=15)
            self.fail('expected 302')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 302)
        # anonymous -> 401
        try:
            urllib.request.build_opener(_NoRedirect).open(
                urllib.request.Request(f'http://127.0.0.1:{self.port}/open?op=new'), timeout=15)
            self.fail('expected 401')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 401)
        # cleanup: revoke the minted slugs and the temp group
        for slug in links:
            self.request('/local/session-link', 'POST', {'op': 'revoke', 'link': slug})
        self.request('/local/groups', 'POST', {'op': 'delete', 'id': gid})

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

    # ---------- approval respond proxy ----------
    def test_approval_respond_proxy(self):
        # anonymous → 401 (cookie-gated route, API key stays server-side)
        anon = urllib.request.build_opener()
        try:
            anon.open(urllib.request.Request(
                f'http://127.0.0.1:{self.port}/local/approval/respond', method='POST',
                data=json.dumps({'run_id': 'run-1', 'choice': 'once'}).encode(),
                headers={'Content-Type': 'application/json'}), timeout=10)
            self.fail('expected 401')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 401)
        # missing run_id → 400
        try:
            self.request('/local/approval/respond', 'POST', {'choice': 'once'})
            self.fail('expected 400')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
        # invalid choice → 400
        try:
            self.request('/local/approval/respond', 'POST', {'run_id': 'run-1', 'choice': 'yolo'})
            self.fail('expected 400')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
        # missing request_id → 400 (authority layer demands the exact key set)
        try:
            self.request('/local/approval/respond', 'POST',
                         {'run_id': 'run-1', 'choice': 'once'})
            self.fail('expected 400')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
        # valid → proxy reads the run projection, then posts the exact
        # 3-field body the gateway authority layer requires
        d = self.request('/local/approval/respond', 'POST',
                         {'run_id': 'run-42', 'choice': 'session', 'request_id': 'req-7'})
        self.assertEqual(d['resolved'], 1)
        path, body = Agent.approvals[-1]
        self.assertEqual(path, '/v1/runs/run-42/approval')
        self.assertEqual(body, {'choice': 'session', 'request_id': 'req-7',
                                'execution_generation': 7})
        # upstream 409 (approval already settled) passes through to the page
        try:
            self.request('/local/approval/respond', 'POST',
                         {'run_id': 'run-gone', 'choice': 'once', 'request_id': 'req-9'})
            self.fail('expected 409')
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 409)


if __name__ == '__main__':
    unittest.main()
