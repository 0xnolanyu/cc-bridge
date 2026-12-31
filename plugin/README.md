# CC Bridge — DSH、Claude Code、Antigravity 之间的本机通信桥

**English:** A messaging bridge between DSH, Claude Code and Antigravity sessions on one machine, built on each agent's native messaging — Claude Code sends and receives with its own `SendMessage`, Antigravity through its official `agentapi`. This DSH bundle is the bridge's DSH side: it adds four tools to your session — `cc_who`, `cc_send`, `cc_recv`, `cc_status` — backed by one shared bridge named `dsh-bridge`. `cc_send` injects a message into any live Claude Code session on this machine (idle sessions are woken); replies sent back with Claude Code's built-in `SendMessage` arrive in the bridge inbox and are read with `cc_recv`. Nothing to install on either side: no global CLI and no Node on `PATH` (the bridge ships as this package's dependency and runs on DSH's own runtime), and Claude Code ≥ 2.1.327 needs no setup.

三方会话在本机互发消息，走各自原生的消息机制——Claude Code 用自带的 `SendMessage` 收发，Antigravity 走官方 `agentapi`。本插件是通信桥的 DSH 侧入口：一个纯配置 bundle，不含自己的运行代码，只把 [cc-msg-bridge](https://github.com/0xnolanyu/cc-bridge) 的 stdio MCP 服务接进 DSH。装上它即可直接联系本机任意 Claude Code 会话；Antigravity 会话由 cc-bridge 的 agy 桥接入（见下文）。

## 安装（只有这一步）

在任意 DSH 会话里说一句「安装 cc-bridge-plugin 插件」，或让它直接执行：

```
plugin_manager install_bundle cc-bridge-plugin
```

也可以在 DSH 的插件市场页面点「安装」。装完后会话里多出 `mcp__cc-bridge__cc_who` / `cc_send` / `cc_recv` / `cc_status` 四个工具；插件页若提示需要重启，重启一次即可。

**不需要** `npm i -g cc-msg-bridge`，**不需要** PATH 上有 `cc-bridge` 命令或 Node：`cc-msg-bridge` 是本包的依赖，随插件一起装进 DSH 的 profile，由 DSH 自己的运行时拉起。

## 装上后会话里多出什么

| 工具 | 作用 |
|---|---|
| `cc_who` | 列出本机所有在线 peer：Claude Code 会话、DSH 会话、Antigravity 会话（名字、状态、pid、版本、底层会话 id） |
| `cc_send` | 把消息直接注入某个 peer 的对话；对方空闲时自动唤醒。请传 `as`（你在 `cc_who` 里的桥名，默认 `dsh-bridge`），回信才能到达 |
| `cc_recv` | 长阻塞收件（默认等 55 秒，最长 120 秒）：Claude Code 用 `SendMessage` 回给 `dsh-bridge` 的消息在这里取；已有排队消息时立即返回 |
| `cc_status` | 桥的健康状态：注册、管道、名字、最近的收件事件 |

一次完整往返：`cc_who` 找到目标的名字 → `cc_send(to=<名字>, text=<内容>, as="dsh-bridge")` → 对方处理并回信 → `cc_recv` 取回信。

## Claude Code 侧

零安装、零配置。在任意 Claude Code 会话里，`ListAgents` 能看到 `dsh-bridge`，用它自带的 `SendMessage to="dsh-bridge"` 即可回信；消息进入 `dsh-bridge` 的收件箱，由 DSH 会话的 `cc_recv` 取走。

- 免权限提示（bypass 模式）的 Claude Code 会话默认扣留外部消息。要投进这类会话，需在其 `~/.claude/settings.json` 加 `"crossSessionInbound": "accept"`。
- 发给 Claude Code 的内容就是消息正文本身，不附带本机会话历史；关闭本 bundle 后 DSH 会话不再能收发，Claude Code 侧不受影响。

## Antigravity 会话

Antigravity 走它官方的本地 `agentapi` 接口，同样不装插件、不做 UI 自动化。要让某个 Antigravity 会话出现在 `cc_who` 里并能收发，需要为它起一只 agy 桥——这是 cc-bridge CLI 的功能（`cc-bridge agy-bridge`，或由 `cc-bridge bridges start` 的 supervisor 自动给最近活跃的会话上桥），不在本 bundle 范围内，做法见[仓库 README](https://github.com/0xnolanyu/cc-bridge#readme)。桌面 IDE 与 Antigravity CLI（如 Winc 用的那份）是两个独立的存储，cc-bridge 各接各的：桌面版的桥叫 `agy-…`（`session=agy:…`），CLI 的叫 `agycli-…`（`session=agycli:…`）。

## 地址规则

一律用 **名字** 寻址。Claude Code `ListAgents` 里显示的 6 位十六进制 id 只是显示别名，桥重启就会变，不能当地址。同名桥用 `cc_who` 的 `session=` 字段区分。

## 要求

- Claude Code ≥ 2.1.327（v2 协议；已在 2.1.329 – 2.1.358 上验证）；Windows（命名管道）。
- 仅此而已：没有全局命令，没有 PATH 要求。

## 排障

- **工具在，调用却报 `server is disconnected`**：多半是本机已经有一只叫 `dsh-bridge` 的桥在跑（例如装了本仓库的每会话守护桥方案，或 Antigravity 那侧的 cc-bridge MCP 实例）——同名收件箱管道只能有一只。这种机器上你其实已经有原生的 `cc_who` / `cc_send` / `cc_status`，不必再装本 bundle；确实要装，就在 DSH 配置里把 `cc-bridge-mcp` 这一行的 `env.CC_BRIDGE_NAME` 换成一个没被占用的名字，Claude Code 侧按新名字回信。
- **装完没看到工具**：到插件页确认 CC Bridge 已启用；按页面提示重启（若有）。

## 不包含

每个 DSH 会话各一只常驻桥、来信自动推入会话、原生 `cc_send` / `cc_who` / `cc_status` 工具——这些在仓库的 `tools/dsh/` 与 `native/` 里（见 [README](https://github.com/0xnolanyu/cc-bridge#readme)），不在本 bundle 范围内。
