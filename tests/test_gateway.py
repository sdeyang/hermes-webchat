"""Hermes gateway integration tests using two fake independent Agents."""
import contextlib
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
    def send_json(self, code, data):
        payload = json.dumps(data).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == '/api/sessions':
            self.send_json(200, {'data': [{'id': 'same-sid', 'source': 'api_server', 'title': self.server.label}]})
        else:
            self.send_json(200, {'session': {'id': 'same-sid', 'last_input_tokens': 400, 'context_window': 32000}})

    def do_POST(self):
        size = int(self.headers.get('Content-Length', '0'))
        body = json.loads(self.rfile.read(size))
        if self.path == '/api/sessions':
            return self.send_json(200, {'session': {'id': 'same-sid'}})
        if self.path.endswith('/chat/stream'):
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Connection', 'close')
            self.end_headers()
            try:
                self.wfile.write(f'event: run.started\ndata: {json.dumps({"run_id": "run_" + self.server.label})}\n\n'.encode())
                self.wfile.flush()
                for i in range(8):
                    message = f'event: assistant.delta\ndata: {json.dumps({"delta": self.server.label + str(i)})}\n\n'
                    self.wfile.write(message.encode())
                    self.wfile.flush()
                    time.sleep(.13)
                self.wfile.write(b'event: run.completed\ndata: {"usage":{"input_tokens":42,"output_tokens":8}}\n\n')
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            self.close_connection=True
            return
        if self.path.startswith('/v1/runs/') and self.path.endswith('/stop'):
            self.server.stop_requests.append(self.path)
            return self.send_json(200, {'run_id': self.path.split('/')[3], 'status': 'stopping'})
        self.send_json(404, {})

    def log_message(self, *args):
        pass


class GatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.base = Path(cls.temp.name)
        for name in ('serve.py', 'durable_streams.py', 'chat.html'):
            shutil.copy(SRC / name, cls.base / name)
        for d in ('app', 'vendor'):  # page scripts/assets served by _serve_static
            if (SRC / d).is_dir():
                shutil.copytree(SRC / d, cls.base / d)
        cls.agents=[]
        for label in ('one', 'two'):
            p=port()
            srv=http.server.ThreadingHTTPServer(('127.0.0.1',p),Agent)
            srv.label=label
            srv.stop_requests=[]
            threading.Thread(target=srv.serve_forever,daemon=True).start()
            cls.agents.append((srv,p))
        cls.port=port()
        env=os.environ.copy()
        env.update({'HERMES_WEB_PORT':str(cls.port),'API_SERVER_KEY':'testing-upstream',
                    'HERMES_WEB_ACCESS_KEY':'testing-password', 'HERMES_API_BASE':f'http://127.0.0.1:{cls.agents[0][1]}',
                    'HERMES_WEB_LOG':'0'})
        cls.proc=subprocess.Popen([sys.executable,'serve.py'],cwd=cls.base,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        cls.client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        for _ in range(60):
            try:
                cls.request('/auth/status')
                break
            except Exception:
                time.sleep(.05)
        else:
            raise RuntimeError('Gateway did not start')
        cls.request('/auth/login','POST',{'key':'testing-password'})

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        for srv,_ in cls.agents:
            srv.shutdown()
        cls.temp.cleanup()

    @classmethod
    def request(cls, path, method='GET', body=None, raw=False):
        data=json.dumps(body).encode() if body is not None else None
        req=urllib.request.Request(f'http://127.0.0.1:{cls.port}{path}',method=method,data=data,
                                   headers={'Content-Type':'application/json'} if data is not None else {})
        resp=cls.client.open(req,timeout=15)
        if raw:
            return resp
        with resp:
            return json.load(resp)

    def test_multi_agent_scoped_sessions_and_private_keys(self):
        result=self.request('/local/agents','POST',{'id':'second','name':'Agent 二','base':f'http://127.0.0.1:{self.agents[1][1]}','key':'another-test-key'})
        self.assertTrue(result['ok'])
        listing=self.request('/local/agents')['agents']
        self.assertEqual({a['id'] for a in listing},{'default','second'})
        self.assertNotIn('another-test-key',json.dumps(listing))
        self.assertEqual(self.request('/api/sessions?agent=default')['data'][0]['title'],'one')
        self.assertEqual(self.request('/api/sessions?agent=second')['data'][0]['title'],'two')
        self.assertEqual(self.request('/local/agents/health?id=second')['ok'],True)
        self.request('/local/session-state','POST',{'sid':'same-sid','agent':'second','state':{'bootstrap':'second only'}})
        self.assertEqual(self.request('/local/session-state?sid=same-sid')['state'],{})
        self.assertEqual(self.request('/local/session-state?sid=same-sid&agent=second')['state']['bootstrap'],'second only')
        self.assertEqual(oct((self.base/'.localdata/agents.json').stat().st_mode & 0o777),'0o600')

    def test_replay_after_browser_disconnect_and_concurrency(self):
        a=self.request('/local/streams','POST',{'agent':'default','session_id':'same-sid','request':{'message':'first'}})['job_id']
        b=self.request('/local/streams','POST',{'agent':'second','session_id':'same-sid','request':{'message':'second'}})['job_id']
        self.assertNotEqual(a,b)
        self.assertEqual(self.request('/local/streams/active?agent=second&sid=same-sid')['job']['id'],b)
        with self.assertRaises(urllib.error.HTTPError) as err:
            self.request('/local/streams','POST',{'agent':'default','session_id':'same-sid','request':{'message':'duplicate'}})
        self.assertEqual(err.exception.code,409)
        # Simulate a browser reading part of the stream and closing the TCP socket.
        with self.request(f'/local/streams/events?job={a}',raw=True) as r:
            first=b''
            while b'event: assistant.delta' not in first:
                first+=r.readline()
            self.assertIn(b'id:',first)
        time.sleep(1.6)  # detached agent continues independently
        self.assertIsNone(self.request('/local/streams/active?agent=default&sid=same-sid')['job'])
        with self.request(f'/local/streams/events?job={a}',raw=True) as r:
            replay=r.read().decode()
        self.assertEqual(replay.count('event: assistant.delta'),8)
        self.assertIn('event: run.completed',replay)
        self.assertIn('one7',replay)
        with self.request(f'/local/streams/events?job={b}',raw=True) as r:
            second=r.read().decode()
        self.assertIn('two7',second)
        self.assertNotIn('one7',second)
        seqs=[int(line.split(':',1)[1]) for line in replay.splitlines() if line.startswith('id:')]
        self.assertEqual(seqs,sorted(set(seqs)))
        last=seqs[3]
        with self.request(f'/local/streams/events?job={a}&after={last}',raw=True) as r:
            later=r.read().decode()
        self.assertNotIn(f'id: {last}\n',later)
        self.assertIn('event: run.completed',later)

    def test_cancel_posts_upstream_run_stop(self):
        # The fake agent emits run.started with run_id run_one; cancelling mid-stream
        # must POST /v1/runs/run_one/stop, not merely drop the SSE socket.
        jid=self.request('/local/streams','POST',{'agent':'default','session_id':'stop-sid','request':{'message':'stop me'}})['job_id']
        with self.request(f'/local/streams/events?job={jid}',raw=True) as r:
            head=b''
            while b'assistant.delta' not in head:
                head+=r.readline()
        res=self.request(f'/local/streams/{jid}/cancel','POST',{})
        self.assertTrue(res['ok'])
        deadline=time.time()+5
        while time.time()<deadline and not self.agents[0][0].stop_requests:
            time.sleep(.1)
        self.assertEqual(self.agents[0][0].stop_requests,['/v1/runs/run_one/stop'])
        with self.request(f'/local/streams/events?job={jid}',raw=True) as r:
            replay=r.read().decode()
        self.assertIn('event: run.cancelled',replay)
        self.assertIsNone(self.request('/local/streams/active?agent=default&sid=stop-sid')['job'])

    def test_head_fails_closed_on_denied_paths(self):
        # HEAD must mirror GET's route table, not SimpleHTTPRequestHandler's
        # filesystem fallthrough (which used to 200 + stat serve.py/.localdata).
        for path in ('/serve.py', '/.localdata/access_key', '/chat/../../etc/passwd'):
            try:
                self.request(path, method='HEAD')
                self.fail(f'HEAD {path} must not succeed')
            except urllib.error.HTTPError as e:
                self.assertEqual(e.code, 404, path)
        resp = self.request('/chat/', method='HEAD', raw=True)
        self.assertEqual(resp.status, 200)
        self.assertIn("'self'", resp.headers.get('Content-Security-Policy', ''))
        self.assertEqual(resp.read(), b'')
        resp = self.request('/app/app.js', method='HEAD', raw=True)
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.read(), b'')

    def test_agent_url_validation(self):
        for url in ('http://10.0.0.4:8642', 'ftp://127.0.0.1:8', 'http://127.0.0.1:8/path', 'http://bad:pwd@localhost:8'):
            with self.subTest(url=url),self.assertRaises(urllib.error.HTTPError) as err:
                self.request('/local/agents','POST',{'id':'unsafe','name':'Unsafe','base':url,'key':'abc'})
            self.assertEqual(err.exception.code,400)


if __name__=='__main__':
    unittest.main()
