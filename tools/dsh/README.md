# tools/dsh — DSH 侧集成（可选）

让 [DeepSeek Harness (DSH)](https://github.com/) 的每个会话与 Claude Code 会话**双向秒级互推**。
cc-bridge 本体只解决 CC 侧（注册表 peer + wire 协议）；本目录补齐 DSH 侧的三件事：

1. **dsh-push.js** — DSH 注入原语。读 `~/.dsh/.credentials.yaml` 里的 browser-session secret 铸 HMAC cookie，
   `POST /api/session/prompt` 把任意文本注入指定 DSH 会话（`mode:'queue'|'steer'`）。DSH host 的 web 端口
   每次重启会变，内置 `discoverUrl()` 用 `tasklist`+`netstat` 动态发现（60s 缓存，env `DSH_PUSH_URL` 可覆盖）。
2. **cc-dsh-bridge-daemon.js** — 每会话一个常驻桥：绑 peer 收件箱（`\\.\pipe\cc-msg-<name>`），
   收到 CC 的 peer 消息立即格式化成 `📡 cc·<from> → dsh·<self> · hh:mm｜正文` 并 push 注入该 DSH 会话；
   推送失败进重试队列不丢消息。env：`DSH_SESSION_ID`（必填）、`BRIDGE_NAME`、`DSH_PUSH_URL`（默认动态发现）。
3. **register-all.js --watch** — supervisor 守护：每 30s 扫描全部 DSH 会话
    （`~/.dsh/storages/workspace.json` + `session.v4.jsonl.zstd` 里的 `session/title` 事件取标题），
    自动为新会话上桥（命名 `dsh-<短id5>（<标题24字>）`）、跟随会话改名、补拉死桥、清理注册表幽灵记录。
    幽灵有两种：daemon 已退出的死记录；以及 daemon 退出后 **pid 被别的进程复用**的记录（只看「pid 是否存活」会把它当成活桥）——
    后者按进程创建时刻与记录里的 `startedAt` 相差超过 10 分钟来识别，守护模式连续两轮命中才删，一次性运行当轮即删。
    新会话需在近 7 天内活跃才上桥，已归档的会话自动退役。
    **别名桥**（本机配置，不进仓库）：`~/.cc-bridge/aliases.json` = `{ "session-xxx": "dsh-architect" }`（值也可以是数组）。
    别名是同一会话的第二个固定地址——会话自己的桥名照常按规则生成，另有一只 daemon 以别名注册进注册表，
    发到旧地址的消息照常注入该会话并注明「经别名」；会话退役时别名一起退役。`cc_who` 里两行的 `session=` 相同，即指同一会话。
   单实例锁 `~/.cc-bridge/supervisor.lock`；daemon 经 PowerShell `Start-Process` 孤儿化拉起（脱离 supervisor 活树）。
    同时扫描 agy（Antigravity）会话——桌面 IDE（`~/.gemini/antigravity`）和 CLI（`~/.gemini/antigravity-cli`，如 Winc 启动的）是两个互不相通的存储，各扫各的：每边最近活跃的 2 个会话各挂一只桥，IDE 的叫 `agy-<短id5>（<标题>）`、CLI 的叫 `agycli-<短id5>（<标题>）`（见 `tools/agy/agy-bridge.js`）。发往 agy 的消息首行带来信头：`📡 cc-bridge 转发 | 发件人: <name> | 回信: cc_send to="<name>" as="<该 agy 会话自己的桥名>" | 身份: … | msg: <id8> | 时间`——发件人取自通信帧并对照注册表核对，agy 侧据此知道是谁发来的、该回给谁；`as=` 让 agy 回信时带上自己会话的桥名（Antigravity 所有会话共用一个 cc-bridge MCP 实例，不带 `as` 的回信分不清来自哪个会话——MCP 服务端也会按会话库里"在途的工具调用"自动判一次）。
   agy 桥的「回复转发」默认**关闭**（agy 用自己的 `cc_send` 明确回信；转发器只能看到碎片化的步骤文本，会抢在真实回复前把半截进度当答案转出去）。
   需要时给 supervisor 设 `AGY_REPLY_WATCH=1`，它会透传给每只 agy 桥。

**改了桥的代码后让它生效**：`cc-bridge bridges restart`（= `node register-all.js --restart` 停 supervisor 并杀掉全部 dsh-/agy-/agycli- daemon → 等管道释放 → 拉起新 supervisor 全量重拉）。
`cc-bridge bridges status` 看 supervisor 与各桥状态；`cc-bridge bridges stop` 只停 supervisor、桥不动。

辅助：**bridge-up.js** 单会话手动拉桥；**dsh-titles.js** 会话标题提取；**bridges-up.cmd + invisible.vbs** 无窗口启动链。

## 开机自启（Windows）

```cmd
reg add HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v cc-bridge-supervisor /t REG_SZ /d "wscript.exe \"C:\path\to\cc-bridge\tools\dsh\invisible.vbs\""
```

> 重要：不要从 DSH/IDE 的终端里启动 supervisor —— 这些宿主重启时会连坐清理整个作业树
> （Windows job object），detached 子进程也逃不掉。用 Run 键/WMI/任务计划等系统级入口拉起。

## 使用

```bash
cd tools/dsh
node bridge-up.js --name dsh-architect --session session-xxxxxxxx          # 单会话
node register-all.js                                                        # 全量上桥（一次性）
node register-all.js --watch                                                # 常驻守护（推荐）
node register-all.js --stop                                                 # 只停 supervisor
node register-all.js --restart                                              # 停 supervisor + 杀全部桥（随后 --watch 全量重拉）
```

CC 侧即可 `SendMessage to "dsh-a8c82（战略研究）"` 或短 id `"dsh-a8c82"`；DSH 侧用 MCP `cc_send` / CLI `cc-bridge send`。

**寻址一律用桥名**。Claude Code `ListAgents` 里显示的 6 位 hex 只是桥管道路径的显示别名，桥一重启就变，不是地址。
`cc_who` 的 `session=` 列给出每只桥背后真正的会话（`dsh:xxxxxxxx` / `agy:xxxxxxxx` / `agycli:xxxxxxxx`），同名桥靠它区分。`agycli:` 是 Antigravity CLI 的会话——和桌面版是两个存储，同一个会话 id 可能在两边各有一份，所以 `agy-7eee3` 与 `agycli-7eee3` 是两只不同的桥。

agy 桥投递失败时（那边的 Antigravity 没在运行、会话库读不了），会回给发件人一条 `⚠️ 未送达 <桥名>：<原因>`，发信的会话就知道不必等回信、恢复后重发。

## 前提

- DSH ≥ 内置 web API 的版本（`~/.dsh/.credentials.yaml` 存在即支持）
- bypass 模式的 CC 收方需在 `~/.claude/settings.json` 设 `"crossSessionInbound": "accept"`（见主 README）
