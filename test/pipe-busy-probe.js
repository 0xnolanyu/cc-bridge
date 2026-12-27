'use strict';
// Probe: a Peer whose inbox pipe is already taken must fail with an actionable error and leave
// no registry record behind (a record pointing at someone else's pipe would show up as a ghost
// peer in Claude Code's ListAgents).
// Run: node test/pipe-busy-probe.js   → prints PASS/FAIL lines, exits 1 on failure.
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REG = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bridge-pipe-busy-'));
process.env.CC_BRIDGE_SESSIONS_DIR = REG;
const { Peer } = require('../lib/peer');

const NAME = 'dsh-busy-probe';
const PIPE = '\\\\.\\pipe\\cc-msg-' + NAME + '-' + process.pid;

async function main() {
  const holder = net.createServer();
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.listen(PIPE, resolve); });

  const peer = new Peer({ name: NAME, pipePath: PIPE });
  let err = null;
  try { await peer.start(); } catch (e) { err = e; }

  let failed = false;
  const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failed = true; };
  check('start() rejected', !!err);
  check('error explains the busy pipe', !!err && /already in use/.test(err.message) && /CC_BRIDGE_NAME/.test(err.message));
  const left = fs.readdirSync(REG).filter((f) => f.endsWith('.json'));
  check(`no registry record left behind (found ${left.length})`, left.length === 0);
  check('no heartbeat timer running', peer.hbTimer === null);

  await new Promise((resolve) => holder.close(resolve));
  fs.rmSync(REG, { recursive: true, force: true });
  console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('probe crashed', e); process.exit(2); });
