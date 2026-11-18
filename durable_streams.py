"""Gateway-owned Hermes streams with SQLite event replay.

The worker owns the Hermes HTTP response. Subscribers are independent, so closing
or refreshing a browser never closes the upstream generation.
"""
from __future__ import annotations

import json
import os
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.parse


class StreamConflict(Exception):
    pass


class StreamManager:
    JOB_RETENTION_SECONDS = 7 * 86400
    PURGE_INTERVAL_SECONDS = 3600

    def __init__(self, db_path, request_fn, usage_fn, usage_interval=0.75):
        self.db_path = db_path
        self.request_fn = request_fn
        self.usage_fn = usage_fn
        self.usage_interval = max(0.2, usage_interval)
        self._last_purge = time.monotonic()
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.cancel_flags = {}
        self.upstreams = {}
        self.run_ids = {}  # jid -> (run_id, agent): lets cancel interrupt the real turn
        with self._db() as db:
            os.chmod(self.db_path, 0o600)
            db.executescript("""
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, agent TEXT NOT NULL, sid TEXT NOT NULL,
                    status TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL,
                    error TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS jobs_scope ON jobs(agent,sid,created);
                CREATE TABLE IF NOT EXISTS events (
                    job TEXT NOT NULL, seq INTEGER NOT NULL,
                    event TEXT NOT NULL, payload TEXT NOT NULL,
                    PRIMARY KEY(job,seq)
                );
            """)
            # Server restarts cannot magically reconnect an upstream SSE socket.
            # Record the interruption; historical events remain replayable.
            rows = db.execute("SELECT id FROM jobs WHERE status='running'").fetchall()
            for (jid,) in rows:
                self._event(db, jid, 'gateway.interrupted', {'error': '网关服务已重启；请查看 Hermes 会话中已保存的回复'})
                db.execute("UPDATE jobs SET status='interrupted',updated=? WHERE id=?", (time.time(), jid))
            self._purge_expired(db)

    def _db(self):
        con = sqlite3.connect(self.db_path, timeout=15)
        con.execute('PRAGMA busy_timeout=15000')
        # WAL + NORMAL: every SSE delta is one INSERT; the old delete-journal +
        # FULL combo fsynced per event. WAL is persistent in the db header;
        # synchronous is per-connection so it is set on every open.
        con.execute('PRAGMA journal_mode=WAL')
        con.execute('PRAGMA synchronous=NORMAL')
        return con

    def _purge_expired(self, db):
        # Startup-only expiry let the db grow for weeks on a long-running
        # gateway; also sweep hourly from the emit path.
        expiry = time.time() - self.JOB_RETENTION_SECONDS
        db.execute('DELETE FROM events WHERE job IN (SELECT id FROM jobs WHERE updated < ?)', (expiry,))
        db.execute('DELETE FROM jobs WHERE updated < ?', (expiry,))

    @staticmethod
    def _event(db, jid, name, payload):
        seq = db.execute('SELECT COALESCE(MAX(seq),0)+1 FROM events WHERE job=?', (jid,)).fetchone()[0]
        db.execute('INSERT INTO events(job,seq,event,payload) VALUES(?,?,?,?)',
                   (jid, seq, name, json.dumps(payload, ensure_ascii=False, separators=(',', ':'))))
        return seq

    def emit(self, jid, name, payload):
        with self.changed:
            with self._db() as db:
                seq = self._event(db, jid, name, payload)
                db.execute('UPDATE jobs SET updated=? WHERE id=?', (time.time(), jid))
                self._maybe_sweep(db)
            self.changed.notify_all()
            return seq

    def _maybe_sweep(self, db):
        # Hourly housekeeping on the write path: expire old jobs and reclaim
        # the freelist (28MB+ of holes measured after a few weeks of deltas).
        if time.monotonic() - self._last_purge < self.PURGE_INTERVAL_SECONDS:
            return
        self._last_purge = time.monotonic()
        try:
            self._purge_expired(db)
            if db.execute('PRAGMA freelist_count').fetchone()[0] > 2000:
                db.execute('VACUUM')
        except sqlite3.Error:
            pass

    def create(self, agent, sid, request_body, user_preview=None):
        if not sid or len(sid) > 200 or '/' in sid or not isinstance(request_body, dict) or 'message' not in request_body:
            raise ValueError('session_id 和 request.message 必填')
        jid = 'job_' + secrets.token_urlsafe(18)
        with self.changed:
            with self._db() as db:
                existing = db.execute("SELECT id FROM jobs WHERE agent=? AND sid=? AND status='running' ORDER BY created DESC LIMIT 1", (agent, sid)).fetchone()
                if existing:
                    raise StreamConflict(existing[0])
                now = time.time()
                db.execute('INSERT INTO jobs(id,agent,sid,status,created,updated) VALUES(?,?,?,?,?,?)', (jid, agent, sid, 'running', now, now))
                message = request_body.get('message') if user_preview is None else str(user_preview)
                if isinstance(message, list):
                    preview = '\n'.join(str(m.get('text', '')) for m in message if isinstance(m, dict) and m.get('type') == 'text')
                else:
                    preview = str(message or '')
                self._event(db, jid, 'client.user', {'text': preview[:20000]})
            flag = threading.Event()
            self.cancel_flags[jid] = flag
        threading.Thread(target=self._worker, args=(jid, agent, sid, request_body, flag), daemon=True, name='hermes-' + jid[:14]).start()
        return jid

    def _finish(self, jid, status, error=''):
        with self.changed:
            with self._db() as db:
                db.execute('UPDATE jobs SET status=?,error=?,updated=? WHERE id=?', (status, error[:500], time.time(), jid))
            self.cancel_flags.pop(jid, None)
            self.upstreams.pop(jid, None)
            self.run_ids.pop(jid, None)
            self.changed.notify_all()

    def _worker(self, jid, agent, sid, request, flag):
        upstream = None
        final_event = ''
        try:
            path = '/api/sessions/' + urllib.parse.quote(sid, safe='') + '/chat/stream'
            upstream = self.request_fn(path, method='POST', body=json.dumps(request, ensure_ascii=False).encode(),
                                       content_type='application/json', agent_id=agent)
            with self.changed:
                self.upstreams[jid] = upstream
            buf = bytearray()
            last_usage = None
            last_push = 0.0
            while not flag.is_set():
                line = upstream.readline()
                if not line:
                    break
                if line in (b'\n', b'\r\n'):
                    if buf:
                        name, data = '', []
                        for raw in bytes(buf).decode('utf-8', errors='replace').splitlines():
                            if raw.startswith('event:'):
                                name = raw[6:].strip()
                            elif raw.startswith('data:'):
                                data.append(raw[5:].lstrip())
                        buf.clear()
                        if data:
                            try:
                                payload = json.loads('\n'.join(data))
                            except ValueError:
                                payload = {'text': '\n'.join(data)}
                            name = name or 'message'
                            self.emit(jid, name, payload)
                            if name == 'run.started' and isinstance(payload, dict) and payload.get('run_id'):
                                # Cancel must interrupt the real turn via /v1/runs/{id}/stop;
                                # dropping the SSE socket alone never stops the agent (by design
                                # the API server lets a disconnected turn finish and persist).
                                with self.changed:
                                    self.run_ids[jid] = (str(payload['run_id']), agent)
                            if name in ('run.completed', 'run.cancelled', 'run.failed'):
                                final_event = name
                    if not final_event and time.monotonic() - last_push >= self.usage_interval:
                        usage = self.usage_fn(sid, agent)
                        if usage and usage != last_usage:
                            self.emit(jid, 'usage.updated', usage)
                            last_usage = usage
                        last_push = time.monotonic()
                else:
                    if len(buf) + len(line) > 8 * 1024 * 1024:
                        raise ValueError('upstream SSE event too large')
                    buf.extend(line)
            if flag.is_set():
                self.emit(jid, 'run.cancelled', {'reason': 'cancelled by user'})
                self._finish(jid, 'cancelled')
            elif final_event:
                status = {'run.completed': 'completed', 'run.failed': 'failed', 'run.cancelled': 'cancelled'}[final_event]
                self._finish(jid, status)
            else:
                self.emit(jid, 'gateway.interrupted', {'error': 'Hermes 上游流意外结束，可刷新会话查看已保存结果'})
                self._finish(jid, 'interrupted')
        except Exception as exc:
            if flag.is_set():
                self.emit(jid, 'run.cancelled', {'reason': 'cancelled by user'})
                self._finish(jid, 'cancelled')
            else:
                # Do not leak API keys or internal request headers in errors.
                info = f'{type(exc).__name__}: {str(exc)[:180]}'
                self.emit(jid, 'gateway.interrupted', {'error': info})
                self._finish(jid, 'failed', info)
        finally:
            if upstream is not None:
                try:
                    upstream.close()
                except Exception:
                    pass

    def get(self, jid):
        with self.lock, self._db() as db:
            r = db.execute('SELECT id,agent,sid,status,created,updated,error FROM jobs WHERE id=?', (jid,)).fetchone()
            return dict(zip(('id','agent','sid','status','created','updated','error'), r)) if r else None

    def active(self, agent, sid):
        with self.lock, self._db() as db:
            r = db.execute("SELECT id FROM jobs WHERE agent=? AND sid=? AND status='running' ORDER BY created DESC LIMIT 1", (agent, sid)).fetchone()
        return self.get(r[0]) if r else None

    def cancel(self, jid):
        with self.changed:
            flag = self.cancel_flags.get(jid)
            if flag:
                flag.set()
                run = self.run_ids.get(jid)
                # urllib responses may block in readline; closing their socket wakes them.
                resp = self.upstreams.get(jid)
                if resp is not None:
                    try:
                        sock = getattr(getattr(getattr(resp, 'fp', None), 'raw', None), '_sock', None)
                        if sock:
                            import socket
                            sock.shutdown(socket.SHUT_RDWR)
                    except (OSError, ValueError, AttributeError):
                        pass
                self.changed.notify_all()
            else:
                run = None
        if run:
            # Dropping the SSE socket is transport-only: the API server deliberately lets a
            # disconnected turn finish and persist. Ask the run itself to stop, or the agent
            # keeps burning tokens after the user pressed 停止.
            threading.Thread(target=self._stop_upstream_run, args=(jid, run),
                             daemon=True, name='hermes-stop-' + jid[:14]).start()
        return flag is not None

    def _stop_upstream_run(self, jid, run):
        run_id, agent = run
        try:
            with self.request_fn('/v1/runs/' + urllib.parse.quote(run_id, safe='') + '/stop',
                                 method='POST', body=b'{}', content_type='application/json',
                                 agent_id=agent, timeout=5) as resp:
                resp.read()
        except Exception as exc:
            self.emit(jid, 'run.stop_unconfirmed',
                      {'error': f'{type(exc).__name__}: {str(exc)[:180]}',
                       'note': '已断开显示流；上游回合可能仍在继续，可在 Hermes 会话中查看'})

    def events(self, jid, after=0):
        with self.lock, self._db() as db:
            return db.execute('SELECT seq,event,payload FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 1000', (jid, after)).fetchall()

    def wait(self, timeout=10):
        with self.changed:
            self.changed.wait(timeout)
