'use strict';
// One-time agent wiring for third-party installs: detect which agent CLIs live
// on this machine and merge the cc-bridge MCP entry into each one's config.
// Called by `cc-bridge setup` (manual) — the DSH plugin bundle stays config-only.
// Rules: JSON merge only (never rewrite user keys), one-time .cc-bridge-bak
// backup per file, idempotent (safe to re-run on every upgrade), symmetric
// uninstall.
const os = require('os');
const path = require('path');
const fs = require('fs');

const VERSION = require('../package.json').version;
const SERVER_JS = path.join(__dirname, '..', 'mcp', 'server.js');

const ENTRY = () => ({
  command: process.execPath,
  args: [SERVER_JS, 'mcp'],
  // CALLER_DETECT=agy: this one server serves every agy conversation, so mcp/server.js works
  // out the calling conversation itself when a cc_send arrives without as= (lib/agy.js findPendingCaller).
  env: { CC_BRIDGE_NAME: 'agy-mcp', CC_BRIDGE_CALLER_DETECT: 'agy' },
  _ccBridgeVersion: VERSION,
});

const HOME = os.homedir();
// agy reads MCP servers from (all same shape; existing files only):
const TARGETS = [
  path.join(HOME, '.gemini', 'config', 'mcp_config.json'),        // live IDE (config_dir default)
  path.join(HOME, '.gemini', 'antigravity-ide', 'mcp_config.json'), // older layout
  path.join(HOME, '.gemini', 'settings.json'),                    // gemini CLI mode
];

function detectAgents() {
  return {
    dsh: fs.existsSync(path.join(HOME, '.dsh')),
    claude: fs.existsSync(path.join(HOME, '.claude')),
    agy: fs.existsSync(path.join(HOME, '.gemini', 'antigravity')) || fs.existsSync(path.join(HOME, '.gemini', 'antigravity-cli')),
  };
}

function mergeConfig(file, { remove = false } = {}) {
  const out = { file, action: 'skip' };
  if (!fs.existsSync(file)) { out.action = 'absent'; return out; }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    out.action = 'unparsable (' + e.message.slice(0, 60) + ')'; return out;
  }
  if (!raw.mcpServers) raw.mcpServers = {};
  const bak = file + '.cc-bridge-bak';
  if (!remove && !fs.existsSync(bak)) { try { fs.copyFileSync(file, bak); out.backup = bak; } catch (_) {} }
  if (remove) {
    if (!raw.mcpServers['cc-bridge']) { out.action = 'clean'; return out; }
    delete raw.mcpServers['cc-bridge'];
    out.action = 'removed';
  } else {
    raw.mcpServers['cc-bridge'] = ENTRY();
    out.action = 'written';
  }
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
  return out;
}

function run({ uninstall = false } = {}) {
  const detected = detectAgents();
  const report = { version: VERSION, detected, server: SERVER_JS, updated: [] };
  if (!detected.agy) report.note = 'no Antigravity data dir (~/.gemini/antigravity or ~/.gemini/antigravity-cli) — nothing to configure';
  for (const f of TARGETS) report.updated.push(mergeConfig(f, { remove: uninstall }));
  return report;
}

module.exports = { detectAgents, run, TARGETS };
