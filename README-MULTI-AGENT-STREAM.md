# Hermes WebChat · 多 Agent 与流式恢复版

这次在原有 VS Code 风格深色界面、HttpOnly Cookie、安全网关、附件、上下文统计和自动压缩基础上增量改造。**核心变化是生成请求与浏览器生命周期解耦**，不是把 SSE 文本暂存到 localStorage。

## 部署 / 升级

```bash
# 先备份已有安装及 .localdata，再停掉旧网关
systemctl --user stop hermes-webchat.service

# 将 hermes-webchat/chat.html、serve.py、durable_streams.py 放到原 WebChat 目录
# 保留旧目录中的 .localdata/、uploads/、现有 service、原网关环境变量
systemctl --user start hermes-webchat.service
```

可直接运行 `python3 serve.py`（Python >=3.10、无需额外 pip 依赖）。必须一起部署 **serve.py + durable_streams.py + chat.html**，只替换 HTML 无法恢复断线流。**升级前备份数据；不要用压缩包覆盖旧目录中的 `.localdata/` 或 `uploads/`**。

默认配置完全兼容旧版：

```bash
API_SERVER_KEY='Hermes 内部 API Key'    # 或 ~/.hermes/.env
HERMES_API_BASE=http://127.0.0.1:8642
HERMES_WEB_BIND=127.0.0.1
HERMES_WEB_PORT=8688
# HERMES_WEB_ACCESS_KEY：独立 WebChat 口令（也可由网关原有逻辑生成）
python3 serve.py
```

网页和 Android WebView 均使用现有 `/chat/` 地址；不需要把 Hermes API key 输入浏览器。Android APK 需要用改动后的 Android 源码重新构建，才能获得这次的 WebView Activity 状态恢复优化；**即使不重新编译 Android，旧 APP 加载更新后的网页也已经能使用 Agent 切换与 SSE 续接功能**。

## 多 Agent

进入网页右上角的 **Agent ▼** 切换连接，点旁边的 **＋** 增加、编辑、删除连接。每个 Agent 需要独立填写：

- `Agent ID`：稳定标识符，仅英文、数字、`_`、`-`，例如 `dev`、`prod`；
- 名称：展示用途，例如「Arch 开发」、「测试机」；
- `Hermes API 地址`：网关主机能访问的 API server 根地址，示例 `http://127.0.0.1:8643`；
- 该 Agent 的 `API_SERVER_KEY`（不是 WebChat 登录口令）。

默认 Agent 由原 `HERMES_API_BASE` 和 `API_SERVER_KEY` 环境变量控制，不可从页面删除；其他 Agent 的配置写入网关主机的 `.localdata/agents.json`，权限 `0600`，**绝不下发密钥给浏览器**。远程 Agent 默认要求 `https://`。如果明确知道远程 HTTP 是可信私网通道，可在网关环境中设置 `HERMES_ALLOW_REMOTE_HTTP_AGENTS=1`，但推荐仍使用 HTTPS / VPN。网关会拒绝 API 凭据随 HTTP 重定向转发。

网页按照 `Agent ID + 会话 ID` 分离活跃会话、上下文缓存和压缩接力状态；同一个会话 ID 在不同 Agent 上不会混淆。A Agent 正在生成时可以直接切到 B Agent，后台任务仍在 A Agent 继续执行，切回来将自动重放缺失的 SSE 事件。

注意：原来的文件上传和 `/file` 下载位于**网关主机**。如果某个 Agent 实际运行在另一台机器，普通文件所引用的本机磁盘路径不一定能在那台机器访问；请配置共享路径/同步或进一步实现跨 Agent 附件传输。图片仍可随多模态请求发送 data URL，取决于对应 Hermes 后端支持。

## 断线恢复工作原理

```text
浏览器 / Android WebView
  ├─ POST /local/streams                    → 创建任务，立即返回 job_id
  ├─ GET  /local/streams/events?job=...     → 订阅 SSE，带递增 id
  ├─ 页面关闭 / 断网 / 跳转 Agent / 重开 APP
  └─ GET /local/streams/active?agent=...&sid=...
        └─ 重新 GET .../events?job=...&after=序号，从服务端重放
                         │
                   本机安全网关后台线程
                         │
                   SQLite 持久化事件序列
                         │
                   Hermes /api/sessions/{id}/chat/stream
```

- 前端关闭 **只断开事件订阅**，不会调用停止；Agent 上游由网关的后台线程持有，能继续生成。
- 事件写入 `.localdata/streams.sqlite3`，包含 `assistant.delta`、工具进度、usage 和完成/失败事件；生成中如果浏览器断网，恢复后能按 ID 补齐事件。
- 一个 Agent 的同一个会话同时只允许一个生成任务（HTTP `409`，避免重复发同一轮），不同 Agent/不同会话可并发。
- 网页 **停止** 会请求网关取消上游生成。注意：如果工具调用已执行，停止并不撤销已产生的副作用。
- 刷新、网页关闭、WebView 退出后**网关服务必须继续运行**；如果 **serve.py 进程重启、机器断电或者 Hermes 上游连接终止**，无法在原连接中继续生成，网关会记录 `gateway.interrupted`。之前已收到的事件仍保留，可重开会话检查 Hermes 已落盘的消息。
- 任务事件保留至少至网关下一次启动执行清理；当前清理规则是删除最后更新时间超过 7 天的任务/事件。长期生产使用时应监控 SQLite 文件大小并考虑定期保留/备份。
- 自动上下文压缩会使用现有 Hermes 流式接口来生成压缩摘要，因此 **生成摘要的过程中不能像普通聊天那样恢复压缩工作流**。普通用户回复才由网关的持久化任务管理。建议未来进一步把摘要生成与新会话接力设计成可恢复事务。

## 新增 API（均需已有网关登录 Cookie）

| 路径 | 方法 | 说明 |
|---|---|---|
| `/local/agents` | GET / POST / DELETE | 列表 / 新增或更新 / 删除非默认 Agent（密钥不回传） |
| `/local/agents/health?id=...` | GET | Agent 连通性检测 |
| `/api/*?agent=<id>` | 原有 GET/POST/DELETE | 按指定 Agent 代理（未指定仍用默认 Agent） |
| `/local/session-state?sid=...&agent=...` | GET | Agent 独立的会话接力状态 |
| `/local/streams` | POST | `{"agent":"default","session_id":"...","request":{"message":"..."}}` |
| `/local/streams/active?agent=...&sid=...` | GET | 查看该会话正在运行的任务 |
| `/local/streams/events?job=...&after=0` | GET | SSE 重放 + 订阅，按事件 `id` 递增 |
| `/local/streams/<job_id>/cancel` | POST | 停止运行任务 |

## 测试

```bash
cd hermes-webchat
python3 -m unittest discover -s tests -v
python3 -m py_compile serve.py durable_streams.py
```

用两个假的 Hermes API Server 测试：同时生成、相同 session ID 隔离、关闭订阅后后台完成、断线后按序号全量 / 增量重放、重复发送 `409`、密钥不在列表响应、连接 URL 校验。

## 推荐继续做的项目

1. **跨机器附件桥接**：远端 Agent 文件缓存、安全转发、受控同步，避免跨主机路径无效。
2. **完整的压缩工作流恢复**：把摘要任务、接力会话创建和单次 bootstrap 注入升级为幂等的网关事务。
3. **多客户端同会话控制**：谁在生成、谁有权取消，以及编辑器草稿和附件的设备间同步。
4. **任务中心**：允许查看所有 Agent 当前生成任务，逐一停止/返回，并展示工具耗时。
5. **会话搜索与导出**：本地全文索引、按项目分组、Markdown/JSON 可选导出。
6. **部署监控**：提供 `/local/diagnostics` 可观测 Agent 延迟、SQLite 占用和故障原因；网关运行健康检查。
