# cc-msg-bridge (CLI: `cc-bridge`)

**English** ｜ [简体中文](README.zh-CN.md)

Let DeepSeek Harness (DSH) sessions, Claude Code sessions and Antigravity conversations on one machine **message each other**, by speaking Claude Code's native cross-session `SendMessage` wire protocol directly. Nothing to install on the Claude Code side; no patching, no UI automation, no API key.

```
DSH sessions ──────────────────(native tools / MCP)──┐
Antigravity conversations ────(MCP)──────────────────┼── cc-bridge ══ named pipe + auth ══> Claude Code sessions ──(SendMessage)──> any peer
Claude Code sessions ─────────(SendMessage)──────────┘      one resident bridge per session, each with a stable name
```

## What it does

| Tool | Description |
|---|---|
| **cc_who** | List every live peer on this machine — Claude Code sessions, DSH sessions and Antigravity conversations, each with a stable `name` (the address to use) and `session` (`dsh:xxxxxxxx` / `agy:xxxxxxxx` / `agycli:xxxxxxxx`, the underlying agent session, to tell same-named bridges apart) |
| **cc_send** | Inject a message straight into a peer's conversation; idle sessions are woken automatically. With the DSH native plugin the reply address (`as`) is set automatically from the calling session; over MCP, pass `as=<your bridge name from cc_who>` so replies reach you |
| **cc_recv** | *(MCP path only)* Long-poll a real inbox — messages CC sessions send back via `SendMessage` arrive as push, not polling |
| **cc_status** | Bridge health: which resident bridge receives peer replies for this conversation |

Address peers by **name**. The 6-hex id Claude Code shows for a bridge in `ListAgents` is only a display alias of the bridge's pipe path and changes whenever the bridge restarts — it is never an address. When two bridges carry the same title, look at `cc_who`'s `session` field to see which agent session each one serves.

## Install

**DSH users: one step, nothing global.** The plugin bundle on npm carries the bridge as a dependency and runs it on DSH's own runtime — no `npm i -g`, no Node on `PATH`. Ask any DSH session to install it (or use the plugin page):

```bash
plugin_manager install_bundle cc-bridge-plugin
# tools appear as mcp__cc-bridge__cc_who / cc_send / cc_recv / cc_status
```

**Using it without DSH** (the CLI, Antigravity wiring, another MCP host) is the only case for a global install:

```bash
npm i -g cc-msg-bridge
```

The plugin bundle alone gives a DSH session the four MCP tools through **one** shared bridge (`dsh-bridge`); replies must be fetched with `cc_recv`. The per-session setup — a resident bridge for every DSH session, replies pushed into the conversation within seconds, native `cc_send` / `cc_who` / `cc_status` tools — is in [`tools/dsh/`](tools/dsh/) + [`native/`](native/), see "DSH integration" below.

## CLI usage (works without DSH)

```bash
cc-bridge who                                  # list peers (name, status, pid, session)
cc-bridge send eng-agent "run the tests"       # inject by name; idle sessions get woken
cc-bridge send loop-eng "status?" --as dsh-a8c82   # send as another peer identity
cc-bridge recv 60                              # wait up to 60s for replies
cc-bridge mcp                                  # stdio MCP server (what DSH spawns)
cc-bridge bridges status|start|stop|restart    # manage the DSH/agy bridge supervisor + daemons
cc-bridge setup [--uninstall]                  # wire the MCP entry into Antigravity / Gemini CLIs
cc-bridge agy-bridge --conversation <id> [--profile agy|agycli]   # bridge one Antigravity conversation (desktop IDE / CLI store)
```

## How it works

Reverse-engineered from the Claude Code binary and verified on the wire (full details in [PROTOCOL.md](PROTOCOL.md)):

1. Every CC session publishes a live record at `~/.claude/sessions/<pid>.json` (including its inbox pipe address) and writes a peer auth key to `<pid>.<sha256(lowercased pipe path)>.key`.
2. Sending = connect to the target's inbox pipe, write an auth line `{type:'auth', token:<target key's peerToken>}`, then a user frame (`cross-session-message` envelope), disconnect; idle targets get a `notify_when_idle` control frame to wake them.
3. cc-bridge itself registers as a peer, so CC replies with its own native `SendMessage` tool — the last hop is the genuine article, nothing forged.
4. Antigravity is driven through its official local `agentapi` CLI (send-message, conversation metadata) — no reverse engineering either.

## DSH integration (optional)

[`tools/dsh/`](tools/dsh/) adds push delivery into DeepSeek Harness (DSH) sessions: a per-session resident daemon injects incoming peer messages into the DSH conversation via its local web API within seconds (steer mode by default — mid-turn injection, no queueing), plus a supervisor that auto-bridges every DSH session (7-day activity gate, archived sessions excluded) and the newest Antigravity conversations, keeps the bridges alive, follows session renames and cleans up registry ghosts. [`native/plugin.js`](native/plugin.js) registers `cc_send` / `cc_who` / `cc_status` as native DSH tools, so the sender identity is derived from the calling session automatically. Details in [tools/dsh/README.md](tools/dsh/README.md).

Manage the supervisor and all bridges with one command — `cc-bridge bridges status|start|stop|restart`. After changing bridge-side code, run `cc-bridge bridges restart`: it stops the supervisor, kills every `dsh-*` / `agy-*` / `agycli-*` daemon and starts a fresh supervisor that respawns all bridges on the new code.

**Two Antigravity stores.** The desktop IDE keeps its conversations in `~/.gemini/antigravity`; the Antigravity CLI (the runtime Winc runs) keeps them in `~/.gemini/antigravity-cli`. The two share nothing, and one conversation id can exist in both. cc-bridge wires them the same way as two profiles: bridges are named `agy-<id5>（title）` for the IDE and `agycli-<id5>（title）` for the CLI, `cc_who` shows `session=agy:xxxxxxxx` / `session=agycli:xxxxxxxx`, and the supervisor keeps the newest conversations of each store bridged. A message that cannot be delivered (that Antigravity runtime is not running) is reported back to the sender as `⚠️ 未送达 <bridge>：<reason>` instead of being dropped.

## Environment

| Variable | Default | Description |
|---|---|---|
| `CC_BRIDGE_NAME` | `dsh-bridge` | Name registered in the CC peer list |
| `CC_BRIDGE_PIPE` | `\\.\pipe\cc-msg-<name>` | Inbox pipe (follows the name) |
| `CC_BRIDGE_SESSIONS_DIR` | `~/.claude/sessions` | Registry dir (for tests) |
| `CC_BRIDGE_INBOX_FILE` | `~/.cc-bridge/inbox.jsonl` | Persistent inbox; one JSON line per received message, tail-able by external programs |
| `PUSH_MODE` | `steer` | DSH daemon injection mode: `steer` (mid-turn, immediate) or `queue` (wait for turn end) |
| `AGY_REPLY_WATCH` | off | `1` on the supervisor lets agy bridges forward agent replies automatically (agy normally answers through its own `cc_send`) |

## Compatibility

- Claude Code ≥ 2.1.327 (v2 protocol; verified against 2.1.329 – 2.1.358)
- Windows (named pipes). macOS/Linux use Unix domain sockets with a different path convention — untested.
- Node ≥ 18. Depends on `fzstd` (DSH session titles); Antigravity reply reading uses `node:sqlite` (Node ≥ 22) or falls back to Python's `sqlite3`.
- **Bypass-mode receivers (CC ≥ 2.1.329)**: sessions running without permission prompts hold external messages by default ("Held a message from an unidentified session…"). To deliver into them, add `"crossSessionInbound": "accept"` to `~/.claude/settings.json`. Prompting-mode sessions are not affected.

## Risks

The protocol is reverse-engineered, not an official commitment. If a CC upgrade changes fields, cc-bridge fails loudly (it never silently drops messages) — update the package then.

## License

[MIT](LICENSE)
