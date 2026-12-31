# cc-msg-bridge（CLI：`cc-bridge`）

[English](README.md) ｜ **简体中文**

让同一台机器上的 DeepSeek Harness（DSH）会话、Claude Code 会话、Antigravity 会话**互发消息**：直接讲 Claude Code 原生的跨会话 `SendMessage` wire 协议。CC 侧零安装、零破解、零 UI 自动化、不需要 API key。

```
DSH 会话 ───────────────(原生工具 / MCP)──┐
Antigravity 会话 ───────(MCP)─────────────┼── cc-bridge ══ 命名管道 + 认证 ══ Claude Code 会话 ──(SendMessage)──> 任意 peer
Claude Code 会话 ──────(SendMessage)─────┘        每个会话一只常驻桥，各有一个稳定名字
```

## 能做什么

| 工具 | 说明 |
|---|---|
| **cc_who** | 列出本机所有在线 peer——Claude Code 会话、DSH 会话、Antigravity 会话，各自带稳定的 `name`（寻址用）和 `session`（`dsh:xxxxxxxx` / `agy:xxxxxxxx` / `agycli:xxxxxxxx`，它所服务的底层会话，用来区分同名的桥） |
| **cc_send** | 把消息直接注入对方会话的对话，空闲会话自动唤醒。DSH 原生插件会按调用会话自动填回复地址（`as`）；走 MCP 时请传 `as=<cc_who 里你自己的桥名>`，回信才能到达 |
| **cc_recv** | *（仅 MCP 路径）* 长阻塞收件——CC 会话用 `SendMessage` 回的消息以推送到达，不是轮询 |
| **cc_status** | 桥接健康状态：本会话由哪只常驻桥接收回信 |

用 **name** 寻址。Claude Code 在 `ListAgents` 里给桥显示的 6 位十六进制 id 只是管道路径的显示别名，桥重启就会变——永远不要拿它当地址。两只桥同名时，看 `cc_who` 的 `session` 字段分辨它们各服务哪个会话。

## 安装

**DSH 用户只有一步，什么都不用全局安装。** npm 上的插件 bundle 自带桥（作为依赖），由 DSH 自己的运行时拉起——不用 `npm i -g`，PATH 上也不需要有 Node。在任意 DSH 会话里让它装上（或在插件页安装）：

```bash
plugin_manager install_bundle cc-bridge-plugin
# 工具以 mcp__cc-bridge__cc_who / cc_send / cc_recv / cc_status 出现
```

**不依赖 DSH 使用时**（CLI、接入 Antigravity、别的 MCP 宿主）才需要全局装一次：

```bash
npm i -g cc-msg-bridge
```

只装插件 bundle 时，DSH 会话通过**一只**共享桥（`dsh-bridge`）获得这四个 MCP 工具，回信要用 `cc_recv` 取。每会话一只常驻桥、来信秒级推入会话、原生 `cc_send` / `cc_who` / `cc_status` 工具——这套在 [`tools/dsh/`](tools/dsh/) + [`native/`](native/)，见下文「DSH 侧集成」。

## CLI 用法（不依赖 DSH）

```bash
cc-bridge who                                  # 列 peer（名字、状态、pid、session）
cc-bridge send eng-agent "任务：跑测试"         # 按名字注入；空闲会话自动唤醒
cc-bridge send loop-eng "状态？" --as dsh-a8c82   # 以其它 peer 身份发送
cc-bridge recv 60                              # 最多等 60s 收消息
cc-bridge mcp                                  # stdio MCP server（DSH 拉起的就是它）
cc-bridge bridges status|start|stop|restart    # 管理 DSH/agy 桥 supervisor 与 daemon
cc-bridge setup [--uninstall]                  # 把 MCP 条目接进 Antigravity / Gemini CLI
cc-bridge agy-bridge --conversation <id> [--profile agy|agycli]   # 给一个 Antigravity 会话上桥（桌面 IDE / CLI 存储）
```

## 机制

以下全部为对 CC 二进制逆向所得并经线上抓包验证（详见 [PROTOCOL.md](PROTOCOL.md)）：

1. 每个会话在注册表 `~/.claude/sessions/<pid>.json` 发布活记录（含收件箱管道地址），并把 peer 认证 key 按 `pid + sha256(管道路径小写)` 落盘。
2. 发送 = 连对方收件箱管道，写 auth 行 `{type:'auth', token:<对方 key 的 peerToken>}` + user 帧（`cross-session-message` 信封），断开；空闲对方另发 `notify_when_idle` 控制帧唤醒。
3. cc-bridge 自身也注册为 peer，CC 用它自己的 `SendMessage` 本尊回信——最后一跳零伪造。
4. Antigravity 走它官方的本地 `agentapi` CLI（send-message、会话元数据），同样没有逆向。

## DSH 侧集成（可选）

[`tools/dsh/`](tools/dsh/) 把消息秒级推送进 DeepSeek Harness（DSH）会话：每会话常驻 daemon 经本地 web API 注入（默认 `steer` 模式——忙时下一步即插入，不排队）；supervisor 自动给全部 DSH 会话上桥（7 天活跃门、排除已归档会话）以及最近活跃的 Antigravity 会话，守护桥存活、跟随会话改名、清理注册表幽灵。[`native/plugin.js`](native/plugin.js) 把 `cc_send` / `cc_who` / `cc_status` 注册为 DSH 原生工具，发信身份按调用会话自动推导。详见 [tools/dsh/README.md](tools/dsh/README.md)。

一条命令管理 supervisor 与全部桥——`cc-bridge bridges status|start|stop|restart`。改了桥侧代码后执行 `cc-bridge bridges restart`：停 supervisor、杀掉全部 `dsh-*` / `agy-*` / `agycli-*` daemon、起新 supervisor 按新代码全量重拉。

**Antigravity 有两个存储。** 桌面 IDE 的会话在 `~/.gemini/antigravity`，Antigravity CLI（Winc 用的那份运行时）的在 `~/.gemini/antigravity-cli`，两边互不相通，同一个会话 id 可能各有一份。cc-bridge 把它们当成两个 profile、用同一套接法：IDE 的桥叫 `agy-<短id5>（标题）`，CLI 的叫 `agycli-<短id5>（标题）`，`cc_who` 里分别是 `session=agy:xxxxxxxx` / `session=agycli:xxxxxxxx`，supervisor 对两个存储各保持最近活跃的会话在线。消息投不进去（那边的 Antigravity 没在运行）时会回给发件人一条 `⚠️ 未送达 <桥名>：<原因>`，不再悄悄丢掉。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CC_BRIDGE_NAME` | `dsh-bridge` | 注册到 CC peer 列表的名字 |
| `CC_BRIDGE_PIPE` | `\\.\pipe\cc-msg-<name>` | 收件箱管道（随名字走） |
| `CC_BRIDGE_SESSIONS_DIR` | `~/.claude/sessions` | 注册表目录（测试用） |
| `CC_BRIDGE_INBOX_FILE` | `~/.cc-bridge/inbox.jsonl` | 收件落盘，每行一条 JSON，外部程序可 tail |
| `PUSH_MODE` | `steer` | DSH daemon 注入模式：`steer`（忙时立即插入）或 `queue`（等回合结束） |
| `AGY_REPLY_WATCH` | 关 | supervisor 上设 `1` 时 agy 桥自动转发 agent 的回复（agy 平时用自己的 `cc_send` 回信） |

## 兼容性

- Claude Code ≥ 2.1.327（v2 协议；已对 2.1.329 – 2.1.358 验证）
- Windows（命名管道）。macOS/Linux 走 Unix domain socket、路径规则不同——未测试。
- Node ≥ 18。依赖 `fzstd`（读取 DSH 会话标题）；Antigravity 回复读取用 `node:sqlite`（Node ≥ 22），否则回退到 Python 的 `sqlite3`。
- **bypass 权限模式的收方（CC ≥ 2.1.329）**：免提示会话默认扣留外部消息（"Held a message from an unidentified session…"）。要投达它们，在 `~/.claude/settings.json` 加 `"crossSessionInbound": "accept"`。prompting 模式会话不受影响。

## 风险

协议为逆向所得，非官方承诺。CC 升级若改字段，cc-bridge 显式报错（绝不静默丢消息），届时更新本包。

## 许可

[MIT](LICENSE)
