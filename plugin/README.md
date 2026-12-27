# CC Bridge — 让 DSH 会话与 Claude Code 会话互发消息

**English:** This DSH bundle adds four tools to your session — `cc_who`, `cc_send`, `cc_recv`, `cc_status` — backed by one shared bridge named `dsh-bridge`. `cc_send` injects a message into any live Claude Code session on this machine (idle sessions are woken); replies sent back with Claude Code's built-in `SendMessage` arrive in the bridge inbox and are read with `cc_recv`. Claude Code needs no install or setup. Requires the `cc-bridge` CLI on `PATH` (`npm i -g cc-msg-bridge`) and Claude Code ≥ 2.1.327.

这是一个纯配置 bundle：不含自己的运行代码，只把 [cc-msg-bridge](https://github.com/0xnolanyu/cc-bridge) 的 stdio MCP 服务接进 DSH。

## 装上后会话里多出什么

| 工具 | 作用 |
|---|---|
| `cc_who` | 列出本机所有在线 peer：Claude Code 会话、DSH 会话、Antigravity 会话（名字、状态、pid、版本、底层会话 id） |
| `cc_send` | 把消息直接注入某个 peer 的对话；对方空闲时自动唤醒。请传 `as`（你在 `cc_who` 里的桥名，默认 `dsh-bridge`），回信才能到达 |
| `cc_recv` | 长阻塞收件（默认等 55 秒，最长 120 秒）：Claude Code 用 `SendMessage` 回给 `dsh-bridge` 的消息在这里取；已有排队消息时立即返回 |

一次完整往返：`cc_who` 找到目标的名字 → `cc_send(to=<名字>, text=<内容>, as="dsh-bridge")` → 对方处理并回信 → `cc_recv` 取回信。

## Claude Code 侧

零安装、零配置。在任意 Claude Code 会话里，`ListAgents` 能看到 `dsh-bridge`，用它自带的 `SendMessage to="dsh-bridge"` 即可回信；消息进入 `dsh-bridge` 的收件箱，由 DSH 会话的 `cc_recv` 取走。

- 免权限提示（bypass 模式）的 Claude Code 会话默认扣留外部消息。要投进这类会话，需在其 `~/.claude/settings.json` 加 `"crossSessionInbound": "accept"`。
- 发给 Claude Code 的内容就是消息正文本身，不附带本机会话历史；关闭本 bundle 后 DSH 会话不再能收发，Claude Code 侧不受影响。

## 地址规则

一律用 **名字** 寻址。Claude Code `ListAgents` 里显示的 6 位十六进制 id 只是显示别名，桥重启就会变，不能当地址。同名桥用 `cc_who` 的 `session=` 字段区分。

## 要求

- Claude Code ≥ 2.1.327（v2 协议；已在 2.1.329 – 2.1.358 上验证）；Windows（命名管道）。
- `cc-bridge` 命令需在 `PATH` 上：`npm i -g cc-msg-bridge`。DSH 直接按命令名启动该 MCP 服务，本 bundle 不替你安装全局命令。

## 不包含

每个 DSH 会话各一只常驻桥、来信自动推入会话、原生 `cc_send` / `cc_who` / `cc_status` 工具——这些在仓库的 `tools/dsh/` 与 `native/` 里（见 [README](https://github.com/0xnolanyu/cc-bridge#readme)），不在本 bundle 范围内。
