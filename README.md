# Hermes-WebChat

[Hermes Agent](https://hermes-agent.nousresearch.com) 的本地安全 Web 聊天网关：单页前端 + Python 网关，浏览器不持有 API 密钥。

> A local, secure web-chat gateway for Hermes Agent: a single-page frontend plus a Python gateway. The browser never holds the API key.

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

浏览器只与本机网关通信：网关在服务端注入 API 密钥，密钥永不出进程；网页登录使用独立的访问口令（首次启动自动生成到 `.localdata/access_key`，0600），与 Hermes API Key 互相独立。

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

可配置项（`HERMES_WEB_BIND` / `HERMES_WEB_PORT` / `HERMES_API_BASE` 等）与 HTTPS / 反向代理 / 局域网部署详见 [README-SECURE-LOCAL.md](README-SECURE-LOCAL.md)；多 Agent 与持久流机制详见 [README-MULTI-AGENT-STREAM.md](README-MULTI-AGENT-STREAM.md)。

## 测试

```bash
uv run --no-project --with pytest python3 -m pytest tests/ -q
```

## 许可

见 [LICENSE](LICENSE)：个人非商业使用免费；**商业使用须事先取得授权**。
