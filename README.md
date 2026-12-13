# Hermes-WebChat

A local, secure web-chat gateway for [Hermes Agent](https://hermes-agent.nousresearch.com): a single-page frontend plus a Python gateway. The browser never holds the API key.

## Architecture

```text
Browser / Android WebView
        │  HttpOnly cookie
        ▼
serve.py local gateway :8688
        │  API_SERVER_KEY (in-process only)
        ▼
Hermes API :8642
```

The browser only talks to the local gateway: the gateway injects the API key server-side, and the key never leaves the process. Web login uses a separate access key (auto-generated at `.localdata/access_key`, mode 0600, on first start), independent from the Hermes API key.

## Features

- **Security**: cookie login (HttpOnly + HMAC-signed, 30 days), per-IP exponential backoff on failed logins, CSP `script-src 'self'`, fail-closed routing, file downloads via path allowlist + 180-second signed URLs
- **Sessions**: server-side history (survives refresh), group cards / pinning / renaming / deletion, full-database full-text search (including sessions from Telegram / desktop / cron and other entry points), session sub-links (standalone URL deep links), IndexedDB message cache for instant open
- **Streaming**: durable streams (persisted to SQLite; auto-resume after refresh / close / network drop), stop = real interruption (upstream `/stop`), queueing while generating, auto-compaction at ≥88% context
- **Rich rendering**: Markdown, KaTeX math, highlight.js code highlighting, collapsible thinking / tool-call blocks, image paste & drag-and-drop upload, cross-device image display, date separators
- **Models**: model dropdown (auto-probes the model's real context window and syncs the ring meter), set as global default, reasoning-effort control
- **UX**: light/dark themes, keyboard shortcuts (Ctrl+K search / Ctrl+F in-session search / ? help), desktop notification on completion, Markdown export, lightbox, per-session drafts & ↑/↓ input history, resizable / hideable sidebar

## File structure

```text
serve.py                 Local gateway: auth / attachments / API proxy / download tickets / search / model catalog (~2250 lines)
durable_streams.py       Durable stream job store (SQLite jobs + events, resume after disconnect)
chat.html                Page shell (HTML + CSS, ~670 lines)
app/app.js               All frontend logic (~3560 lines)
app/boot.js              Pre-first-paint script (theme / sidebar width anti-flicker)
cleanup_old_sessions.py  Old-session cleanup (dry-run by default, --execute to delete)
tests/                   pytest suite (gateway behavior + security hardening)
vendor/                  Self-hosted KaTeX & highlight.js (no external CDN dependency)
```

## Quick start

```bash
# Optional: set the web access key (auto-generated to .localdata/access_key if unset)
export HERMES_WEB_ACCESS_KEY='a long passphrase different from API_SERVER_KEY'

python3 serve.py
# Open http://127.0.0.1:8688/chat/
```

Configurable options (`HERMES_WEB_BIND` / `HERMES_WEB_PORT` / `HERMES_API_BASE`, etc.), HTTPS / reverse-proxy / LAN deployment: see [README-SECURE-LOCAL.md](README-SECURE-LOCAL.md). Multi-agent & durable-stream mechanics: see [README-MULTI-AGENT-STREAM.md](README-MULTI-AGENT-STREAM.md).

## Tests

```bash
uv run --no-project --with pytest python3 -m pytest tests/ -q
```

## Dual-machine dev sync (主机 + 笔记本)

GitHub `main` is the single source of truth. Both machines (Netink-HostCenter and wj15-arch) develop as equals: **pull before starting work, commit + push when done.** Code is no longer synced via Syncthing; runtime data (`uploads/`, `.localdata/`, logs) stays machine-local.

```bash
./sync.sh pull                # before work
./sync.sh push "fix: ..."     # after work (stages all, commits, pushes)
```

After `git pull` on a machine running the gateway, restart the service to load new code (e.g. `systemctl --user restart hermes-webchat.service` on the host).

## License

See [LICENSE](LICENSE): free for personal, non-commercial use; **commercial use requires prior authorization**. This is a source-available license, not an OSI-approved open-source license.

---

# 中文

[Hermes Agent](https://hermes-agent.nousresearch.com) 的本地安全 Web 聊天网关：单页前端 + Python 网关，浏览器不持有 API 密钥。

## 架构

```text
浏览器 / Android WebView
        │  HttpOnly Cookie
        ▼
serve.py 本机网关 :8688
        │  API_SERVER_KEY（只在本机进程内）
        ▼
Hermes API :8642
```

浏览器只与本机网关通信：网关在服务端注入 API 密钥，密钥永不出进程。网页登录使用独立的访问口令（首次启动自动生成到 `.localdata/access_key`，权限 0600），与 Hermes API Key 互相独立。

## 功能

- **安全**：Cookie 登录（HttpOnly + HMAC 签名、30 天）、登录失败按 IP 指数退避、CSP `script-src 'self'`、路由 fail-closed、文件下载走路径白名单 + 180 秒签名短链
- **会话**：服务端历史（刷新不丢）、分组卡片 / 置顶 / 重命名 / 删除、全库全文搜索（含 Telegram / 桌面 / cron 等其他入口的会话）、会话子链接（独立 URL 深链）、IndexedDB 消息缓存秒开
- **流式生成**：持久流（SQLite 落库，刷新 / 关页 / 断网自动续播）、停止即真中断（上游 `/stop`）、生成中排队发送、上下文 ≥88% 自动压缩
- **富渲染**：Markdown、KaTeX 数学公式、highlight.js 代码高亮、思考 / 工具调用折叠块、图片粘贴与拖拽上传、图片跨设备显示、日期分隔线
- **模型**：下拉选模型（自动探测真实上下文窗口并同步圆环分母）、设为全局默认、思考强度调节
- **体验**：明暗主题、快捷键（Ctrl+K 搜索 / Ctrl+F 会话内搜索 / ? 帮助）、回复完成桌面通知、导出 Markdown、灯箱放大、输入草稿与 ↑/↓ 历史、侧栏可调宽 / 可隐藏

## 文件结构

```text
serve.py                 本机网关：认证 / 附件 / API 代理 / 下载票据 / 搜索 / 模型目录（约 2250 行）
durable_streams.py       持久流作业存储（SQLite jobs + events，断线续播）
chat.html                页面壳（HTML + CSS，约 670 行）
app/app.js               全部前端逻辑（约 3560 行）
app/boot.js              首帧前脚本（主题 / 侧栏宽度防闪烁）
cleanup_old_sessions.py  旧会话清理（默认 dry-run，--execute 才删）
tests/                   pytest 测试套件（网关行为 + 安全硬化）
vendor/                  自托管 KaTeX 与 highlight.js（无外部 CDN 依赖）
```

## 快速开始

```bash
# 可选：设置网页访问口令（不设置则自动生成到 .localdata/access_key）
export HERMES_WEB_ACCESS_KEY='一个与 API_SERVER_KEY 不同的长口令'

python3 serve.py
# 打开 http://127.0.0.1:8688/chat/
```

可配置项（`HERMES_WEB_BIND` / `HERMES_WEB_PORT` / `HERMES_API_BASE` 等）、HTTPS / 反向代理 / 局域网部署详见 [README-SECURE-LOCAL.md](README-SECURE-LOCAL.md)；多 Agent 与持久流机制详见 [README-MULTI-AGENT-STREAM.md](README-MULTI-AGENT-STREAM.md)。

## 测试

```bash
uv run --no-project --with pytest python3 -m pytest tests/ -q
```

## 双机开发同步（主机 + 笔记本）

GitHub `main` 是唯一事实源。两台机器（Netink-HostCenter 与 wj15-arch）对等开发：**动手前先拉取，改完即提交推送。** 代码不再走 Syncthing；运行时数据（`uploads/`、`.localdata/`、日志）各机本地自留。

```bash
./sync.sh pull                # 开发前
./sync.sh push "fix: ..."     # 开发后（暂存全部改动、提交并推送）
```

在跑网关的机器上 `git pull` 之后，需重启服务加载新代码（主机：`systemctl --user restart hermes-webchat.service`）。

## 许可

见 [LICENSE](LICENSE)：个人非商业使用免费；**商业使用须事先取得授权**。本许可为 source-available（源码可见），非 OSI 认证的开源许可。
