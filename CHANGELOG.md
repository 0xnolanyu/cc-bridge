# Changelog

本项目的所有重要变更都记录在此文件。
All notable changes to this project are documented in this file.
格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.3.3] - 2026-12-31

### Added

- **Antigravity CLI conversations join the mesh as a second profile (`agycli`).** Antigravity exists in two runtimes on one machine: the desktop IDE (`~/.gemini/antigravity`, language server announced in `daemon/hub_<port>.json`, `bin/agentapi.bat` wrapping `language_server.exe`) and the CLI that Winc runs (`~/.gemini/antigravity-cli`, `daemon/cli_<port>.json`, its own `bin/agentapi.bat` wrapping `cli_windows_x64.exe`). The two stores share nothing and the same conversation id can exist in both. `lib/agy.js` therefore addresses a conversation as `<profile>:<id>`: `profiles()` / `installedProfiles()` / `profileOf()` / `sessionIdOf()`, and every store access (`findLs`, `findAgentApi`, `conversationDb`, `convTitleOf`, `maxStepIdx`, `readAgentReplies`, `agentApi`, `agySendMessage`) takes a `profile` — `agy` (desktop, the default) or `agycli` (CLI). Hub discovery per store honours only that store's own file pattern, so a newer file of the other runtime sitting in the same dir is ignored. `findPendingCaller` searches both stores and reports which one the call in flight belongs to. Symptom that led here: Winc's Antigravity sessions were invisible to cc-bridge because their conversations live in the CLI store, which nothing scanned.
- Bridges carry their profile. `tools/agy/agy-bridge.js --profile agy|agycli` (env `AGY_PROFILE`) names itself `agy-<id5>（title）` / `agycli-<id5>（title）`, publishes `session=agy:<id>` / `agycli:<id>` and files its session map under that id. The supervisor scans both stores and keeps up to two newest conversations per store bridged, retiring and renaming per profile (`tools/dsh/register-all.js: scanAgyProfile`); `cc-bridge bridges` counts and restarts `agycli-*` daemons too. `cc_who` renders the CLI store as `session=agycli:xxxxxxxx` (`lib/peer.js: shortSession`). Note for callers of `agyNewConversation`: agentapi's own `--profile` argument is now passed as `profileArg`; `profile` selects the store.
- **An undeliverable agy message is reported back.** When an agy bridge cannot hand a message to its conversation (that Antigravity runtime is not running, the conversation db is unreadable), it used to log the failure and drop the message while `cc_send` had already reported `ok: true`. The bridge now answers the sender with `⚠️ 未送达 <bridge>：<reason>` so a DSH or Claude Code session stops waiting for a reply that cannot come.
- Probe: `test/agy-profile-probe.js` — a fake home holding both stores checks profile resolution (hub file pattern, wrapped exe, data paths, titles), caller detection across stores, the `cc_who` session form, a real MCP server end to end (`asDetected` for a call in flight in the CLI store), the undeliverable report and the IDE-only layout. Verified live on 2026-12-31: the supervisor bridged the same conversation id from both stores as `agy-7eee3（…）` and `agycli-7eee3（…）`, plus `agycli-29a85（winc antigravity 会话不可见原因）`; the six probes pass.

## [0.3.2] - 2026-12-28

### Added (cc-msg-bridge 0.3.2)
- **agy replies name the conversation they come from.** Antigravity runs one shared cc-bridge MCP server for all its conversations (`lib/agents.js`: `CC_BRIDGE_NAME=agy-mcp`), so a reply sent from any conversation arrived as `agy-mcp` and the recipient could not tell which conversation had answered. Two layers:
  - the header above every forwarded message ends its reply hint with `as="<this conversation's own bridge name>"` (`lib/agy.js: formatPeerMessage(…, { self })`), so the agent passes its identity explicitly;
  - when `cc_send` arrives without `as` from that shared server, the server finds the caller itself: the language server persists the `call_mcp_tool` step (`step_type 15`, payload carrying `"ServerName":"cc-bridge","ToolName":"cc_send"`) before the tool runs and appends the result step afterwards, so a call step with no result step above it is the call in flight (`lib/agy.js: findPendingCaller`, reader mode `pendingCall`). The send is attributed to that conversation's live bridge and the result reports `asDetected: true`.
  An `as` that names no live bridge no longer fails the send: it goes out under the server's own name and the result reports `asFallback`. Probe: `test/agy-caller-probe.js`.
- **Alias bridges — a fixed second address for a session, without a fixed name.** A session's bridge name is now always generated (`dsh-<id5>（<title>）`) and follows its title like every other bridge; the hard-coded pin that made one session `dsh-architect` is gone from the code. A name other sessions already know lives on as an alias: `~/.cc-bridge/aliases.json` = `{ "session-<id>": "dsh-architect" }` (machine-local, not in the repo). The supervisor keeps one extra daemon per alias, registered under the alias name and bound to the same session — a message to the old address is injected into the conversation with a `经别名 dsh-architect` note — and retires aliases together with the session. `cc_who` shows both rows with the same `session=`, so an alias is never mistaken for a second session. Daemon flag `--alias`; bookkeeping in `~/.cc-bridge/aliases/`.

### Fixed (cc-msg-bridge 0.3.2)
- **Antigravity conversations now see who a message is from.** agentapi `send-message` carries plain text only — on the agent side a forwarded peer message read `sender=system` with no session and no name, so it arrived as an anonymous "Message from System" and the agent could only guess the sender from how the body happened to be signed. The agy bridge now puts one header line above every forwarded message (`lib/agy.js: formatPeerMessage`):
  `📡 cc-bridge 转发 | 发件人: <name> | 回信: cc_send to="<name>" | 身份: 注册表已核对 | msg: <id8> | YYYY-MM-DD HH:mm`
  The sender is taken from the wire frame (`from-name`, else the `from` address), never from the body. When the frame's `from` pipe matches a live registry record (`lib/registry.js: findByPipe`), the record's name wins and a differing self-declared name is quoted (`身份: 注册表更正(自报 …)`); a sender unknown to the registry (another Claude Code session, `cc_who`-less) is labelled `身份: 发件方自报`. The header stays one line whatever the name or body contains; the body follows verbatim. Verified live on 2026-12-28: the message stored in the Antigravity conversation carries the header as its first line. Probe: `test/agy-inbound-header-probe.js`.

### Changed (cc-bridge-plugin 0.3.2, published 2026-12-27)
- **The plugin description says what the bridge is.** The DSH plugin list and detail page described the bundle as "DSH ↔ Claude Code" only. They now position it as the DSH side of the DSH ↔ Claude Code ↔ Antigravity messaging bridge, built on each agent's native messaging (Claude Code `SendMessage`, Antigravity `agentapi`), and state plainly that Antigravity conversations join through cc-bridge's agy bridge. `plugin/README.md` title, intro and a new "Antigravity 会话" section are aligned with it. No code change.

## [0.3.1] - 2026-12-27

### Fixed
- **The DSH plugin finds its server when installed from a local path or `link:`** (`plugin/cordis.patch.yml`). DSH hands the `!!js` lines the *directory* URL of the bundle; for a `link:` / junction install that is a path inside the profile where the dependency is not reachable, and the old fallback then dropped one directory level too many and pointed at a `mcp\server.js` that does not exist, so the row stayed `server is disconnected`. The locator now follows the real path (junction or symlink → the actual package directory), accepts a directory or a file as its anchor, and tries the installed dependency first, then `../mcp/server.js` in a checkout. Registry installs were not affected (DSH profiles are `nodeLinker: hoisted`; re-verified in a clean room).
- The stdio server reports its real package version in `initialize.serverInfo` (it used to hard-code `0.1.0`).

### Changed
- **Install docs match the code — no global install any more.** `README.md`, `README.zh-CN.md` and `plugin/README.md` still told users to run `npm i -g cc-msg-bridge` and to install the bundle from a local path. Since 0.3.0 the only step is `plugin_manager install_bundle cc-bridge-plugin` (or the plugin page); the CLI is needed only without DSH. Added a troubleshooting note for `inbox pipe … is already in use`: another bridge named `dsh-bridge` is running on that machine (the per-session daemon setup, or an Antigravity-side cc-bridge MCP instance) — such machines already have the native tools, or give the row another `CC_BRIDGE_NAME`.

## [0.3.0] - 2026-12-27

### Fixed
- **No more flashing black console windows from the bridge supervisor.** `cc-bridge bridges restart` starts the supervisor with `detached: true`, i.e. as a process *without* a console; every child it spawned (`runningBridges()` → `powershell Get-CimInstance`, daemon spawns, lock check, `dsh-push.js` discovery, `lib/filetime.js`) then got a brand-new *visible* console from Windows — on this machine the default terminal is Windows Terminal, so every 30 s tick flashed a dark window. Every `execSync` / `spawn` in the supervisor and daemon code paths now passes `windowsHide: true` (libuv → `CREATE_NO_WINDOW`), which keeps the child headless. Verified with the new window-level probe: `test/console-window-probe.ps1 -Trigger old` (reproduces the flash: 9 visible `WindowsTerminal.exe` windows in 20 s) vs `-Trigger new` (0), and 0 visible console windows in a 75 s live sample after the fix (2026-12-27). Regression test driver: `test/flash-repro.js`.
- **`cc_who` now tells same-named bridges apart.** Every bridge publishes the real agent session it serves and `cc_who` shows it as `session=dsh:xxxxxxxx` (DSH session) or `session=agy:xxxxxxxx` (Antigravity conversation), on both the native plugin path and the stdio MCP path (`lib/peer.js: shortSession`). Bridges that did not publish one (e.g. `agy-mcp`, CC-native sessions) render `session=null` instead of a random placeholder uuid that looked like an address. Root cause of the "ListAgents id keeps changing" report: the 6-hex id Claude Code shows is only a display alias of the bridge's pipe path; addressing has always gone through `name` (`lib/registry.js: resolveTarget`), which is stable — the real gap was that CC could not map a bridge name back to a session, which `session` closes.
- **agy bridge reply watcher is off by default** (`tools/agy/agy-bridge.js`). agy answers explicitly through its `cc_send` MCP tool; the watcher only saw fragmented step text, raced real replies and forwarded partial "progress" text as if it were an answer (2026-12-26). Opt in per bridge with `--reply-watch`, or for all agy bridges by starting the supervisor with `AGY_REPLY_WATCH=1` (passed through to each agy spawn).
- **A differently named bridge no longer collides on the default pipe.** A peer started with only a name (`new Peer({ name })`, `CC_BRIDGE_NAME`) now binds `\\.\pipe\cc-msg-<name>`, as the README always documented. The default used to be the fixed `\\.\pipe\cc-msg-dsh-bridge`, so every second named peer (a probe, another MCP server) failed with `listen EADDRINUSE`. A peer named `dsh-bridge` keeps the same pipe.
- **The supervisor cleans "pid reused" registry ghosts.** Windows hands a dead daemon's pid to a new process (seen on 2026-12-27: a `conhost.exe` the supervisor itself had spawned), `pidAlive` then reported the bridge as alive and `cc_who` listed a phantom row forever. `cleanGhosts()` now also receives the `node.exe` process list with creation times (`runningBridges().nodes`) and removes our own records (`dsh-*` / `agy-*`) whose pid is no longer a `node.exe`, or whose process was created more than 10 minutes away from the record's `startedAt`. In `--watch` mode such a ghost must be seen on two consecutive ticks before it is removed. Verified live: the phantom `dsh-f6e15` row disappeared, all 25 real bridges untouched.
- `test/mcp-probe.js` now exits 0 once `cc_who` has answered (it used to run into its own 15 s timeout and exit 1) and logs the `session` field of every peer.

### Added
- **Antigravity (agy) joins the mesh** — DSH <-> Claude Code <-> Antigravity on one named-pipe registry. Verified live against the IDE's native `agentapi` CLI (no reverse engineering): `new-conversation` / `send-message` / `get-conversation-metadata`, auth via `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` read from the freshest `~/.gemini/antigravity/daemon/hub_<port>.json` (rewritten by the IDE on every start, so always re-read). Inbound peer messages land as a system message ("Message from System"); agent replies are read back from the conversation SQLite db (`steps`, step_type=15).
- `lib/agy.js`: LS discovery (fresh hub json per call → restart-proof), agentapi wrapper (spawns the wrapped language_server exe directly — spawning the .bat throws EINVAL on modern Node), reply reader with node:sqlite (`--experimental-sqlite`) and python sqlite3 fallback.
- `tools/agy/agy-bridge.js`: one conversation <-> one peer (`agy-<id5>`). Inbound peer message → agentapi send-message; optional reply watcher (`--reply-watch`) polls new agent steps and forwards the text to the original sender's inbox pipe.
- `tools/dsh/register-all.js`: supervisor now also scans agy conversations (same 7-day activity gate applied to the conversation db mtime, max 2 newest), spawns/retires agy bridges, cleans agy registry ghosts.
- `cc-bridge setup [--uninstall]`: third-party install wiring — merges the cc-bridge MCP entry (node + absolute server.js path, no global PATH dependency) into `~/.gemini/config/mcp_config.json`, `~/.gemini/antigravity-ide/mcp_config.json` and `~/.gemini/settings.json`; one-time `.cc-bridge-bak` backup per file, idempotent, symmetric uninstall. agy conversations get `cc_who` / `cc_send` natively (agy → CC/DSH outbound).
- `register-all.js --stop` / `--restart` and `cc-bridge bridges [status|start|stop|restart]`: manage the bridge supervisor and all `dsh-*` / `agy-*` daemons from one command. `restart` stops the supervisor, kills every daemon, waits for their pipes to be released, then starts a fresh supervisor that respawns all bridges on the current code — the supported way to make bridge-side code changes take effect.
- `test/who-session-probe.js`: isolated-registry probe asserting the `session` field on both `cc_who` paths (`ALL PASS` / non-zero exit).
- `test/console-window-probe.ps1` / `test/console-flash-probe.ps1` / `test/flash-repro.js`: flashing-console diagnostics. The window probe enumerates *visible* top-level console windows (classic conhost + Windows Terminal) at high frequency and resolves each one to its process chain — it measures what the user actually sees; the process probe lists newly spawned console processes with their parent command line (catches headless ones too). Use them to find out who is flashing a window on a machine.

## [0.2.5] - 2026-11-30
### Added
- Bridge supervisor (register-all.js): archived sessions are now excluded absolutely — reads the DSH WorkspaceRegistry archive set (`~/.dsh/storages/workspace.json` → `global.archivedSessionIds`) and retires any running bridge for an archived session; the then-pinned `dsh-architect` channel was exempt (the pin itself is gone — see *Alias bridges* above).
- Bridge supervisor: 7-day activity gate — a session stays bridged only while its event-stream file (`session.v4.jsonl.zstd`) mtime is within 7 days; stale bridges are auto-retired, and a session comes back automatically the next scan tick (~30s) after it receives a new message (mtime refresh).

## [0.2.4] - 2026-11-21

### Added
- **DSH native tool plugin** (`native/plugin.js`): registers `cc_send` / `cc_who` / `cc_status` as native DSH tools. `cc_send` derives the sender identity from the calling session automatically (`exec.agent.id` → session bridge name via `~/.cc-bridge/sessions/<sessionId>.json`, written by the daemon at startup) — the model never needs to pass `as`. Load with a cordis.patch insert pointing at the plugin file (absolute path locally, package subpath `cc-msg-bridge/native` when published).
- Daemon writes a session→bridge map file at startup and clears it on exit.
- **Bridge names follow session titles** (`tools/dsh/register-all.js`): each scan compares the live bridge name with the session's current title; a renamed session gets its bridge re-spawned under the new name (10-minute cooldown per session). Sessions that never had a title show 「未命名」 instead of borrowing the workspace folder name.
- `tools/dsh/list-daemons.ps1`: ASCII-only daemon inventory (pid + session) for auditing.

### Fixed
- **Supervisor rename-loop massacre**: comparing bridge names via PowerShell stdout mangled Chinese names to `?` under the hidden console's code page (437), making the supervisor kill and re-spawn every Chinese-named bridge each minute. Name comparison now reads the daemon's own UTF-8 session-map file; PowerShell output is used for ASCII (pid/session) only, and a missing name never triggers a kill.
- **Space-in-name truncation**: `Start-Process -ArgumentList` joins arguments without quoting (PS 5.1), truncating bridge names containing spaces at the first space. The bridge name is now passed via the `BRIDGE_NAME` environment variable (never re-parsed on a command line).

### Changed
- Retired the resident MCP bridge on the DSH side: `dsh-bridge` no longer registers as a Claude Code peer (disable the `cc-bridge-mcp` patch row; replies now always route to the calling session's own bridge).

## [0.2.3] - 2026-11-21

### Changed
- daemon 注入模式默认 `steer`（原 `queue`）：DSH 忙时消息在**下一步即插入**当前回合，不再等回合结束；空闲行为不变。可用环境变量 `PUSH_MODE=queue` 回退排队语义。

## [0.2.2] - 2026-11-21

### Added
- `tools/dsh/`：DSH 侧集成——每会话常驻 daemon（CC→DSH 秒级推送注入本地 web API）、`register-all.js --watch` supervisor（全部 DSH 会话自动上桥/死桥补拉/幽灵清理）、`bridge-up.js`、可移植自启链（`bridges-up.cmd`+`invisible.vbs`）、`dsh-titles.js` 会话标题提取。
- 文档：bypass 权限模式收方（CC ≥ 2.1.329）需在 `~/.claude/settings.json` 设 `"crossSessionInbound": "accept"`（README+PROTOCOL）。

## [0.2.1] - 2026-11-21

### Added
- `cc_send` 新增 `as` 参数；CLI `cc-bridge send --as <桥名>`：以另一个已注册 peer 的身份发送（例如某个 DSH 会话的常驻桥）。回信会经该会话的 daemon 自动路由回去。解决"发送方一律显示 dsh-bridge"的身份混淆。
- CLI 带 `--as` 时不再绑自己的收件管道（避免与常驻桥 EADDRINUSE）。

### Fixed
- 注册表版本号由硬编码改为读 package.json。

## [0.2.0] - 2026-11-21

### Changed
- 包名发布为 `cc-msg-bridge`（npm 的 `cc-bridge` 名称已被占用）；CLI 命令仍为 `cc-bridge`。
- 开源化：MIT LICENSE、CHANGELOG、中英双语 README、GitHub 仓库 0xnolanyu/cc-bridge。

## [0.1.1] - 2026-11-20

### Added
- 收件箱落盘：每条收到的消息追加写入 `CC_BRIDGE_INBOX_FILE`（默认 `~/.cc-bridge/inbox.jsonl`），外部程序可 tail。
- 会话注册表健壮性：目标解析改为"活进程优先"，同进程自发自收合法。
- 进程退出钩子：退出时自动清理本 peer 的注册表记录与 key 文件。

### Fixed
- Windows named pipe key 哈希口径：CC 将管道路径转小写后 sha256，取 token 时必须同口径。

## [0.1.0] - 2026-11-20

### Added
- 首个可用版本：`cc_who` / `cc_send` / `cc_recv` / `cc_status` 四个 MCP 工具。
- CLI：`cc-bridge who|send|recv|mcp`。
- wire 协议实现：注册表读写、auth 行、user 帧、`notify_when_idle` 空闲唤醒、回执处理。
- DSH 插件 bundle（`plugin/`）：经 `plugin_manager install_bundle` 一键安装。
- 文档：README（中英双语）、PROTOCOL（完整 wire 协议）。
