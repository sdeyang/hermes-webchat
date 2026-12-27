#!/usr/bin/env python3
"""Hermes WebChat local gateway.

This process is intentionally local-first:
- serves chat.html
- proxies /api/* to the local Hermes API server and injects usage.updated SSE events
- keeps the real Hermes API key server-side only
- authenticates browsers with an HttpOnly cookie using a separate web access key
- stores uploaded attachments on this machine and persists attachment metadata locally
- restricts arbitrary local-file downloads to configured roots and uses short-lived signed URLs
- optionally terminates HTTPS itself, or can sit behind a local reverse proxy

No third-party Python packages are required.
"""
from __future__ import annotations

import gzip
import hashlib
import hmac
import http.cookies
import http.server
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from durable_streams import StreamManager, StreamConflict

# Sensitive agent credentials, chat events and attachments must be private to the
# gateway's OS user, including SQLite files and temporary JSON writes.
os.umask(0o077)
DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(DIR, ".localdata")
UPLOADED = os.path.join(DIR, "uploads")
os.makedirs(DATA_DIR, exist_ok=True)
os.makedirs(UPLOADED, exist_ok=True)

PORT = int(os.environ.get("HERMES_WEB_PORT", "8688"))
BIND = os.environ.get("HERMES_WEB_BIND", "127.0.0.1").strip() or "127.0.0.1"
API_BASE = os.environ.get("HERMES_API_BASE", "http://127.0.0.1:8642").rstrip("/")
MAX_UPLOAD = int(os.environ.get("HERMES_MAX_UPLOAD_BYTES", str(1024 * 1024 * 1024)))
COOKIE_NAME = "hermes_web_session"
COOKIE_TTL = int(os.environ.get("HERMES_WEB_SESSION_TTL", str(30 * 86400)))
FILE_TICKET_TTL = int(os.environ.get("HERMES_FILE_TICKET_TTL", "180"))
USAGE_PUSH_INTERVAL = float(os.environ.get("HERMES_USAGE_PUSH_INTERVAL", "0.75"))
TLS_CERT = os.environ.get("HERMES_TLS_CERT", "").strip()
TLS_KEY = os.environ.get("HERMES_TLS_KEY", "").strip()
TLS_ENABLED = bool(TLS_CERT and TLS_KEY)
FORCE_SECURE_COOKIE = os.environ.get("HERMES_FORCE_SECURE_COOKIE", "0") == "1"
ALLOW_INSECURE_LAN = os.environ.get("HERMES_ALLOW_INSECURE_LAN", "0") == "1"

ATTACHMENTS_DB = os.path.join(DATA_DIR, "attachments.json")
SESSION_STATE_DB = os.path.join(DATA_DIR, "session_state.json")
# Session groups (folders) for the webchat sidebar. Stored per agent so every
# device looking at the same Agent sees the same grouping. Deleting a group
# never deletes sessions — its members just become ungrouped.
GROUPS_DB = os.path.join(DATA_DIR, "groups.json")
GROUPS_LOCK = threading.RLock()
GROUP_ID_PATTERN = re.compile(r"^grp_[A-Za-z0-9_-]{1,40}$")
GROUPS_MAX = 12
GROUP_NAME_MAX = 24
# Per-session shareable sub-links: each session can be given a random
# root-level path (https://…/<slug>) that serves the chat page and deep-links
# into that session. The slug is a pointer only — every API call still needs
# the login cookie, so a leaked link leaks nothing.
SESSION_LINKS_DB = os.path.join(DATA_DIR, "session_links.json")
SESSION_LINKS_LOCK = threading.RLock()
SLUG_LEN = 10
# no 0/o/1/i/l: links get read aloud and retyped
SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
SLUG_PATTERN = re.compile(r"^[a-z0-9]{6,16}$")
# single-segment root paths the gateway owns; a slug must never shadow them
RESERVED_SEGMENTS = {"chat", "chat.html", "api", "app", "vendor", "local",
                     "media", "file", "file-ticket", "uploads", "auth",
                     "open", "favicon.ico"}
# Auto-compaction storm guard, persisted across restarts (see _proxy_stream).
COMPACT_GUARD_DB = os.path.join(DATA_DIR, "compact_guard.json")
# 30d window: a stuck loop tab only leaks one real turn per window expiry
# (observed exactly every 6h at 00:52/06:52 with the old 6h window, 11-14).
DIRECT_STREAM_DEDUP_WINDOW = 30 * 24 * 3600.0

# Sidebar session list is capped (top 50) but the 🔍 search covers the WHOLE store:
# a read-only scan of the gateway box's state.db (titles + user/assistant messages).
STATE_DB = os.environ.get("HERMES_STATE_DB", os.path.expanduser("~/.hermes/state.db"))
SEARCH_MAX_RESULTS = 40
SEARCH_SNIPPET_CHARS = 160

def _content_to_text(raw) -> str:
    # DB projection is text-only, but tolerate a JSON content-parts array just in case.
    if isinstance(raw, str):
        return raw
    if isinstance(raw, list):
        return "\n".join(str(p.get("text", "")) for p in raw if isinstance(p, dict) and p.get("type") == "text")
    return str(raw or "")

def _load_compact_guard() -> "dict[str, float]":
    try:
        with open(COMPACT_GUARD_DB, "r", encoding="utf-8") as f:
            raw = json.load(f)
        cutoff = time.time() - DIRECT_STREAM_DEDUP_WINDOW
        return {k: float(v) for k, v in raw.items() if float(v) > cutoff}
    except Exception:
        return {}

def _save_compact_guard(guard: "dict[str, float]") -> None:
    cutoff = time.time() - DIRECT_STREAM_DEDUP_WINDOW
    tmp = COMPACT_GUARD_DB + ".tmp"
    try:
        with STORE_LOCK:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({k: v for k, v in guard.items() if v > cutoff}, f)
            os.replace(tmp, COMPACT_GUARD_DB)
    except OSError:
        pass

_DIRECT_STREAM_DEDUP: "dict[str, float]" = _load_compact_guard()
DEDUP_LOCK = threading.Lock()
# Per-IP login brute-force dampening: wrong keys escalate an exponential
# backoff (0.5s,1s,2s...30s cap) inside a 5-min sliding window; a correct key
# clears the record. nginx (wj15hermes vhost) forwards X-Real-IP/XFF, so the
# gate keys on the real client, not the VPS.
LOGIN_LOCK = threading.Lock()
_LOGIN_FAILS: "dict[str, list]" = {}   # ip -> [count, block_until_mono, last_touch_mono]
LOGIN_FAIL_WINDOW = 300.0
LOGIN_BACKOFF_CAP = 30.0
STORE_LOCK = threading.RLock()
AGENTS_DB = os.path.join(DATA_DIR, "agents.json")
AGENTS_LOCK = threading.RLock()
AGENT_ID_PATTERN = re.compile(r"^[a-zA-Z0-9_-]{1,40}$")
ALLOW_REMOTE_HTTP_AGENTS = os.environ.get("HERMES_ALLOW_REMOTE_HTTP_AGENTS", "0") == "1"
# Multi-agent switching can be turned off for this deployment; the default
# upstream (env-based) agent always keeps working regardless.
MULTI_AGENT = os.environ.get("HERMES_WEB_MULTI_AGENT", "1").strip().lower() not in ("0", "false", "no", "off")



def _load_api_key() -> str:
    key = os.environ.get("API_SERVER_KEY", "").strip()
    if key:
        return key
    envfile = os.path.expanduser("~/.hermes/.env")
    try:
        with open(envfile, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[7:]
                if "=" not in line:
                    continue
                name, _, val = line.partition("=")
                if name.strip() == "API_SERVER_KEY":
                    return val.strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


API_KEY = _load_api_key()
ACCESS_KEY_FILE = os.path.join(DATA_DIR, "access_key")

def _load_or_create_access_key() -> tuple[str, bool]:
    configured = os.environ.get("HERMES_WEB_ACCESS_KEY", "").strip()
    if configured:
        return configured, False
    try:
        with open(ACCESS_KEY_FILE, "r", encoding="utf-8") as f:
            value = f.read().strip()
            if value:
                return value, False
    except OSError:
        pass
    value = secrets.token_urlsafe(24)
    try:
        fd = os.open(ACCESS_KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        with open(ACCESS_KEY_FILE, "r", encoding="utf-8") as f:
            return f.read().strip(), False
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(value + "\n")
    return value, True

# This is intentionally NOT the Hermes API key. Browsers/Android authenticate
# with a separate local-gateway password, while API_SERVER_KEY remains only on
# the machine running this process.
ACCESS_KEY, ACCESS_KEY_CREATED = _load_or_create_access_key()
_SECRET_SOURCE = os.environ.get("HERMES_WEB_SESSION_SECRET", "").strip() or API_KEY
SESSION_SECRET = hashlib.sha256(("hermes-web-gateway-v2\0" + _SECRET_SOURCE).encode()).digest() if _SECRET_SOURCE else b""


def _agents() -> dict:
    # The default upstream continues to follow the existing environment variables.
    agents = {"default": {"id": "default", "name": os.environ.get("HERMES_DEFAULT_AGENT_NAME", "本机 Hermes"),
                          "base": API_BASE, "key": API_KEY}}
    if not MULTI_AGENT:
        return agents
    with AGENTS_LOCK:
        stored = _load_json(AGENTS_DB, {})
    for agent_id, entry in stored.items() if isinstance(stored, dict) else []:
        if agent_id != "default" and AGENT_ID_PATTERN.fullmatch(agent_id) and isinstance(entry, dict):
            agents[agent_id] = dict(entry, id=agent_id)
    return agents


def _agent(agent_id: str) -> dict:
    found = _agents().get(agent_id)
    if not found:
        raise ValueError("Unknown Hermes Agent")
    return found


# Chat-model filter for the dropdown. The gateway catalog is a raw config dump
# and includes entries that cannot serve a chat completion: file-path "models"
# (an unloaded .gguf on a remote llama-server), embedding-only models, and the
# Mixture-of-Agents aggregator (needs underlying provider sources that are not
# configured here — selecting it fails at send time). Offering any of these
# means a selection that 404s, so strip them here and drop any provider left
# without models.
_EMBEDDING_HINTS = ("embedding", "embed-", "bge-", "e5-", "nomic-embed")
# Provider slugs that are aggregators / virtual models, not directly callable.
_NON_CHAT_PROVIDER_SLUGS = frozenset({"moa"})


def _is_chat_model(name: str) -> bool:
    n = (name or "").strip()
    if not n:
        return False
    low = n.lower()
    # File-path style entries are not resolvable model ids on the wire.
    if n.startswith("/") or n.endswith((".gguf", ".safetensors", ".bin", ".ckpt", ".pt")):
        return False
    if any(h in low for h in _EMBEDDING_HINTS):
        return False
    return True


def _filter_chat_models(data: dict) -> dict:
    out = dict(data)
    providers = []
    for p in data.get("providers", []):
        if not isinstance(p, dict):
            continue
        if (p.get("slug") or "") in _NON_CHAT_PROVIDER_SLUGS:
            continue
        models = [m for m in (p.get("models") or []) if _is_chat_model(m)]
        if not models:
            continue
        q = dict(p)
        q["models"] = models
        providers.append(q)
    out["providers"] = providers
    return out


def _agent_public(a: dict) -> dict:
    return {"id": a["id"], "name": a["name"], "base": a["base"], "configured": bool(a.get("key")), "is_default": a["id"] == "default"}


# ---------- model context-window probe (plan B: ask the model endpoint) ----------
# The gateway session API exposes no context_window field, so the ctx meter's
# denominator is a hardcoded default. This probe reads the REAL context window
# from the model's own OpenAI-compatible endpoint (llama-server /v1/models
# returns max_model_len / context_length / meta.n_ctx). It only ever runs
# server-side inside the gateway: the provider API key is resolved from
# ~/.hermes/.env (key_env) and never leaves this process or the JSON reply.
_ENV_CACHE = {"ts": 0.0, "vals": None}
_ENV_CACHE_LOCK = threading.Lock()
_ENV_CACHE_TTL = 60.0


def _hermes_env_vars() -> dict:
    """Parse ~/.hermes/.env (KEY=*** lines) with a 60s TTL cache."""
    now = time.time()
    with _ENV_CACHE_LOCK:
        if _ENV_CACHE["vals"] is not None and now - _ENV_CACHE["ts"] < _ENV_CACHE_TTL:
            return _ENV_CACHE["vals"]
    vals = {}
    try:
        with open(os.path.expanduser("~/.hermes/.env"), "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[7:]
                name, sep, val = line.partition("=")
                if sep and name.strip():
                    vals[name.strip()] = val.strip().strip('"').strip("'")
    except OSError:
        pass
    with _ENV_CACHE_LOCK:
        _ENV_CACHE["ts"] = now
        _ENV_CACHE["vals"] = vals
    return vals


def _context_len_from_payload(data) -> int | None:
    """Extract a sane context-window size from an OpenAI-compatible /v1/models payload."""
    rows = data.get("data") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return None
    for m in rows:
        if not isinstance(m, dict):
            continue
        meta = m.get("meta") if isinstance(m.get("meta"), dict) else {}
        limit = m.get("limit") if isinstance(m.get("limit"), dict) else {}
        status = m.get("status") if isinstance(m.get("status"), dict) else {}
        if str(status.get("value") or "").lower() not in ("", "loaded"):
            continue
        for v in (m.get("max_model_len"), m.get("context_length"), m.get("max_context_length"),
                  meta.get("n_ctx"), limit.get("context")):
            if v is None:
                continue
            try:
                n = int(v)
            except (TypeError, ValueError):
                continue
            if 1024 <= n <= 100_000_000:
                return n
    return None


def _resolve_provider_for_model(catalog, model: str):
    """Find the provider slug whose model list contains `model` (first match)."""
    providers = catalog.get("providers") if isinstance(catalog, dict) else None
    for p in providers if isinstance(providers, list) else []:
        if isinstance(p, dict) and model in (p.get("models") or []):
            return str(p.get("slug") or "")
    return ""


def _current_endpoint_provider(catalog):
    """The is_current user-config provider that has an api_url (probe fallback).

    Used when the model is not listed under any provider (e.g. a stale
    default_model that the endpoint no longer loads): the endpoint's context
    window is a property of the loaded model set, so probing the current
    endpoint still yields the right n_ctx.
    """
    providers = catalog.get("providers") if isinstance(catalog, dict) else None
    for p in providers if isinstance(providers, list) else []:
        if isinstance(p, dict) and p.get("is_current") and p.get("is_user_defined") \
                and str(p.get("api_url") or p.get("base_url") or "").strip():
            return str(p.get("slug") or "")
    return ""


# ---------- default-model write path (model-default-20261206) ----------
# POST /local/model-default sets the gateway's GLOBAL default model by writing
# ~/.hermes/config.yaml through `hermes config set` — the supported write path
# (schema validation, config backup, managed-config gate); serve.py never
# hand-edits the YAML. The gateway's load_config() caches on the file's
# mtime/size signature and _create_agent re-resolves model.default per agent
# build, so the new default lands on the NEXT turn without a gateway restart.
# The requested model must exist in the live /api/model/options catalog:
# unknown ids fail closed with 400, so a typo can never brick the default.

_HERMES_BIN: str | None = None


def _hermes_config_set(key: str, value: str) -> tuple[bool, str]:
    """Run `hermes config set <key> <value>`; return (ok, combined output tail)."""
    global _HERMES_BIN
    if _HERMES_BIN is None:
        import shutil
        _HERMES_BIN = shutil.which("hermes") or ""
    if not _HERMES_BIN:
        return False, "hermes CLI not found on PATH"
    import subprocess
    try:
        p = subprocess.run([_HERMES_BIN, "config", "set", key, value],
                           capture_output=True, text=True, timeout=30)
    except Exception as e:
        return False, f"hermes config set failed: {e}"
    out = ((p.stdout or "") + "\n" + (p.stderr or "")).strip()
    return p.returncode == 0, out[-600:]


def _config_provider_context_length(provider_slug: str):
    """Read providers.<slug>.context_length from ~/.hermes/config.yaml (or None)."""
    cfg_path = os.path.expanduser("~/.hermes/config.yaml")
    try:
        import yaml
        with open(cfg_path, "r", encoding="utf-8") as f:
            cfg = yaml.safe_load(f)
        providers = cfg.get("providers") if isinstance(cfg, dict) else None
        entry = providers.get(provider_slug) if isinstance(providers, dict) else None
        if isinstance(entry, dict) and entry.get("context_length") is not None:
            return int(entry["context_length"])
    except Exception:
        pass
    return None


def _probe_model_context(agent_id: str, provider_slug: str, model: str):
    """Return (context_length, source, provider) for a catalog model.

    provider_slug may be empty: the provider is then resolved from the gateway
    catalog (first provider whose model list contains `model`). source is
    'probe' on success; never raises.
    """
    try:
        with _backend_request("/api/model/options", agent_id=agent_id, timeout=15) as resp:
            catalog = json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        return None, f"catalog unavailable: {e}", provider_slug
    if not provider_slug:
        provider_slug = _resolve_provider_for_model(catalog, model)
        if not provider_slug:
            # Model not listed under any provider (stale default_model etc.):
            # fall back to the current endpoint provider — its loaded model set
            # determines n_ctx, and the probe below matches on the model id.
            provider_slug = _current_endpoint_provider(catalog)
    providers = catalog.get("providers") if isinstance(catalog, dict) else None
    prov = None
    for p in providers if isinstance(providers, list) else []:
        if isinstance(p, dict) and (p.get("slug") or "") == provider_slug:
            prov = p
            break
    if prov is None:
        return None, "provider not in catalog", provider_slug
    api_url = str(prov.get("api_url") or prov.get("base_url") or "").strip()
    # The gateway catalog does not expose key_env; read it from config.yaml.
    # config.yaml is the single source of truth for provider credentials.
    key_env = _config_provider_key_env(provider_slug)
    key = ""
    if key_env:
        key = os.environ.get(key_env, "").strip() or _hermes_env_vars().get(key_env, "").strip()
    if not api_url or not key:
        return None, "provider has no api_url/key_env", provider_slug
    # Strip a trailing /v1 so /v1/models works whether api_url already ends
    # with /v1 or not. The key never leaves this process.
    base = api_url.rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    req = urllib.request.Request(base + "/v1/models", method="GET",
                                 headers={"Authorization": "Bearer " + key, "Accept-Encoding": "identity"})
    try:
        with NO_REDIRECT_OPENER.open(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        return None, f"probe failed: {e}", provider_slug
    rows = data.get("data") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return None, "unexpected probe payload", provider_slug
    for m in rows:
        if isinstance(m, dict) and (m.get("id") or "") == model:
            n = _context_len_from_payload({"data": [m]})
            if n:
                return n, "probe", provider_slug
    # Exact model not loaded on the endpoint: take the window of any loaded
    # model on the same endpoint (n_ctx is a property of the loaded set).
    if not provider_slug:
        # model-only lookup already failed everywhere; nothing more to try
        return None, "model not in probe payload", provider_slug
    n = _context_len_from_payload(data)
    if n:
        return n, "probe-endpoint", provider_slug
    return None, "model not in probe payload", provider_slug


_CONFIG_CACHE = {}
_CONFIG_CACHE_LOCK = threading.Lock()


def _config_provider_key_env(provider_slug: str) -> str:
    """Read providers.<slug>.key_env from ~/.hermes/config.yaml (per-slug cache).

    The gateway /api/model/options catalog does not expose key_env, so we read
    it directly from the config file. This is a read-only operation; the key
    VALUE is never stored here — only the env var NAME. PyYAML is used when
    available; a regex fallback keeps serve.py working on stdlib-only boxes.
    """
    with _CONFIG_CACHE_LOCK:
        if provider_slug in _CONFIG_CACHE:
            return _CONFIG_CACHE[provider_slug]
    result = ""
    cfg_path = os.path.expanduser("~/.hermes/config.yaml")
    try:
        import yaml
        with open(cfg_path, "r", encoding="utf-8") as f:
            cfg = yaml.safe_load(f)
        providers = cfg.get("providers") if isinstance(cfg, dict) else None
        if isinstance(providers, dict):
            entry = providers.get(provider_slug)
            if isinstance(entry, dict):
                result = str(entry.get("key_env") or "").strip()
    except ImportError:
        # stdlib fallback: find the "  <slug>:" line inside the providers:
        # block, then the key_env: line within its indented block.
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                lines = f.read().splitlines()
        except OSError:
            lines = []
        in_providers = False
        in_entry = False
        for line in lines:
            stripped = line.lstrip(" ")
            indent = len(line) - len(stripped)
            if not stripped or stripped.startswith("#"):
                continue
            if indent == 0:
                in_providers = stripped == "providers:"
                in_entry = False
                continue
            if not in_providers:
                continue
            if indent == 2 and stripped.endswith(":"):
                in_entry = stripped[:-1] == provider_slug
                continue
            if in_entry and indent > 2 and ":" in stripped:
                name, _, val = stripped.partition(":")
                if name.strip() == "key_env":
                    result = val.strip().strip('"').strip("'")
                    break
    except Exception:
        pass
    with _CONFIG_CACHE_LOCK:
        _CONFIG_CACHE[provider_slug] = result
    return result


def _validate_agent_url(raw: str) -> str:
    url = urllib.parse.urlsplit(str(raw).strip())
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ("", "/"):
        raise ValueError("Agent URL 必须是 http(s)://主机:端口，不可带账号、路径或查询参数")
    try:
        url.port
    except ValueError:
        raise ValueError("无效端口")
    try:
        host = ipaddress.ip_address(url.hostname)
        loopback = host.is_loopback
    except ValueError:
        loopback = url.hostname.lower() == "localhost"
    if url.scheme == "http" and not loopback and not ALLOW_REMOTE_HTTP_AGENTS:
        raise ValueError("远程 Agent 必须使用 HTTPS；可信私网 HTTP 需显式启用 HERMES_ALLOW_REMOTE_HTTP_AGENTS=1")
    return urllib.parse.urlunsplit((url.scheme, url.netloc, "", "", "")).rstrip("/")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirect)


def _safe_name(name: str) -> str:
    name = (name or "").replace("\\", "/").split("/")[-1].strip()
    name = re.sub(r"[^A-Za-z0-9._\-\u4e00-\u9fff]", "_", name)
    return (name[:120] or "file").lstrip(".") or "file"


def _save_private_json(path: str, value):
    _save_json(path, value)
    os.chmod(path, 0o600)


def _load_json(path: str, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            value = json.load(f)
            return value
    except (OSError, ValueError, TypeError):
        return default


def _save_json(path: str, value) -> None:
    tmp = path + ".tmp"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _attachment_get(att_id: str):
    with STORE_LOCK:
        return _load_json(ATTACHMENTS_DB, {}).get(att_id)


def _attachment_put(meta: dict) -> None:
    with STORE_LOCK:
        db = _load_json(ATTACHMENTS_DB, {})
        db[meta["id"]] = meta
        _save_json(ATTACHMENTS_DB, db)


def _session_state_get(sid: str) -> dict:
    with STORE_LOCK:
        return _load_json(SESSION_STATE_DB, {}).get(sid, {})


def _session_state_put(sid: str, value: dict) -> None:
    with STORE_LOCK:
        db = _load_json(SESSION_STATE_DB, {})
        if value:
            db[sid] = value
        else:
            db.pop(sid, None)
        _save_json(SESSION_STATE_DB, db)


# ---------- session groups (sidebar folders) ----------
def _groups_load(aid: str) -> dict:
    with GROUPS_LOCK:
        db = _load_json(GROUPS_DB, {})
    # One scope key per agent: sessions of different Agents are separate namespaces.
    scope = db.get(aid) if isinstance(db, dict) else None
    if not isinstance(scope, dict) or not isinstance(scope.get("groups"), list):
        return {"groups": [], "assign": {}}
    assign = scope.get("assign") if isinstance(scope.get("assign"), dict) else {}
    groups = [g for g in scope["groups"] if isinstance(g, dict) and GROUP_ID_PATTERN.fullmatch(str(g.get("id", "")))]
    return {"groups": groups, "assign": assign}


def _groups_save(aid: str, data: dict) -> None:
    with GROUPS_LOCK:
        db = _load_json(GROUPS_DB, {})
        if not isinstance(db, dict):
            db = {}
        db[aid] = data
        _save_private_json(GROUPS_DB, db)


def _groups_public(data: dict) -> list:
    out = []
    for g in data["groups"]:
        cnt = sum(1 for sid, gid in data["assign"].items() if gid == g["id"])
        out.append({"id": g["id"], "name": str(g.get("name", ""))[:GROUP_NAME_MAX],
                    "collapsed": bool(g.get("collapsed")), "order": int(g.get("order", 0) or 0),
                    "count": cnt})
    out.sort(key=lambda g: (g["order"], g["name"]))
    return out


# ---------- per-session sub-links (random root path -> session) ----------
def _links_load() -> dict:
    with SESSION_LINKS_LOCK:
        db = _load_json(SESSION_LINKS_DB, {})
    return {k: v for k, v in db.items() if isinstance(v, dict)} if isinstance(db, dict) else {}


def _links_save(db: dict) -> None:
    with SESSION_LINKS_LOCK:
        _save_private_json(SESSION_LINKS_DB, db)


def _links_for_sid(db: dict, sid: str, agent: str) -> list:
    return [slug for slug, v in db.items()
            if v.get("sid") == sid and str(v.get("agent", "default")) == agent]


def _links_new_slug(db: dict) -> str:
    while True:
        slug = "".join(secrets.choice(SLUG_ALPHABET) for _ in range(SLUG_LEN))
        if slug not in RESERVED_SEGMENTS and slug not in db:
            return slug


def _session_exists(sid: str) -> bool:
    # Cheap existence check against the gateway's own session store, so a link
    # can never be minted for a session that does not exist (or was deleted).
    if not sid or len(sid) > 200:
        return False
    try:
        con = sqlite3.connect("file:" + urllib.parse.quote(STATE_DB) + "?mode=ro",
                              uri=True, timeout=3)
    except sqlite3.Error:
        return True  # store unreadable: don't block link creation
    try:
        row = con.execute("SELECT 1 FROM sessions WHERE id=? LIMIT 1", (sid,)).fetchone()
        return row is not None
    except sqlite3.Error:
        return True
    finally:
        con.close()


def _canonical(path: str) -> str:
    return os.path.realpath(os.path.abspath(os.path.expanduser(path)))


def _allowed_roots() -> list[str]:
    roots = [UPLOADED]
    env_roots = os.environ.get("HERMES_FILE_ROOTS", "")
    if env_roots:
        roots.extend(x for x in env_roots.split(os.pathsep) if x.strip())
    workspace = os.environ.get("HERMES_WORKSPACE", "").strip()
    if workspace:
        roots.append(workspace)
    # Convenience roots are deliberately narrow; the whole home directory and
    # ~/.hermes are never enabled implicitly because they may contain secrets.
    for candidate in ("~/Hermes", "~/hermes", "~/Downloads", "~/Documents", "~/Desktop"):
        p = os.path.expanduser(candidate)
        if os.path.isdir(p):
            roots.append(p)
    out = []
    for root in roots:
        try:
            c = _canonical(root)
            if c not in out:
                out.append(c)
        except Exception:
            pass
    return out


ALLOWED_ROOTS = _allowed_roots()

# ~/.hermes holds API keys and session state; even when the home directory is
# an allowed root, this subtree is never downloadable over the web gateway.
_DENY_ROOTS = [_canonical(os.path.expanduser("~/.hermes"))]


def _is_allowed_file(path: str) -> tuple[bool, str]:
    target = _canonical(path)
    if not os.path.isfile(target):
        return False, target
    for root in _DENY_ROOTS:
        try:
            if os.path.commonpath([target, root]) == root:
                return False, target
        except ValueError:
            continue
    for root in ALLOWED_ROOTS:
        try:
            if os.path.commonpath([target, root]) == root:
                return True, target
        except ValueError:
            continue
    return False, target


def _sign(parts: list[str]) -> str:
    if not SESSION_SECRET:
        return ""
    raw = "\n".join(parts).encode("utf-8")
    return hmac.new(SESSION_SECRET, raw, hashlib.sha256).hexdigest()


def _make_cookie() -> str:
    exp = int(time.time()) + COOKIE_TTL
    nonce = secrets.token_urlsafe(12)
    sig = _sign(["session", str(exp), nonce])
    return f"{exp}.{nonce}.{sig}"


def _verify_cookie(value: str) -> bool:
    try:
        exp_s, nonce, sig = value.split(".", 2)
        exp = int(exp_s)
    except (ValueError, TypeError):
        return False
    if exp < int(time.time()) or exp > int(time.time()) + COOKIE_TTL + 60:
        return False
    expected = _sign(["session", str(exp), nonce])
    return bool(expected and hmac.compare_digest(sig, expected))


def _make_file_ticket(target: str) -> tuple[int, str]:
    exp = int(time.time()) + FILE_TICKET_TTL
    sig = _sign(["file", str(exp), target])
    return exp, sig


def _verify_file_ticket(target: str, exp_s: str, sig: str) -> bool:
    try:
        exp = int(exp_s)
    except (ValueError, TypeError):
        return False
    now = int(time.time())
    if exp < now or exp > now + FILE_TICKET_TTL + 60:
        return False
    expected = _sign(["file", str(exp), target])
    return bool(expected and hmac.compare_digest(sig or "", expected))


def _is_loopback_bind(host: str) -> bool:
    if host.lower() in ("localhost", "::1"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _usage_payload(obj: dict) -> dict:
    if not isinstance(obj, dict):
        return {}
    # Some API shapes wrap the session.
    src = obj.get("session") if isinstance(obj.get("session"), dict) else obj
    keys = (
        "last_input_tokens", "last_output_tokens", "context_tokens",
        "context_used_tokens", "current_context_tokens", "context_window",
        "context_window_tokens", "max_context_tokens", "context_length",
        "model_context_window", "input_tokens", "output_tokens",
        "cache_read_tokens", "cache_write_tokens", "api_call_count",  # ctxfix-20261227: cumulative-delta last-prompt derivation
    )
    return {k: src[k] for k in keys if k in src and src[k] is not None}


def _backend_request(path: str, method: str = "GET", body: bytes | None = None, content_type: str | None = None, agent_id: str = "default", timeout: float = 300):
    cfg = _agent(agent_id)
    if not cfg.get("key"):
        raise RuntimeError("Selected Agent API key not configured")
    headers = {"Authorization": "Bearer " + cfg["key"], "Accept-Encoding": "identity"}
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(cfg["base"] + path, method=method, headers=headers, data=body)
    # Never forward a bearer token to a redirected destination.
    return NO_REDIRECT_OPENER.open(req, timeout=timeout)


STREAMS = StreamManager(os.path.join(DATA_DIR, "streams.sqlite3"), _backend_request,
                        lambda sid, agent_id: _usage_from_agent(sid, agent_id), USAGE_PUSH_INTERVAL)


def _usage_from_agent(sid: str, agent_id: str) -> dict:
    try:
        with _backend_request("/api/sessions/" + urllib.parse.quote(sid, safe=""), agent_id=agent_id, timeout=5) as resp:
            return _usage_payload(json.loads(resp.read().decode("utf-8")))
    except Exception:
        return {}


class Handler(http.server.SimpleHTTPRequestHandler):
    server_version = "HermesLocalGateway/2.0"
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIR, **kwargs)

    # ---------- common helpers ----------
    def _cookies(self):
        c = http.cookies.SimpleCookie()
        try:
            c.load(self.headers.get("Cookie", ""))
        except http.cookies.CookieError:
            pass
        return c

    def _authed(self) -> bool:
        morsel = self._cookies().get(COOKIE_NAME)
        return bool(morsel and _verify_cookie(morsel.value))

    def _require_auth(self) -> bool:
        if self._authed():
            return True
        self._json(401, {"error": "authentication required", "code": "auth_required"})
        return False

    def _read_body(self, cap: int = 8 * 1024 * 1024) -> bytes:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length < 0 or length > cap:
            raise ValueError("request body too large")
        return self.rfile.read(length) if length else b""

    def _json_body(self) -> dict:
        raw = self._read_body()
        if not raw:
            return {}
        val = json.loads(raw.decode("utf-8"))
        if not isinstance(val, dict):
            raise ValueError("JSON object required")
        return val

    def _security_headers(self):
        super().send_header("X-Content-Type-Options", "nosniff")
        super().send_header("Referrer-Policy", "no-referrer")
        super().send_header("X-Frame-Options", "DENY")
        super().send_header(
            "Content-Security-Policy",
            # no 'unsafe-inline' for scripts: chat.html's inline scripts were
            # extracted to app/boot.js + app/app.js (2026-11-17). style-src
            # keeps 'unsafe-inline' for the <style> block + a handful of style=
            # attributes; script injection is what this header must stop.
            "default-src 'self'; connect-src 'self'; img-src 'self' data: blob: http: https:; "
            "media-src 'self' data: blob: http: https:; style-src 'self' 'unsafe-inline'; "
            "script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
        )

    def send_header(self, keyword, value):
        super().send_header(keyword, value)
        if keyword.lower() == "content-type" and getattr(self, "_no_store", True):
            super().send_header("Cache-Control", "no-store, max-age=0, no-cache")

    def handle_one_request(self):
        # Keep-alive reuses this handler instance: reset the per-request
        # no-store default (vendor routes opt out; everything else keeps it).
        self._no_store = True
        super().handle_one_request()

    def end_headers(self):
        self._security_headers()
        super().end_headers()

    def _json(self, code: int, obj: dict, extra_headers: dict | None = None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    # ---------- auth ----------
    def _auth_status(self):
        self._json(200, {
            "authenticated": self._authed(),
            "access_key_configured": bool(ACCESS_KEY),
            "https": TLS_ENABLED or FORCE_SECURE_COOKIE,
        })

    def _client_ip(self) -> str:
        # Public traffic arrives via nginx (location / sets X-Real-IP from
        # $remote_addr, overwriting any client-supplied value); direct/LAN
        # clients have no such header and fall back to the socket peer.
        rip = (self.headers.get("X-Real-IP") or "").strip()
        if rip:
            return rip
        xff = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
        return xff or (self.client_address[0] if self.client_address else "?")

    def _login_fail_backoff(self) -> float:
        ip = self._client_ip()
        now = time.monotonic()
        with LOGIN_LOCK:
            if len(_LOGIN_FAILS) > 1000:  # cheap prune of stale windows
                for k in [k for k, v in _LOGIN_FAILS.items() if now - v[2] > LOGIN_FAIL_WINDOW]:
                    _LOGIN_FAILS.pop(k, None)
            rec = _LOGIN_FAILS.get(ip)
            if not rec or now - rec[2] > LOGIN_FAIL_WINDOW:
                rec = [0, 0.0, now]
            rec[0] += 1
            rec[2] = now
            delay = min(0.5 * (2 ** (rec[0] - 1)), LOGIN_BACKOFF_CAP)
            rec[1] = now + delay
            _LOGIN_FAILS[ip] = rec
        time.sleep(delay)  # outside the lock: don't serialize unrelated logins

    def _auth_login(self):
        try:
            body = self._json_body()
        except Exception as e:
            self._json(400, {"error": str(e)})
            return
        provided = str(body.get("key", ""))
        # bytes compare accepts non-ASCII; str compare raises TypeError and
        # kills the response before any status is written (nginx 502).
        if not ACCESS_KEY or not hmac.compare_digest(provided.encode("utf-8"), ACCESS_KEY.encode("utf-8")):
            self._login_fail_backoff()  # per-IP exponential backoff (0.5s..30s)
            self._json(403, {"error": "invalid access key"})
            return
        with LOGIN_LOCK:
            _LOGIN_FAILS.pop(self._client_ip(), None)
        cookie = f"{COOKIE_NAME}={_make_cookie()}; Path=/; Max-Age={COOKIE_TTL}; HttpOnly; SameSite=Strict"
        if TLS_ENABLED or FORCE_SECURE_COOKIE:
            cookie += "; Secure"
        self._json(200, {"ok": True}, {"Set-Cookie": cookie})

    def _auth_logout(self):
        cookie = f"{COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"
        if TLS_ENABLED or FORCE_SECURE_COOKIE:
            cookie += "; Secure"
        self._json(200, {"ok": True}, {"Set-Cookie": cookie})

    # ---------- configured Agent connections ----------
    def _agent_routes(self, method: str):
        if not self._require_auth():
            return
        parsed = urllib.parse.urlsplit(self.path)
        if method == "GET":
            if parsed.path == "/local/agents":
                return self._json(200, {"agents": [_agent_public(a) for a in _agents().values()]})
            aid = (urllib.parse.parse_qs(parsed.query).get("id") or ["default"])[0]
            try:
                with _backend_request("/api/sessions", agent_id=aid, timeout=4) as resp:
                    resp.read(1024)
                return self._json(200, {"ok": True, "id": aid})
            except Exception:
                return self._json(200, {"ok": False, "id": aid})
        if not MULTI_AGENT:
            return self._json(400, {"error": "多 Agent 模式已在网关关闭（HERMES_WEB_MULTI_AGENT=0）"})
        try:
            data = self._json_body()
            aid = str(data.get("id", "")).strip()
            if method == "DELETE":
                if aid == "default":
                    raise ValueError("不能删除默认 Agent")
                with AGENTS_LOCK:
                    stored = _load_json(AGENTS_DB, {})
                    if aid not in stored:
                        raise ValueError("Agent 不存在")
                    stored.pop(aid)
                    _save_private_json(AGENTS_DB, stored)
                return self._json(200, {"ok": True})
            if not AGENT_ID_PATTERN.fullmatch(aid) or aid == "default":
                raise ValueError("Agent ID 只能包含英文、数字、下划线或横线，且不能是 default")
            name = str(data.get("name", "")).strip()[:48]
            if not name:
                raise ValueError("Agent 名称不能为空")
            base = _validate_agent_url(data.get("base", ""))
            key = str(data.get("key", "")).strip()
            with AGENTS_LOCK:
                stored = _load_json(AGENTS_DB, {})
                if not isinstance(stored, dict):
                    stored = {}
                if len(stored) >= 16 and aid not in stored:
                    raise ValueError("最多添加 16 个自定义 Agent")
                if not key and aid in stored:
                    key = stored[aid].get("key", "")
                if not key or len(key) > 4096:
                    raise ValueError("请填写该 Agent 的 API_SERVER_KEY")
                stored[aid] = {"name": name, "base": base, "key": key}
                _save_private_json(AGENTS_DB, stored)
            return self._json(200, {"ok": True, "agent": _agent_public(_agent(aid))})
        except (ValueError, TypeError) as exc:
            self._json(400, {"error": str(exc)})

    # ---------- model catalog (proxy of the gateway /api/model/options) ----------
    # Keyed by agent id: each Agent points at its own gateway, so its catalog
    # must not be served from another Agent's cache entry.
    _MODEL_CACHE = {}
    _MODEL_CACHE_LOCK = threading.Lock()

    def _model_routes(self):
        if not self._require_auth():
            return
        parsed = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(parsed.query)
        refresh = (q.get("refresh") or ["0"])[0].lower() in ("1", "true", "yes")
        agent_id = (q.get("agent") or ["default"])[0]
        try:
            _agent(agent_id)
        except ValueError:
            return self._json(404, {"error": "Unknown Agent"})
        now = time.time()
        with Handler._MODEL_CACHE_LOCK:
            cached = Handler._MODEL_CACHE.get(agent_id)
            if not refresh and cached and now - cached["ts"] < 30:
                return self._json(200, cached["data"])
        try:
            with _backend_request("/api/model/options", agent_id=agent_id, timeout=15) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception as e:
            return self._json(502, {"error": "model options unavailable", "detail": str(e)})
        if not isinstance(data, dict) or "providers" not in data:
            return self._json(502, {"error": "unexpected model options payload"})
        data = _filter_chat_models(data)
        with Handler._MODEL_CACHE_LOCK:
            Handler._MODEL_CACHE[agent_id] = {"ts": now, "data": data}
        return self._json(200, data)

    # ---------- model context-window route (plan B probe) ----------
    # GET /local/ctx-max?agent=&provider=&model=  →  {"context_length": N, "source": "probe"}
    # The page calls this whenever the effective model changes so the ctx ring
    # denominator follows the model's REAL window instead of CTX_MAX_DEFAULT.
    # Results are cached per (agent, provider, model) for 10 minutes; a failed
    # probe is cached for 60s so a dead endpoint is not hammered.
    _CTX_CACHE = {}
    _CTX_CACHE_LOCK = threading.Lock()

    def _ctx_routes(self):
        if not self._require_auth():
            return
        parsed = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(parsed.query)
        agent_id = (q.get("agent") or ["default"])[0]
        provider = (q.get("provider") or [""])[0].strip()
        model = (q.get("model") or [""])[0].strip()
        refresh = (q.get("refresh") or ["0"])[0].lower() in ("1", "true", "yes")
        if not model:
            return self._json(400, {"error": "model 参数必填"})
        try:
            _agent(agent_id)
        except ValueError:
            return self._json(404, {"error": "Unknown Agent"})
        key = (agent_id, provider, model)
        now = time.time()
        if not refresh:
            with Handler._CTX_CACHE_LOCK:
                hit = Handler._CTX_CACHE.get(key)
            if hit and now - hit["ts"] < (600 if hit.get("ok") else 60):
                return self._json(200, hit["body"])
        n, source, resolved_provider = _probe_model_context(agent_id, provider, model)
        ok = n is not None
        body = {"context_length": n, "source": source if ok else "unavailable",
                "provider": resolved_provider, "model": model}
        if not ok:
            body["reason"] = source
        with Handler._CTX_CACHE_LOCK:
            Handler._CTX_CACHE[key] = {"ts": now, "ok": ok, "body": body}
        return self._json(200 if ok else 404, body)

    # ---------- set global default model (model-default-20261206) ----------
    # POST /local/model-default {"model":"...","provider":"...","agent":"..."}
    # Writes model.default (plus model.provider when the provider changes) via
    # `hermes config set`, then re-syncs providers.<slug>.context_length from a
    # live probe so the compression threshold follows the new engine's window.
    def _model_default_route(self):
        if not self._require_auth():
            return
        try:
            data = self._json_body()
        except Exception:
            return self._json(400, {"error": "invalid JSON body"})
        agent_id = str(data.get("agent") or "default").strip() or "default"
        model = str(data.get("model") or "").strip()
        provider = str(data.get("provider") or "").strip()
        if not model or len(model) > 200:
            return self._json(400, {"error": "model 参数必填（≤200 字符）"})
        try:
            _agent(agent_id)
        except ValueError:
            return self._json(404, {"error": "Unknown Agent"})
        # Fail closed: the model must be in the live gateway catalog.
        try:
            with _backend_request("/api/model/options", agent_id=agent_id, timeout=15) as resp:
                catalog = json.loads(resp.read().decode("utf-8"))
        except Exception as e:
            return self._json(502, {"error": "model catalog unavailable", "detail": str(e)})
        if not isinstance(catalog, dict):
            return self._json(502, {"error": "unexpected catalog payload"})
        prov_slug = provider or _resolve_provider_for_model(catalog, model)
        listed = False
        provs = catalog.get("providers")
        for p in provs if isinstance(provs, list) else []:
            if isinstance(p, dict) and (p.get("slug") or "") == prov_slug:
                listed = model in (p.get("models") or [])
                break
        if not prov_slug or not listed:
            return self._json(400, {"error": "模型不在当前网关目录中（先点 ⟳ 刷新）",
                                    "model": model, "provider": prov_slug})
        prev_model = str(catalog.get("model") or "")
        prev_provider = str(catalog.get("provider") or "")
        notes = []
        if provider and provider != prev_provider:
            ok, out = _hermes_config_set("model.provider", provider)
            if not ok:
                return self._json(500, {"error": "写入 model.provider 失败", "detail": out})
            notes.append("provider: %s → %s" % (prev_provider or "-", provider))
        ok, out = _hermes_config_set("model.default", model)
        if not ok:
            return self._json(500, {"error": "写入 model.default 失败", "detail": out})
        # Keep providers.<slug>.context_length honest for the new default:
        # entry-level context_length backs EVERY model of the provider entry,
        # so a stale value mis-places the compression threshold (400s from the
        # engine before Hermes compacts). Only rewrite when the probe wins and
        # the value actually differs.
        n, source, resolved = _probe_model_context(agent_id, prov_slug, model)
        cur_ctx = _config_provider_context_length(prov_slug)
        if n and cur_ctx is not None and n != cur_ctx:
            ok, out = _hermes_config_set("providers.%s.context_length" % prov_slug, str(n))
            if ok:
                notes.append("context_length: %s → %s（实测）" % (cur_ctx, n))
            else:
                notes.append("context_length 更新失败，请手动核对：%s" % out)
        elif n and cur_ctx is None:
            notes.append("context_length 未设置，实测 %s（Hermes 自动探测）" % n)
        with Handler._MODEL_CACHE_LOCK:
            Handler._MODEL_CACHE.pop(agent_id, None)
        return self._json(200, {"ok": True, "model": model, "provider": prov_slug,
                                "previous": {"model": prev_model, "provider": prev_provider},
                                "context_length": n, "context_source": source,
                                "notes": notes})

    # ---------- durable streams ----------
    def _stream_routes(self, method: str):
        if not self._require_auth():
            return
        parsed = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(parsed.query)
        if method == "GET":
            if parsed.path == "/local/streams/active":
                aid = (q.get("agent") or ["default"])[0]
                sid = (q.get("sid") or [""])[0]
                try:
                    _agent(aid)
                except ValueError:
                    return self._json(404, {"error": "Unknown Agent"})
                return self._json(200, {"job": STREAMS.active(aid, sid)})
            if parsed.path == "/local/streams/events":
                jid = (q.get("job") or [""])[0]
                job = STREAMS.get(jid)
                if not job:
                    return self._json(404, {"error": "job not found"})
                try:
                    after = max(0, int((q.get("after") or ["0"])[0]))
                except ValueError:
                    return self._json(400, {"error": "bad cursor"})
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-store, no-transform")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                try:
                    while True:
                        rows = STREAMS.events(jid, after)
                        for seq, event, payload in rows:
                            self.wfile.write(f"id: {seq}\nevent: {event}\ndata: {payload}\n\n".encode('utf-8'))
                            after = seq
                        if rows:
                            self.wfile.flush()
                        if len(rows) >= 1000:
                            continue
                        status = STREAMS.get(jid)
                        if status is None or status["status"] != "running":
                            break
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
                        STREAMS.wait(3)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                return
            return self._json(404, {"error": "unknown streams route"})
        if method == "POST":
            if parsed.path == "/local/streams":
                try:
                    data = self._json_body()
                    aid = str(data.get("agent", "default"))
                    _agent(aid)
                    jid = STREAMS.create(aid, str(data.get("session_id", "")), data.get("request"), data.get("user_preview"))
                    return self._json(202, {"job_id": jid, "status": "running"})
                except StreamConflict as exc:
                    return self._json(409, {"error": "session already running", "job_id": str(exc)})
                except (ValueError, TypeError) as exc:
                    return self._json(400, {"error": str(exc)})
            if re.fullmatch(r"/local/streams/job_[a-zA-Z0-9_-]+/cancel", parsed.path):
                jid = parsed.path.split('/')[3]
                return self._json(200, {"ok": STREAMS.cancel(jid)})
        return self._json(404, {"error": "unknown streams route"})

    # ---------- session groups (sidebar folders) ----------
    def _group_routes(self, method: str):
        if not self._require_auth():
            return
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        aid = (q.get("agent") or ["default"])[0]
        try:
            _agent(aid)
        except ValueError:
            return self._json(404, {"error": "Unknown Agent"})
        if method == "GET":
            data = _groups_load(aid)
            return self._json(200, {"groups": _groups_public(data), "assign": data["assign"]})
        try:
            body = self._json_body()
            op = str(body.get("op", "")).strip()
            data = _groups_load(aid)
            if op == "create":
                name = str(body.get("name", "")).strip()[:GROUP_NAME_MAX]
                if not name:
                    raise ValueError("分组名称不能为空")
                if any(g.get("name") == name for g in data["groups"]):
                    raise ValueError("已有同名分组")
                if len(data["groups"]) >= GROUPS_MAX:
                    raise ValueError(f"最多 {GROUPS_MAX} 个分组")
                gid = "grp_" + secrets.token_urlsafe(9).replace("-", "").replace("_", "")
                data["groups"].append({"id": gid, "name": name,
                                       "collapsed": False, "order": len(data["groups"])})
            elif op == "rename":
                gid = str(body.get("id", ""))
                name = str(body.get("name", "")).strip()[:GROUP_NAME_MAX]
                g = next((x for x in data["groups"] if x["id"] == gid), None)
                if not g:
                    raise ValueError("分组不存在")
                if not name:
                    raise ValueError("分组名称不能为空")
                if any(x.get("name") == name and x["id"] != gid for x in data["groups"]):
                    raise ValueError("已有同名分组")
                g["name"] = name
            elif op == "collapse":
                gid = str(body.get("id", ""))
                g = next((x for x in data["groups"] if x["id"] == gid), None)
                if not g:
                    raise ValueError("分组不存在")
                g["collapsed"] = bool(body.get("collapsed"))
            elif op == "delete":
                gid = str(body.get("id", ""))
                if not any(x["id"] == gid for x in data["groups"]):
                    raise ValueError("分组不存在")
                # Sessions are NOT deleted — they simply become ungrouped.
                data["groups"] = [x for x in data["groups"] if x["id"] != gid]
                for sid in list(data["assign"]):
                    if data["assign"][sid] == gid:
                        data["assign"].pop(sid)
            elif op == "assign":
                sid = str(body.get("sid", "")).strip()
                gid = str(body.get("group", "")).strip()
                if not sid:
                    raise ValueError("missing sid")
                if gid:
                    if not any(x["id"] == gid for x in data["groups"]):
                        raise ValueError("分组不存在")
                    data["assign"][sid] = gid
                else:
                    data["assign"].pop(sid, None)
            elif op == "reorder":
                ids = body.get("ids")
                if not isinstance(ids, list):
                    raise ValueError("ids must be a list")
                order = {str(v): i for i, v in enumerate(ids)}
                for g in data["groups"]:
                    if g["id"] in order:
                        g["order"] = order[g["id"]]
            else:
                raise ValueError("unknown op")
            _groups_save(aid, data)
            self._json(200, {"ok": True, "groups": _groups_public(data), "assign": data["assign"]})
        except (ValueError, TypeError) as exc:
            self._json(400, {"error": str(exc)})

    # ---------- API proxy ----------
    def _proxy_api(self, method: str):
        if not self._require_auth():
            return
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.urlunsplit(("", "", parsed.path, parsed.query, ""))
        agent_id = (urllib.parse.parse_qs(parsed.query).get("agent") or ["default"])[0]
        try:
            _agent(agent_id)
        except ValueError:
            return self._json(404, {"error": "Unknown Agent"})
        cleanpath = urllib.parse.urlunsplit(("", "", parsed.path, urllib.parse.urlencode([(k,v) for k,values in urllib.parse.parse_qs(parsed.query).items() if k != "agent" for v in values]), ""))
        body = None
        if method in ("POST", "PUT", "PATCH"):
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length > 32 * 1024 * 1024:
                self._json(413, {"error": "API request too large"})
                return
            body = self.rfile.read(length) if length else b""
        ctype = self.headers.get("Content-Type")

        if method == "POST" and re.fullmatch(r"/api/sessions/[^/]+/chat/stream", parsed.path):
            self._proxy_stream(cleanpath, body or b"", ctype or "application/json", agent_id)
            return

        try:
            with _backend_request(cleanpath, method=method, body=body, content_type=ctype, agent_id=agent_id) as resp:
                self._send_maybe_gzip(resp.read(), resp.headers.get("Content-Type", "application/json"), resp.status)
        except urllib.error.HTTPError as e:
            self._send_maybe_gzip(e.read(), e.headers.get("Content-Type", "application/json"), e.code)
        except Exception as e:
            self._json(502, {"error": "local Hermes API unavailable", "detail": str(e)})

    def _wants_gzip(self) -> bool:
        return "gzip" in (self.headers.get("Accept-Encoding") or "").lower()

    def _send_maybe_gzip(self, raw: bytes, ctype: str, status: int):
        # Transcripts and session lists are highly compressible JSON (measured 23.7MB -> 5.2MB
        # across the store); compress here so the frp tunnel and mobile browsers see ~1/4 bytes.
        if ctype.startswith("application/json") and self._wants_gzip() and len(raw) >= 512:
            raw = gzip.compress(raw, 5)
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            try:
                self.wfile.write(raw)
            except BrokenPipeError:
                pass
            return
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except BrokenPipeError:
            pass

    def _query_usage(self, sid: str, agent_id: str = "default") -> dict:
        return _usage_from_agent(sid, agent_id)

    def _write_usage_event(self, usage: dict):
        if not usage:
            return
        payload = json.dumps(usage, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.wfile.write(b"event: usage.updated\n")
        self.wfile.write(b"data: " + payload + b"\n\n")
        self.wfile.flush()

    def _proxy_stream(self, path: str, body: bytes, ctype: str, agent_id: str = "default"):
        sid_match = re.match(r"/api/sessions/([^/]+)/chat/stream", urllib.parse.urlsplit(path).path)
        sid = urllib.parse.unquote(sid_match.group(1)) if sid_match else ""
        # Auto-compaction retry-storm guard (11-13 incident: chat.html re-sent
        # COMPACT_PROMPT into the same session ~49x). Repeats within the dedup
        # window per session are answered locally with a canned summary instead
        # of hitting the agent: the old (unreloaded) frontend then "succeeds",
        # switches to a fresh low-context session, and its loop dies. New
        # chat.html has client-side guards (persisted cooldown + circuit breaker).
        COMPACT_MARKER = '请为“迁移到一个全新会话”生成一份高密度上下文交接摘要'
        try:
            _parsed = json.loads((body or b"").decode("utf-8", "ignore"))
            compact_text = _parsed.get("message", "") if isinstance(_parsed, dict) else ""
        except Exception:
            compact_text = ""
        if COMPACT_MARKER in compact_text:
            key = agent_id + "\x00" + sid
            now = time.time()
            with DEDUP_LOCK:
                prev = _DIRECT_STREAM_DEDUP.get(key)
                blocked = prev is not None and now - prev < DIRECT_STREAM_DEDUP_WINDOW
                if not blocked:
                    _DIRECT_STREAM_DEDUP[key] = now
                    _save_compact_guard(_DIRECT_STREAM_DEDUP)
            if blocked:
                canned = json.dumps({"delta": f"[网关提示] 本次上下文压缩请求已被网关拦截：该会话在 {int(DIRECT_STREAM_DEDUP_WINDOW // 86400)} 天去重窗口内已执行过压缩，不再重复触发。此前工作的关键上下文均已完整记录在 ~/.hermes/docs/memory/STATUS-BOARD.md 与 hermes-webchat skill 中，新会话可直接引用继续。请刷新页面加载修复后的前端(压缩冷却+失败熔断)；如需继续工作请直接输入新的指令。"}, ensure_ascii=False)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(b"event: assistant.delta\ndata: " + canned.encode("utf-8") + b"\n\n")
                self.wfile.write(b"event: done\ndata: {}\n\n")
                self.wfile.flush()
                self.close_connection = True
                return
        try:
            upstream = _backend_request(path, method="POST", body=body, content_type=ctype, agent_id=agent_id)
        except urllib.error.HTTPError as e:
            raw = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", e.headers.get("Content-Type", "text/plain"))
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        except Exception as e:
            self._json(502, {"error": "local Hermes API unavailable", "detail": str(e)})
            return

        self.send_response(getattr(upstream, "status", 200))
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()

        last_usage = None
        last_push = 0.0
        # Push a prompt/context snapshot immediately if the backend has already
        # registered the new call; otherwise the next stream event will retry.
        if sid:
            usage = self._query_usage(sid, agent_id)
            if usage:
                try:
                    self._write_usage_event(usage)
                    last_usage = usage
                    last_push = time.monotonic()
                except BrokenPipeError:
                    upstream.close()
                    return
        try:
            # SSE is line-oriented. Forward every line as soon as it arrives;
            # after each event boundary, opportunistically inject an exact usage
            # snapshot from the local API server. The browser never polls directly.
            while True:
                line = upstream.readline()
                if not line:
                    break
                self.wfile.write(line)
                self.wfile.flush()
                if line in (b"\n", b"\r\n") and sid and time.monotonic() - last_push >= USAGE_PUSH_INTERVAL:
                    usage = self._query_usage(sid, agent_id)
                    if usage and usage != last_usage:
                        self._write_usage_event(usage)
                        last_usage = usage
                    last_push = time.monotonic()
            if sid:
                usage = self._query_usage(sid, agent_id)
                if usage and usage != last_usage:
                    self._write_usage_event(usage)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            upstream.close()
            self.close_connection = True

    # ---------- local attachments ----------
    def _handle_upload(self):
        if not self._require_auth():
            return
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            self._json(400, {"error": "empty body"})
            return
        if length > MAX_UPLOAD:
            self._json(413, {"error": f"file too large (max {MAX_UPLOAD} bytes)"})
            return
        raw_name = self.headers.get("X-Filename", "upload.bin")
        try:
            raw_name = urllib.parse.unquote(raw_name)
        except Exception:
            pass
        fname = _safe_name(raw_name)
        att_id = "att_" + secrets.token_urlsafe(12).replace("-", "").replace("_", "")
        dest_name = f"{int(time.time())}_{att_id}_{fname}"
        dest = os.path.join(UPLOADED, dest_name)
        written = 0
        try:
            with open(dest, "xb") as f:
                while written < length:
                    chunk = self.rfile.read(min(1024 * 1024, length - written))
                    if not chunk:
                        break
                    f.write(chunk)
                    written += len(chunk)
            if written != length:
                raise OSError(f"incomplete upload: {written}/{length}")
        except Exception as e:
            try:
                os.remove(dest)
            except OSError:
                pass
            self._json(500, {"error": str(e)})
            return
        mime = self.headers.get("X-Mime-Type", "").strip() or mimetypes.guess_type(fname)[0] or "application/octet-stream"
        meta = {
            "id": att_id,
            "filename": fname,
            "size": written,
            "mime": mime,
            "path": os.path.abspath(dest),
            "created_at": time.time(),
            "session_id": self.headers.get("X-Session-Id", "").strip(),
        }
        _attachment_put(meta)
        self._json(200, {
            **meta,
            "media_url": "/media/" + urllib.parse.quote(att_id, safe=""),
        })

    def _serve_media(self, att_id: str):
        if not self._require_auth():
            return
        meta = _attachment_get(att_id)
        if not meta:
            self._json(404, {"error": "attachment not found"})
            return
        target = _canonical(meta.get("path", ""))
        upload_root = _canonical(UPLOADED)
        try:
            inside = os.path.commonpath([target, upload_root]) == upload_root
        except ValueError:
            inside = False
        if not inside or not os.path.isfile(target):
            self._json(404, {"error": "attachment file missing"})
            return
        self._stream_file(target, inline=True, filename=meta.get("filename"), mime=meta.get("mime"))

    def _search_route(self):
        # Whole-store search over the gateway box's own session DB. Local-only by design:
        # remote Agents would need their own gateway to search itself (not implemented).
        if not self._require_auth():
            return
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        q = (qs.get("q") or [""])[0].strip()
        agent_id = (qs.get("agent") or ["default"])[0]
        if agent_id != "default":
            return self._json(503, {"error": "search unavailable",
                                    "detail": "\u8fdc\u7a0b Agent \u4e0d\u652f\u6301\u7f51\u5173\u4fa7\u641c\u7d22\uff0c\u8bf7\u5728\u8be5\u673a\u5668\u4e0a\u641c\u7d22"})
        if len(q) < 2:
            return self._json(400, {"error": "query too short"})
        uri = "file:" + urllib.parse.quote(STATE_DB) + "?mode=ro"
        try:
            con = sqlite3.connect(uri, uri=True, timeout=3)
        except sqlite3.Error as e:
            return self._json(503, {"error": "search unavailable", "detail": str(e)})
        try:
            con.text_factory = str
            con.row_factory = sqlite3.Row
            # sessions has NO last_active column; the API-exposed sort key is
            # COALESCE(last_activity_at, started_at) (idx_sessions_effective_activity).
            # LOWER() because SQLite LIKE only case-folds ASCII.
            like = "%" + q.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
            titles = con.execute(
                "SELECT id, title, source, message_count,"
                " COALESCE(last_activity_at, started_at) AS la FROM sessions"
                " WHERE hidden = 0 AND archived = 0 AND LOWER(title) LIKE ? ESCAPE '\\'"
                " ORDER BY COALESCE(last_activity_at, started_at) DESC LIMIT ?",
                (like, SEARCH_MAX_RESULTS)).fetchall()
            found = {}
            for r in titles:
                found[r["id"]] = {"id": r["id"], "title": r["title"] or "", "source": r["source"],
                                  "message_count": r["message_count"] or 0,
                                  "last_active": r["la"] or 0, "hits": [], "hits_total": 0,
                                  "match_title": True}
            # Message-body matches: newest first; only user/assistant rows (tool rows are noise);
            # keep up to 3 snippets per session. Prefer the core's trigram FTS index
            # (messages_fts_trigram, maintained by state.db triggers): a LIKE full-scan of a
            # 270MB+ messages table is ~70ms now but only grows. The trigram phrase match is a
            # SUPERSET of literal matches, so every candidate is verified with a literal find().
            rows = None
            if len(q) >= 3:
                try:
                    rows = con.execute(
                        "SELECT m.session_id AS sid, s.title AS title, s.source AS source,"
                        " s.message_count AS mc, COALESCE(s.last_activity_at, s.started_at) AS la,"
                        " m.role AS role, m.timestamp AS ts, m.content AS content"
                        " FROM messages_fts_trigram f JOIN messages m ON m.id = f.rowid"
                        " JOIN sessions s ON s.id = m.session_id"
                        " WHERE messages_fts_trigram MATCH ? AND m.active = 1"
                        " AND m.role IN ('user','assistant')"
                        " AND s.hidden = 0 AND s.archived = 0 ORDER BY m.id DESC LIMIT 400",
                        ('"' + q.replace('"', '""') + '"',)).fetchall()
                except sqlite3.Error:
                    rows = None  # FTS missing/corrupt on an older DB -> fall back to the scan
            if rows is None:
                rows = con.execute(
                    "SELECT m.session_id AS sid, s.title AS title, s.source AS source,"
                    " s.message_count AS mc, COALESCE(s.last_activity_at, s.started_at) AS la,"
                    " m.role AS role, m.timestamp AS ts, m.content AS content"
                    " FROM messages m JOIN sessions s ON s.id = m.session_id"
                    " WHERE LOWER(m.content) LIKE ? ESCAPE '\\' AND m.active = 1"
                    " AND m.role IN ('user','assistant')"
                    " AND s.hidden = 0 AND s.archived = 0 ORDER BY m.id DESC LIMIT 400",
                    (like,)).fetchall()
            ql = q.lower()
            for r in rows:
                raw = r["content"]
                body = _content_to_text(raw) if raw is not None else ""
                pos = body.lower().find(ql)
                if pos < 0:
                    continue  # tokenized-match artifact, not a literal hit
                e = found.get(r["sid"])
                if e is None:
                    e = {"id": r["sid"], "title": r["title"] or "", "source": r["source"],
                         "message_count": r["mc"] or 0, "last_active": r["la"] or 0,
                         "hits": [], "hits_total": 0}
                    found[r["sid"]] = e
                e["hits_total"] += 1
                if len(e["hits"]) >= 3:
                    continue
                half = SEARCH_SNIPPET_CHARS // 2
                s0 = max(0, pos - half)
                s1 = min(len(body), pos + len(q) + half)
                snippet = body[s0:s1].replace("\n", " ").strip()
                if s0 > 0:
                    snippet = "\u2026" + snippet
                if s1 < len(body):
                    snippet += "\u2026"
                e["hits"].append({"role": r["role"], "ts": r["ts"], "snippet": snippet})
            items = sorted(found.values(), key=lambda x: -(x["last_active"] or 0))[:SEARCH_MAX_RESULTS]
            return self._json(200, {"query": q, "results": items})
        except sqlite3.Error as e:
            return self._json(503, {"error": "search failed", "detail": str(e)})
        finally:
            con.close()

    def _attachment_query(self):
        if not self._require_auth():
            return
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        ids = []
        for raw in q.get("ids", []):
            ids.extend(x for x in raw.split(",") if x)
        ids = ids[:200]
        with STORE_LOCK:
            db = _load_json(ATTACHMENTS_DB, {})
            out = []
            for att_id in ids:
                m = db.get(att_id)
                if m:
                    out.append({**m, "media_url": "/media/" + urllib.parse.quote(att_id, safe="")})
        self._json(200, {"data": out})

    # ---------- local session state / compaction seed ----------
    def _session_state_route(self, method: str):
        if not self._require_auth():
            return
        if method == "GET":
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            sid = (q.get("sid") or [""])[0]
            if not sid:
                self._json(400, {"error": "missing sid"})
                return
            aid = (q.get("agent") or ["default"])[0]
            self._json(200, {"state": _session_state_get(sid if aid == "default" else aid + ":" + sid)})
            return
        try:
            body = self._json_body()
            sid = str(body.get("sid", "")).strip()
            state = body.get("state", {})
            if not sid or not isinstance(state, dict):
                raise ValueError("sid and state required")
            # Cap local bootstrap state so a malformed client cannot grow this file forever.
            encoded = json.dumps(state, ensure_ascii=False)
            if len(encoded.encode("utf-8")) > 1024 * 1024:
                raise ValueError("state too large")
            aid = str(body.get("agent", "default"))
            _agent(aid)
            _session_state_put(sid if aid == "default" else aid + ":" + sid, state)
            self._json(200, {"ok": True})
        except Exception as e:
            self._json(400, {"error": str(e)})

    # ---------- signed local-file downloads ----------
    def _file_check(self):
        # Batch existence probe used by the page BEFORE rendering download
        # buttons: paths that are not real local files (e.g. paths mentioned
        # from another machine, like a VPS log) must render as plain text.
        # Returns only booleans per requested path — never file contents.
        if not self._require_auth():
            return
        try:
            body = self._json_body()
            paths = body.get("paths")
            if not isinstance(paths, list):
                raise ValueError("paths must be a list")
            paths = [str(x) for x in paths[:100]]
        except Exception as e:
            self._json(400, {"error": str(e)})
            return
        out = {}
        for req in paths:
            ok, _ = _is_allowed_file(req)
            out[req] = bool(ok)
        self._json(200, {"exists": out})

    def _file_ticket(self):
        if not self._require_auth():
            return
        try:
            body = self._json_body()
            requested = str(body.get("path", "")).strip()
        except Exception as e:
            self._json(400, {"error": str(e)})
            return
        ok, target = _is_allowed_file(requested)
        if not ok:
            self._json(403, {
                "error": "file is outside allowed local roots",
                "allowed_roots": ALLOWED_ROOTS,
            })
            return
        exp, sig = _make_file_ticket(target)
        url = "/file?" + urllib.parse.urlencode({"path": target, "exp": exp, "sig": sig})
        self._json(200, {"url": url, "expires_at": exp, "filename": os.path.basename(target), "size": os.path.getsize(target)})

    def _serve_download(self):
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        requested = (q.get("path") or [""])[0]
        ok, target = _is_allowed_file(requested)
        if not ok:
            self._json(403, {"error": "file is outside allowed local roots"})
            return
        exp = (q.get("exp") or [""])[0]
        sig = (q.get("sig") or [""])[0]
        # Browser fetches may use the HttpOnly session. Android DownloadManager
        # gets a signed URL so it does not need access to cookies or secrets.
        if not self._authed() and not _verify_file_ticket(target, exp, sig):
            self._json(403, {"error": "invalid or expired download ticket"})
            return
        self._stream_file(target, inline=False)

    def _stream_file(self, target: str, *, inline: bool, filename: str | None = None, mime: str | None = None):
        try:
            size = os.path.getsize(target)
            ctype = mime or mimetypes.guess_type(target)[0] or "application/octet-stream"
            name = filename or os.path.basename(target)
            # Single-range support so interrupted downloads resume instead of
            # restarting (large APK/zip over flaky mobile links). Multi-range
            # and multipart are ignored (first range wins), which browsers
            # handle fine for downloads.
            start, end, partial = 0, size - 1, False
            rng = (self.headers.get("Range") or "").strip()
            if rng.startswith("bytes="):
                a, _, b = rng[6:].split(",")[0].strip().partition("-")
                try:
                    if a == "":
                        n = int(b)
                        if n <= 0:
                            raise ValueError
                        start = max(0, size - n)
                    else:
                        start = int(a)
                        end = int(b) if b else size - 1
                        if start >= size or start > end:
                            raise ValueError
                        end = min(end, size - 1)
                    partial = True
                except ValueError:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */" + str(size))
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
            self.send_response(206 if partial else 200)
            disposition = "inline" if inline else "attachment"
            self.send_header("Content-Disposition", disposition + "; filename*=UTF-8''" + urllib.parse.quote(name))
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            if partial:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header("Content-Length", str(end - start + 1))
            self.end_headers()
            with open(target, "rb") as f:
                f.seek(start)
                remaining = end - start + 1
                while remaining > 0:
                    chunk = f.read(min(256 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass

    def _session_link_routes(self, method: str):
        # CRUD for per-session random sub-links (GET list / POST op).
        if not self._require_auth():
            return
        if method == "GET":
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            sid = (q.get("sid") or [""])[0]
            agent = (q.get("agent") or ["default"])[0]
            db = _links_load()
            if sid:
                return self._json(200, {"links": _links_for_sid(db, sid, agent)})
            return self._json(200, {"links": list(db.keys())})
        try:
            body = self._json_body()
            op = str(body.get("op", "")).strip()
            sid = str(body.get("sid", "")).strip()
            agent = str(body.get("agent", "default") or "default")
            db = _links_load()
            if op == "create":
                if not _session_exists(sid):
                    raise ValueError("会话不存在（可能已被删除）")
                existing = _links_for_sid(db, sid, agent)
                if existing:
                    return self._json(200, {"link": existing[0], "created": False})
                slug = _links_new_slug(db)
                db[slug] = {"sid": sid, "agent": agent, "created": time.time()}
                _links_save(db)
                return self._json(200, {"link": slug, "created": True})
            if op == "revoke":
                slug = str(body.get("link", "")).strip()
                if db.pop(slug, None) is None:
                    raise ValueError("链接不存在")
                _links_save(db)
                return self._json(200, {"revoked": slug})
            if op == "revoke_sid":
                gone = _links_for_sid(db, sid, agent)
                for slug in gone:
                    db.pop(slug, None)
                if gone:
                    _links_save(db)
                return self._json(200, {"revoked": gone})
            if op == "resolve":
                slug = str(body.get("link", "")).strip()
                entry = db.get(slug)
                if not entry or not _session_exists(str(entry.get("sid", ""))):
                    raise ValueError("链接不存在或会话已删除")
                return self._json(200, {"sid": entry.get("sid"),
                                        "agent": str(entry.get("agent", "default"))})
            raise ValueError("unknown op")
        except ValueError as e:
            return self._json(400, {"error": str(e)})

    def _open_session_redirect(self, sid: str):
        # Native "open in new tab" target (Ctrl+click / middle-click on a
        # session row): mint or reuse the session's sub-link slug and 302 to
        # it. Auth is required — the route grants nothing beyond the cookie.
        if not self._require_auth():
            return
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        agent = (q.get("agent") or ["default"])[0]
        if not _session_exists(sid):
            return self._json(404, {"error": "session not found"})
        db = _links_load()
        existing = _links_for_sid(db, sid, agent)
        if existing:
            slug = existing[0]
        else:
            slug = _links_new_slug(db)
            db[slug] = {"sid": sid, "agent": agent, "created": time.time()}
            _links_save(db)
        self.send_response(302)
        self.send_header("Location", "/" + slug)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _open_new_session(self, agent: str, group: str):
        # Ctrl+click on "＋ 新会话" or a group header's ＋: create the session
        # server-side (optionally assigned to the group, which also expands it),
        # mint its sub-link and 302 the new tab straight onto it — same tab
        # semantics as Ctrl+clicking an existing session row.
        if not self._require_auth():
            return
        try:
            with _backend_request("/api/sessions", method="POST", body=b"{}",
                                  content_type="application/json",
                                  agent_id=agent, timeout=30) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace"))
            sid = str((data.get("session") or {}).get("id", "")).strip()
            if not sid:
                raise RuntimeError("upstream returned no session id")
        except ValueError:
            return self._json(404, {"error": "Unknown Agent"})
        except Exception as e:
            return self._json(502, {"error": "新建会话失败", "detail": str(e)})
        if group and GROUP_ID_PATTERN.fullmatch(group):
            try:
                gdata = _groups_load(agent)
                g = next((x for x in gdata["groups"] if x["id"] == group), None)
                if g:
                    g["collapsed"] = False  # so the fresh chat is visible in the group
                    gdata["assign"][sid] = group
                    _groups_save(agent, gdata)
            except Exception:
                pass  # the session exists either way; grouping is cosmetic
        db = _links_load()
        slug = _links_new_slug(db)
        db[slug] = {"sid": sid, "agent": agent, "created": time.time()}
        _links_save(db)
        self.send_response(302)
        self.send_header("Location", "/" + slug)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _resolve_session_slug(self):
        # A single random segment at the domain root (e.g. /k7mq2xh4ta) is a
        # shareable pointer to a session: serve the same chat page and let the
        # page deep-link into the session. Auth is still cookie-gated — the
        # slug itself grants nothing.
        seg = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path).strip("/")
        if "/" in seg or not SLUG_PATTERN.fullmatch(seg) or seg in RESERVED_SEGMENTS:
            return None
        entry = _links_load().get(seg)
        if not entry:
            return None
        if not _session_exists(str(entry.get("sid", ""))):
            # session deleted: retire the dead link right away
            db = _links_load()
            if db.pop(seg, None) is not None:
                _links_save(db)
            return None
        return entry

    def _serve_chat_page(self):
        # chat.html must always be fresh, but "no-store" forced a full 143KB
        # transfer on every reload. no-cache + ETag keeps the revalidate-every-
        # visit semantics (ETag from content hash, so an edited page always
        # differs) while a normal reload costs one 304 and a real transfer
        # ships gzipped (~143KB -> ~40KB).
        target = os.path.join(DIR, "chat.html")
        try:
            with open(target, "rb") as f:
                raw = f.read()
        except OSError:
            return self._json(404, {"error": "not found"})
        etag = '"' + hashlib.sha1(raw).hexdigest()[:32] + '"'
        if (self.headers.get("If-None-Match") or "").strip() == etag:
            self.send_response(304)
            self._no_store = False
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            return
        encoded = False
        if self._wants_gzip():
            raw = gzip.compress(raw, 5)
            encoded = True
        self.send_response(200)
        self._no_store = False
        self.send_header("Content-Type", "text/html; charset=utf-8")
        if encoded:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        if self.command != "HEAD":  # HEAD responses must not carry a body
            try:
                self.wfile.write(raw)
            except BrokenPipeError:
                pass

    def _serve_static(self, root_name: str, cache_control: str):
        # Static assets under DIR/<root_name> only. translate_path confines to
        # DIR, but keep an explicit root check so serve.py/.localdata can
        # never be reached through this route even if handlers are reordered.
        rel = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        if ".." in rel or "\\" in rel:
            return self._json(404, {"error": "not found"})
        target = _canonical(os.path.join(DIR, rel.lstrip("/")))
        root = _canonical(os.path.join(DIR, root_name))
        try:
            inside = os.path.commonpath([target, root]) == root
        except ValueError:
            inside = False
        if not inside or not os.path.isfile(target):
            return self._json(404, {"error": "not found"})
        try:
            with open(target, "rb") as f:
                raw = f.read()
        except OSError:
            return self._json(404, {"error": "not found"})
        ctype = mimetypes.guess_type(target)[0] or "application/octet-stream"
        # content-hash ETag: correct for both immutable vendor files and the
        # frequently-edited app/*.js (page semantics: revalidate, cheap 304).
        etag = '"' + hashlib.sha1(raw).hexdigest()[:32] + '"'
        if (self.headers.get("If-None-Match") or "").strip() == etag:
            self.send_response(304)
            self._no_store = False
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache_control)
            self.end_headers()
            return
        encoded = False
        if ctype.startswith(("text/", "application/javascript", "application/json")) and self._wants_gzip() and len(raw) >= 512:
            raw = gzip.compress(raw, 5)
            encoded = True
        self.send_response(200)
        self._no_store = False
        self.send_header("Content-Type", ctype)
        if encoded:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", cache_control)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        if self.command != "HEAD":  # HEAD responses must not carry a body
            try:
                self.wfile.write(raw)
            except BrokenPipeError:
                pass

    # ---------- HTTP verbs ----------
    def do_HEAD(self):
        # Mirror the do_GET route table WITHOUT a body. Never fall through to
        # SimpleHTTPRequestHandler.do_HEAD: it stats the tree and would 200 +
        # Content-Length/Last-Modified for serve.py, .localdata/*, chat.html
        # (metadata leak; GET fail-closes these with 404).
        parsed = urllib.parse.urlsplit(self.path)
        p = parsed.path
        if p in ("/", "/chat", "/chat/", "/chat.html"):
            return self._serve_chat_page()
        if p.startswith("/vendor/") or p.startswith("/chat/vendor/"):
            if p.startswith("/chat/vendor/"):
                self.path = p[len("/chat"):] + ("?" + parsed.query if parsed.query else "")
            return self._serve_static("vendor", "public, max-age=31536000, immutable")
        if p.startswith("/app/") or p.startswith("/chat/app/"):
            if p.startswith("/chat/app/"):
                self.path = p[len("/chat"):] + ("?" + parsed.query if parsed.query else "")
            return self._serve_static("app", "no-cache")
        return self._json(404, {"error": "not found"})

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        p = parsed.path
        if p in ("/", "/chat", "/chat/"):
            return self._serve_chat_page()
        if p == "/auth/status":
            return self._auth_status()
        if p in ("/local/agents", "/local/agents/health"):
            return self._agent_routes("GET")
        if p == "/local/groups":
            return self._group_routes("GET")
        if p == "/local/search":
            return self._search_route()
        if p == "/local/models":
            return self._model_routes()
        if p == "/local/ctx-max":
            return self._ctx_routes()
        if p == "/local/session-link":
            return self._session_link_routes("GET")
        if p.startswith("/local/streams/"):
            return self._stream_routes("GET")
        if p in ("/open", "/chat/open"):
            # Ctrl+click / middle-click "open session in new tab" target.
            # op=new creates a fresh session (optionally inside a group) and
            # opens the new tab on it, instead of re-pointing at an existing sid.
            q = urllib.parse.parse_qs(parsed.query)
            if (q.get("op") or [""])[0] == "new":
                agent = (q.get("agent") or ["default"])[0]
                return self._open_new_session(agent, (q.get("group") or [""])[0])
            return self._open_session_redirect((q.get("sid") or [""])[0])
        if p.startswith("/api/"):
            return self._proxy_api("GET")
        if p == "/local/attachments":
            return self._attachment_query()
        if p == "/local/session-state":
            return self._session_state_route("GET")
        if p.startswith("/media/"):
            return self._serve_media(urllib.parse.unquote(p[len("/media/"):]))
        if p in ("/file", "/chat/file"):
            return self._serve_download()
        if p.startswith("/uploads/") or p.startswith("/chat/uploads/"):
            # Legacy history compatibility: old messages referenced /uploads/foo.
            if not self._require_auth():
                return
            name = urllib.parse.unquote(p.rsplit("/", 1)[-1])
            target = os.path.join(UPLOADED, os.path.basename(name))
            if not os.path.isfile(target):
                return self._json(404, {"error": "not found"})
            return self._stream_file(target, inline=True)
        # chat.html is self-contained. Do not expose serve.py, cleanup scripts,
        # .localdata (attachment paths/access key), or arbitrary files beside it.
        if p == "/chat.html":
            return self._serve_chat_page()
        if p.startswith("/vendor/") or p.startswith("/chat/vendor/"):
            # Page-bundled static assets (KaTeX js/css/fonts under DIR/vendor).
            # Unlike chat.html these are release-versioned and never change in
            # place: serve immutable + ETag + gzip (katex.min.js 275KB -> ~80KB
            # on the wire) so mobile first paint stops re-downloading 1.5MB.
            if p.startswith("/chat/vendor/"):
                self.path = p[len("/chat"):] + ("?" + parsed.query if parsed.query else "")
            return self._serve_static("vendor", "public, max-age=31536000, immutable")
        if p.startswith("/app/") or p.startswith("/chat/app/"):
            # Extracted page scripts (CSP: script-src 'self', no inline). The
            # ETag is a content hash so edits propagate on the next revalidate.
            if p.startswith("/chat/app/"):
                self.path = p[len("/chat"):] + ("?" + parsed.query if parsed.query else "")
            return self._serve_static("app", "no-cache")
        # Per-session sub-links: a single random root segment (e.g. /k7mq2xh4ta)
        # serves the chat page and the page deep-links into that session.
        # Relative asset URLs resolve from / because the URL has no trailing
        # slash; a trailing slash is redirected to the canonical form.
        entry = self._resolve_session_slug()
        if entry:
            if p.endswith("/"):
                self.send_response(302)
                self.send_header("Location", p.rstrip("/"))
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            return self._serve_chat_page()
        # A slug-SHAPED but dead path (session deleted → link revoked, or the
        # browser back/forward button re-visiting an old slug from history):
        # serve the page instead of a raw JSON 404. resolveSlugInUrl fails
        # gracefully and the app opens the normal session, so back-button
        # navigation lands in the chat rather than on an error blob.
        seg = urllib.parse.unquote(p).strip("/")
        if "/" not in seg and SLUG_PATTERN.fullmatch(seg) and seg not in RESERVED_SEGMENTS:
            return self._serve_chat_page()
        return self._json(404, {"error": "not found"})

    # POST /local/approval/respond {run_id, choice, request_id?, agent?}
    # Proxies the webchat approve/deny tap to the gateway's session-stream
    # approval bridge POST /v1/runs/{run_id}/approval (#58856). The API key
    # stays server-side; the browser only ever sees this cookie-gated route.
    # Upstream 4xx/5xx (e.g. 409 approval_not_pending) is passed through so the
    # page can tell the user the prompt already expired.
    def _approval_respond_route(self):
        if not self._require_auth():
            return
        try:
            data = self._json_body()
        except Exception:
            return self._json(400, {"error": "invalid JSON body"})
        run_id = str(data.get("run_id") or "").strip()
        choice = str(data.get("choice") or "").strip()
        request_id = str(data.get("request_id") or "").strip()
        agent_id = str(data.get("agent") or "default").strip() or "default"
        if not run_id or len(run_id) > 256:
            return self._json(400, {"error": "run_id 参数必填"})
        if choice not in ("once", "session", "always", "deny"):
            return self._json(400, {"error": "choice 必须是 once/session/always/deny"})
        try:
            _agent(agent_id)
        except ValueError:
            return self._json(404, {"error": "Unknown Agent"})
        if not request_id or len(request_id) > 256:
            return self._json(400, {"error": "request_id 参数必填"})
        # The gateway authority layer rejects any body whose keys are not
        # exactly {request_id, execution_generation, choice} (400
        # invalid_params). The generation is opaque to the browser, so fetch
        # it server-side from the run projection before responding.
        try:
            with _backend_request("/v1/runs/" + urllib.parse.quote(run_id, safe=""),
                                  method="GET", agent_id=agent_id, timeout=15) as resp:
                proj = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 409:
                return self._json(409, {"error": "该审批已过期（可能已在其他端处理）"})
            return self._json(e.code, {"error": "run 投影获取失败"})
        except Exception as e:
            return self._json(502, {"error": "approval respond unavailable", "detail": str(e)})
        payload = {"choice": choice, "request_id": request_id,
                   "execution_generation": proj.get("execution_generation")}
        body = json.dumps(payload).encode("utf-8")
        url_path = "/v1/runs/" + urllib.parse.quote(run_id, safe="") + "/approval"
        try:
            with _backend_request(url_path, method="POST", body=body,
                                  content_type="application/json", agent_id=agent_id,
                                  timeout=30) as resp:
                raw = resp.read().decode("utf-8")
                status = resp.status
        except urllib.error.HTTPError as e:
            try:
                detail = e.read().decode("utf-8")
            except Exception:
                detail = str(e)
            return self._json(e.code, {"error": "approval respond failed", "detail": detail})
        except Exception as e:
            return self._json(502, {"error": "approval respond unavailable", "detail": str(e)})
        try:
            out = json.loads(raw) if raw else {}
        except Exception:
            out = {"raw": raw}
        return self._json(status, out)

    def do_POST(self):
        p = urllib.parse.urlsplit(self.path).path
        if p == "/auth/login":
            return self._auth_login()
        if p == "/auth/logout":
            if not self._require_auth():
                return
            return self._auth_logout()
        if p in ("/local/agents",):
            return self._agent_routes("POST")
        if p == "/local/groups":
            return self._group_routes("POST")
        if p == "/local/streams" or p.startswith("/local/streams/"):
            return self._stream_routes("POST")
        if p in ("/upload", "/chat/upload"):
            return self._handle_upload()
        if p == "/local/session-state":
            return self._session_state_route("POST")
        if p == "/file-ticket":
            return self._file_ticket()
        if p == "/local/file-check":
            return self._file_check()
        if p == "/local/session-link":
            return self._session_link_routes("POST")
        if p == "/local/model-default":
            return self._model_default_route()
        if p == "/local/approval/respond":
            return self._approval_respond_route()
        if p.startswith("/api/"):
            return self._proxy_api("POST")
        self._json(404, {"error": "not found"})

    def do_DELETE(self):
        p = urllib.parse.urlsplit(self.path).path
        if p == "/local/agents":
            return self._agent_routes("DELETE")
        if p.startswith("/api/"):
            return self._proxy_api("DELETE")
        self._json(404, {"error": "not found"})

    def do_PATCH(self):
        # Session rename/pin (PATCH /api/sessions/{id}) — without this handler
        # BaseHTTPRequestHandler answers 501 with its own HTML page.
        p = urllib.parse.urlsplit(self.path).path
        if p.startswith("/api/"):
            return self._proxy_api("PATCH")
        self._json(404, {"error": "not found"})

    def do_OPTIONS(self):
        # Same-origin UI should not need CORS, but explicit OPTIONS keeps WebView
        # and reverse-proxy deployments predictable without exposing wildcard CORS.
        self.send_response(204)
        self.send_header("Allow", "GET, POST, PATCH, DELETE, OPTIONS")
        self.end_headers()

    def log_message(self, fmt, *args):
        if os.environ.get("HERMES_WEB_LOG", "0") == "1":
            super().log_message(fmt, *args)


def main():
    if not API_KEY:
        raise SystemExit("API_SERVER_KEY is missing (env or ~/.hermes/.env)")
    if not ACCESS_KEY:
        raise SystemExit("HERMES_WEB_ACCESS_KEY is missing")
    if not SESSION_SECRET:
        raise SystemExit("session signing secret is unavailable")
    if not TLS_ENABLED and not _is_loopback_bind(BIND) and not ALLOW_INSECURE_LAN:
        raise SystemExit(
            "Refusing cleartext non-loopback bind. Use HTTPS (HERMES_TLS_CERT/HERMES_TLS_KEY), "
            "bind to 127.0.0.1 behind an HTTPS reverse proxy, or explicitly set HERMES_ALLOW_INSECURE_LAN=1 for a trusted LAN."
        )

    server = http.server.ThreadingHTTPServer((BIND, PORT), Handler)
    if TLS_ENABLED:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(TLS_CERT, TLS_KEY)
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
    scheme = "https" if TLS_ENABLED else "http"
    print(f"Hermes WebChat local gateway: {scheme}://{BIND}:{PORT}/chat/", flush=True)
    print(f"Hermes API upstream: {API_BASE}", flush=True)
    if ACCESS_KEY_CREATED:
        print(f"Created a separate WebChat access key at: {ACCESS_KEY_FILE} (mode 0600)", flush=True)
    else:
        print("WebChat access key: configured separately from API_SERVER_KEY", flush=True)
    print("Allowed local file roots:", *(f"\n  - {p}" for p in ALLOWED_ROOTS), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
