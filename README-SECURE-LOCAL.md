# Hermes WebChat 本机安全网关 v2

这版按“Agent、附件、输出文件都在本机磁盘”设计，不依赖远端文件服务器。

## 架构变化

浏览器 / APK 不再直接访问 Hermes API，也不再保存 `API_SERVER_KEY`：

```text
浏览器 / Android WebView
        │  HttpOnly Cookie
        ▼
serve.py 本机网关 :8688
        │  API_SERVER_KEY（只在本机进程内）
        ▼
Hermes API :8642
```

`serve.py` 同时负责本地附件、文件白名单下载、上下文 usage SSE 注入、会话压缩接力状态。

## 首次启动

推荐在 `~/.hermes/.env` 中继续保留真正的：

```bash
API_SERVER_KEY=你的Hermes内部API密钥
```

然后单独设置 WebChat 访问口令：

```bash
export HERMES_WEB_ACCESS_KEY='一个与API_SERVER_KEY不同的长口令'
python3 serve.py
```

如果没有设置 `HERMES_WEB_ACCESS_KEY`，网关会自动生成随机访问口令，写到：

```text
.localdata/access_key
```

文件权限为 `0600`。它不是 Hermes API Key。

## 默认地址

- WebChat：`http://127.0.0.1:8688/chat/`
- Hermes API 上游：`http://127.0.0.1:8642`

可配置：

```bash
HERMES_WEB_BIND=127.0.0.1
HERMES_WEB_PORT=8688
HERMES_API_BASE=http://127.0.0.1:8642
```

## HTTPS / 手机访问

### 推荐：反向代理 HTTPS

让 `serve.py` 继续只监听 `127.0.0.1:8688`，由 Caddy/Nginx/Tailscale Funnel 等提供 HTTPS。

如果 HTTPS 在反向代理终止，建议设置：

```bash
HERMES_FORCE_SECURE_COOKIE=1
```

### serve.py 自己终止 TLS

```bash
HERMES_WEB_BIND=0.0.0.0 \
HERMES_TLS_CERT=/path/fullchain.pem \
HERMES_TLS_KEY=/path/privkey.pem \
python3 serve.py
```

### 可信局域网临时 HTTP

非 loopback 的明文 HTTP 默认拒绝启动。确实只在可信 LAN / Tailscale 使用时：

```bash
HERMES_WEB_BIND=0.0.0.0 \
HERMES_ALLOW_INSECURE_LAN=1 \
python3 serve.py
```

Android APK 也会拒绝公网 `http://` 地址，只允许 localhost、RFC1918、链路本地和 Tailscale CGNAT 私网范围使用 HTTP。

## 本地文件白名单

`/file` 不再允许读取任意绝对路径。默认允许：

- WebChat `uploads/`
- 存在时的 `~/Hermes`、`~/hermes`
- `~/Downloads`、`~/Documents`、`~/Desktop`
- `HERMES_WORKSPACE` 指定目录
- `HERMES_FILE_ROOTS` 额外目录

示例：

```bash
export HERMES_WORKSPACE="$HOME/projects/hermes-workspace"
export HERMES_FILE_ROOTS="$HOME/projects:/mnt/data"
```

Linux/macOS 使用 `:` 分隔多个目录。下载时浏览器先换取短时签名 URL，默认 180 秒有效；APK DownloadManager 因此不需要任何长期密钥。

## 本地附件

上传文件保存在：

```text
uploads/
```

结构化元数据保存在：

```text
.localdata/attachments.json
```

消息里只持久化稳定标记：

```text
[hermes-attachment:att_xxx]
```

因此刷新或换设备打开同一台 Agent 主机时，可以重新显示图片、视频、音频和文件 metadata，不再依赖浏览器 `localStorage` 保存图片 URL。

## 实时上下文

网关代理 `/api/sessions/{id}/chat/stream` 时，会在流式事件之间读取本机 Hermes 会话状态，并注入：

```text
event: usage.updated
```

如果本机 Hermes API 已实时更新 `last_input_tokens` / `last_output_tokens` / `context_tokens`，前端显示的是精确值；如果 Hermes API 本身只在结束时更新某项，前端会继续用 `≈` 标记本地估算，不伪装成精确值。

可调网关 usage 推送间隔：

```bash
HERMES_USAGE_PUSH_INTERVAL=0.75
```

## 自动上下文压缩

默认启用，阈值为 88%。也可在右上角设置中关闭。

流程：

1. 旧会话生成高密度“交接摘要”；
2. 新建一个干净会话；
3. 摘要只在新会话的第一条真实用户消息中隐式注入一次；
4. 之后清除 bootstrap，不重复消耗上下文；
5. 旧会话保留，可随时回看。

也可以点击上下文条旁的“压缩”，或输入：

```text
/compact
```

## 密钥安全

- `API_SERVER_KEY`：只在 `serve.py` / 本机清理脚本使用。
- 浏览器：不再写 `localStorage`；登录后只持有 HttpOnly + SameSite Cookie。
- Android：只保存独立 `HERMES_WEB_ACCESS_KEY`，使用 Android Keystore AES-GCM 加密。
- 下载 URL：只含短时 HMAC 签名，不含 API Key / Web access key。

## 数据清理

`cleanup_old_sessions.py` 现在会一起清理：

- 旧 Hermes 会话
- 老的 `uploads/` 文件
- 已失效 `.localdata/attachments.json` metadata
- 已失效的会话压缩 state

默认仍是 dry-run：

```bash
python3 cleanup_old_sessions.py
python3 cleanup_old_sessions.py --execute
```
