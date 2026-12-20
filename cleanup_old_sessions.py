#!/usr/bin/env python3
"""Clean old local Hermes WebChat sessions, attachments and sidecar metadata.

Default is dry-run. Use --execute to delete.
The Hermes API remains local (default http://127.0.0.1:8642); attachment files
and metadata are stored beside serve.py on this same machine.
"""
import argparse
import json
import os
import time
import urllib.request
from collections import Counter

HOME = os.path.expanduser("~")
ENV_FILE = os.path.join(HOME, ".hermes", ".env")
BASE = os.environ.get("HERMES_API_BASE", "http://127.0.0.1:8642").rstrip("/")
HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "cleanup_old_sessions.log")
UPLOADS = os.path.join(HERE, "uploads")
LOCAL_DATA = os.path.join(HERE, ".localdata")
ATTACHMENTS_DB = os.path.join(LOCAL_DATA, "attachments.json")
SESSION_STATE_DB = os.path.join(LOCAL_DATA, "session_state.json")
RETENTION_DAYS = 180


def load_key():
    key = os.environ.get("API_SERVER_KEY", "")
    if key:
        return key.strip()
    if os.path.exists(ENV_FILE):
        with open(ENV_FILE, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line.startswith("export "):
                    line = line[7:]
                if line.startswith("API_SERVER_KEY="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise SystemExit("no API_SERVER_KEY found (env or ~/.hermes/.env)")


def req(key, path, method="GET", data=None):
    body = None
    headers = {"Authorization": "Bearer " + key}
    if data is not None:
        body = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    r = urllib.request.Request(BASE + path, method=method, headers=headers, data=body)
    with urllib.request.urlopen(r, timeout=30) as resp:
        raw = resp.read()
        return json.loads(raw) if raw.strip() else None


def load_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError, TypeError):
        return default


def save_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def fmt(ts):
    return time.strftime("%Y-%m-%d", time.localtime(ts)) if ts else "?"


def logf(line):
    print(line)
    with open(LOG, "a", encoding="utf-8") as lf:
        lf.write(line + "\n")


def vacuum_streams():
    """Deleting sessions leaves the durable stream ledger full of free pages
    (observed 2026-12-20: 982M file holding 45M of data). VACUUM after every
    EXECUTE run keeps it proportional; integrity is checked first."""
    import sqlite3
    db = os.path.join(LOCAL_DATA, "streams.sqlite3")
    if not os.path.isfile(db):
        return
    try:
        con = sqlite3.connect(db)
        if con.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            logf("  VACUUM skipped: integrity_check failed")
            con.close()
            return
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        con.execute("VACUUM")
        con.close()
        logf(f"  VACUUM streams.sqlite3 -> {os.path.getsize(db)} bytes")
    except Exception as e:
        logf(f"  VACUUM failed: {e}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--execute", action="store_true", help="actually delete (default dry-run)")
    ap.add_argument("--days", type=int, default=RETENTION_DAYS, help="retention window in days")
    args = ap.parse_args()

    key = load_key()
    cutoff = time.time() - args.days * 86400
    mode = "EXECUTE" if args.execute else "DRY-RUN"

    rows = req(key, "/api/sessions").get("data", [])
    live_ids = {s.get("id") for s in rows if s.get("id")}
    old = sorted((s for s in rows if (s.get("last_active") or 0) < cutoff), key=lambda s: s.get("last_active") or 0)
    old_ids = {s["id"] for s in old}

    old_files = []
    if os.path.isdir(UPLOADS):
        for name in os.listdir(UPLOADS):
            p = os.path.join(UPLOADS, name)
            if os.path.isfile(p) and os.path.getmtime(p) < cutoff:
                old_files.append((p, os.path.getmtime(p), os.path.getsize(p)))
        old_files.sort(key=lambda x: x[1])

    attachments = load_json(ATTACHMENTS_DB, {})
    stale_att_ids = []
    for att_id, meta in attachments.items():
        path = meta.get("path", "") if isinstance(meta, dict) else ""
        created = (meta.get("created_at", 0) if isinstance(meta, dict) else 0) or 0
        sid = meta.get("session_id", "") if isinstance(meta, dict) else ""
        if (path and not os.path.isfile(path)) or created < cutoff or (sid and sid in old_ids):
            stale_att_ids.append(att_id)

    states = load_json(SESSION_STATE_DB, {})
    stale_state_ids = [sid for sid in states if sid in old_ids or (sid not in live_ids and (states.get(sid, {}).get("created_at", 0) or 0) < cutoff)]

    logf(
        f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {mode} retention={args.days}d "
        f"sessions old={len(old)} | upload_files old={len(old_files)} | "
        f"attachment_meta stale={len(stale_att_ids)} | session_state stale={len(stale_state_ids)}"
    )
    if old:
        src = Counter(s.get("source", "?") for s in old)
        logf(f"  sessions by source: {dict(src)}")
        for s in old:
            title = (s.get("title") or s.get("preview") or "")[:40]
            logf(f"  SESSION {s['id']}  {s.get('source','?'):10}  last={fmt(s.get('last_active'))}  msgs={s.get('message_count',0)}  {title}")
    for p, mt, sz in old_files:
        logf(f"  FILE {os.path.basename(p)}  mtime={fmt(mt)}  {sz} bytes")
    for att_id in stale_att_ids:
        logf(f"  ATTACHMENT_META {att_id}")
    for sid in stale_state_ids:
        logf(f"  SESSION_STATE {sid}")

    if not (old or old_files or stale_att_ids or stale_state_ids):
        logf("  (nothing to delete)")
        return
    if not args.execute:
        logf("\n(dry-run) re-run with --execute to delete.")
        return

    ok = fail = 0
    for s in old:
        try:
            req(key, "/api/sessions/" + s["id"], method="DELETE")
            ok += 1
            logf(f"  DELETED session {s['id']}")
        except Exception as e:
            fail += 1
            logf(f"  FAILED session {s['id']}: {e}")

    for p, _, _ in old_files:
        try:
            os.remove(p)
            logf(f"  DELETED file {os.path.basename(p)}")
        except Exception as e:
            logf(f"  FAILED file {os.path.basename(p)}: {e}")

    if stale_att_ids:
        for att_id in stale_att_ids:
            attachments.pop(att_id, None)
        save_json(ATTACHMENTS_DB, attachments)
    if stale_state_ids:
        for sid in stale_state_ids:
            states.pop(sid, None)
        save_json(SESSION_STATE_DB, states)
    # groups.json: drop sidebar-group assignments that point at deleted sessions,
    # otherwise group counts stay inflated forever.
    groups_db_path = os.path.join(LOCAL_DATA, "groups.json")
    groups_db = load_json(groups_db_path, {})
    dropped_assign = 0
    if isinstance(groups_db, dict):
        changed = False
        for scope in groups_db.values():
            if not isinstance(scope, dict):
                continue
            gid_set = {g.get("id") for g in scope.get("groups", []) if isinstance(g, dict)}
            assign = scope.get("assign")
            if isinstance(assign, dict):
                for sid in [sid for sid, gid in assign.items()
                            if sid not in live_ids or gid not in gid_set]:
                    assign.pop(sid)
                    changed = changed or True
                    dropped_assign += 1
        if changed:
            save_json(groups_db_path, groups_db)
    # session_links.json: retire sub-links whose session no longer exists
    # (the gateway self-heals on visit, but the sidebar ✕ path is best-effort).
    links_db_path = os.path.join(LOCAL_DATA, "session_links.json")
    links_db = load_json(links_db_path, {})
    dropped_links = 0
    if isinstance(links_db, dict):
        for slug in [slug for slug, v in links_db.items()
                     if not isinstance(v, dict) or v.get("sid") not in live_ids]:
            links_db.pop(slug)
            dropped_links += 1
        if dropped_links:
            save_json(links_db_path, links_db)
    logf(f"  => sessions deleted={ok} failed={fail} group_assign_dropped={dropped_assign} session_links_dropped={dropped_links}")
    vacuum_streams()


if __name__ == "__main__":
    main()
