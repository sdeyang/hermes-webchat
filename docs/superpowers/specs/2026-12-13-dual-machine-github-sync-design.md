# 双机对等开发同步设计 / Dual-Machine Peer Dev Sync Design

日期 2026-12-13 · 状态：已批准（用户确认 wj14x-arch 弃用、仓库保持 public）

## 意图 / Why

主机（Netink-HostCenter）与笔记本（wj15-arch）要对 hermes-webchat 平等开发：
两台机器都能改代码、互相同步、改完都推 GitHub。

## 现状问题

- 代码经 Syncthing 文件夹 `hwchat-6m4xt` 单向流动：笔记本 sendonly → 主机 receiveonly。
- `.git` 被 .stignore 排除：两端各自独立 git 历史，主机改动推不回笔记本，且主机文件会被笔记本覆盖。
- 主机 git remote 为 SSH 形式，推送能力未验证；无仓库级推送凭证。

## 备选方案 / Approaches

1. **GitHub 为唯一枢纽（选定）**：两端只经 git push/pull 同步代码，移除 Syncthing 代码通道。
   优点：历史统一、双向对等、天然备份；缺点：需给主机配推送凭证（一次性）。
2. Syncthing 改 sendreceive 双向 + 各自 git：文件级同步与 git 历史互相打架（改 .gitignore 也救不了历史分叉），排除。
3. 主机挂裸仓库走 SSH 拉推：多一条局域网链路要维护，GitHub 已存在，无必要，排除。

## 设计 / Design

- 唯一事实源：`github.com/sdeyang/hermes-webchat`（public，保持）。
- 流程（两端一致，见 README「双机开发同步流程」与 `sync.sh`）：
  动手前 `./sync.sh pull`；改完 `./sync.sh push "message"`。
- 主机推送凭证：仓库级 SSH deploy key（write），私钥仅存主机 `~/.ssh/hermes-webchat-deploy`（0600）；
  GitHub SSH 22 端口不通时经 `ssh.github.com:443` 回退。
- Syncthing：两端移除 `hwchat-6m4xt` 代码文件夹（含弃用设备 wj14x-arch 的共享）。
  `uploads/`、`.localdata/`、`*.log` 等运行时数据保持各机本地，互不同步。
- 部署事实不变：两端各自跑 serve.py :8688；主机经 systemd user unit `hermes-webchat.service`。

## 留给执行者的点

- 主机侧验证以证据为准：`ls-remote`、测试 commit 的 push 输出、笔记本端 `git pull` 收到该 commit。
- 移除 Syncthing 文件夹后代码不再自动落盘，主机更新代码 = `git pull` + 重启 `hermes-webchat.service`。
