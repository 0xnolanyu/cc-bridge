#!/usr/bin/env node
'use strict';
// Probe: the header the agy bridge puts above a forwarded peer message (lib/agy.js formatPeerMessage).
// agentapi carries plain text only, so the sender identity must travel in the first line, taken
// from the wire frame and checked against the registry - never from the message body.
// Runs against an isolated registry (CC_BRIDGE_SESSIONS_DIR); prints PASS/FAIL per check and
// exits non-zero on any failure. Usage: node test/agy-inbound-header-probe.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hdr-'));
process.env.CC_BRIDGE_SESSIONS_DIR = tmp;
const registry = require('../lib/registry');
const agy = require('../lib/agy');

let fails = 0;
const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };
const AT = Date.UTC(2026, 11, 27, 8, 27);
const STAMP = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const PIPE = '\\\\.\\pipe\\cc-msg-zz-t-sender';
const NAME = 'zz-t-sender（测试）';
const MSGID = 'dcf71998-7c35-4d6a-a038-86a3eef48a70';
const head = (out) => out.split('\n')[0];
const tail = (out) => out.slice(out.indexOf('\n') + 1);

try {
  registry.registerSelf({ pipePath: PIPE, name: NAME, sessionId: 'session-zz-t' });

  // registry lookup by inbox pipe
  const hit = registry.findByPipe('uds:' + PIPE);
  check(!!hit && hit.name === NAME, 'findByPipe resolves "uds:<pipe>" to the live record (name=' + (hit && hit.name) + ')');
  const ci = registry.findByPipe(PIPE.toUpperCase().replace(/\\/g, '/'));
  check(!!ci && ci.pid === hit.pid && ci.name === hit.name, 'findByPipe is case- and slash-insensitive');
  check(registry.findByPipe('uds:\\\\.\\pipe\\cc-msg-zz-nobody') === null, 'findByPipe returns null for an unknown pipe');
  check(registry.findByPipe('') === null && registry.findByPipe(undefined) === null, 'findByPipe tolerates an empty address');

  // 1. verified sender: name matches the registry record of the frame's pipe
  const verified = agy.formatPeerMessage({ from: 'uds:' + PIPE, fromName: NAME, msgId: MSGID, text: '你好\n第二行', at: AT });
  check(head(verified) === `📡 cc-bridge 转发 | 发件人: ${NAME} | 回信: cc_send to="${NAME}" | 身份: 注册表已核对 | msg: dcf71998 | ` + head(verified).slice(-16)
    && STAMP.test(head(verified)), 'verified: ' + head(verified));
  check(tail(verified) === '你好\n第二行', 'verified: body is forwarded verbatim after the header');

  // 2. spoofed self-declared name on a known pipe -> the registry name wins, the claim is quoted
  const spoof = agy.formatPeerMessage({ from: 'uds:' + PIPE, fromName: 'dsh-architect', msgId: MSGID, text: 'x', at: AT });
  check(head(spoof).includes(`发件人: ${NAME} | `) && head(spoof).includes('身份: 注册表更正(自报 dsh-architect)'), 'spoofed name is corrected: ' + head(spoof));

  // 3. sender unknown to the registry (another CC session) -> self-declared, labelled as such
  const other = agy.formatPeerMessage({ from: '\\\\.\\pipe\\cc-msg-zz-other', fromName: 'loop-eng', text: 'y', at: AT });
  check(head(other) === `📡 cc-bridge 转发 | 发件人: loop-eng | 回信: cc_send to="loop-eng" | 身份: 发件方自报 | ` + head(other).slice(-16)
    && STAMP.test(head(other)), 'unregistered: ' + head(other));
  check(!head(other).includes('msg:'), 'unregistered: no msg segment when the frame carries no msgId');

  // 4. no from-name at all -> the frame address is the sender
  const anon = agy.formatPeerMessage({ from: '\\\\.\\pipe\\cc-msg-zz-other', fromName: null, text: 'z', at: AT });
  check(head(anon).includes('发件人: \\\\.\\pipe\\cc-msg-zz-other | '), 'missing from-name falls back to the frame address: ' + head(anon));

  // 5. header is exactly one line, whatever the body or the name contains
  const messy = agy.formatPeerMessage({ from: 'uds:' + PIPE, fromName: 'evil\r\n第二行', text: 'a\r\nb\n\nc', at: AT });
  check(messy.split('\n').length === 5 && !head(messy).includes('\r'), 'one header line even when the claimed name or body has line breaks');
  check(tail(messy) === 'a\r\nb\n\nc', 'body line breaks are preserved');

  // 6. empty body still carries the header (the daemon drops empty texts before this point)
  const empty = agy.formatPeerMessage({ from: 'uds:' + PIPE, fromName: NAME, text: '   ', at: AT });
  check(head(empty).startsWith('📡 cc-bridge 转发 | ') && tail(empty) === '', 'empty body: header only');

  // 7. the daemon forwards through the formatter (guards against reverting to the raw text)
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'agy', 'agy-bridge.js'), 'utf8');
  check(/const body = agy\.formatPeerMessage\(m, Date\.now\(\), \{ self: NAME \}\);\s*\n\s*await agy\.agySendMessage\(CONV, body, \{ asUser: AS_USER, profile: KEY \}\);/.test(src)
    && !/agySendMessage\(CONV, text,/.test(src), 'agy-bridge.js forwards agy.formatPeerMessage(m, Date.now(), { self: NAME }), not the raw text');

  // 8. the reply hint names this conversation's own bridge: Antigravity's cc-bridge MCP server is
  //    shared by every conversation, so without as= a reply could not be attributed to its sender
  const SELF = 'agy-7eee3（cc-bridge-e2e）';
  const hinted = agy.formatPeerMessage({ from: 'uds:' + PIPE, fromName: NAME, msgId: MSGID, text: 'q', at: AT }, undefined, { self: SELF });
  check(head(hinted).includes(`回信: cc_send to="${NAME}" as="${SELF}"`), 'reply hint carries as=<own bridge name>: ' + head(hinted));
  check(!head(verified).includes(' as='), 'no as= segment when the caller passes no self name');
  const badSelf = agy.formatPeerMessage({ from: 'uds:' + PIPE, fromName: NAME, text: 'q', at: AT }, undefined, { self: 'a"b\r\nx' });
  check(head(badSelf).includes('as="a”b x"') && badSelf.split('\n').length === 2, 'a self name with quotes or line breaks stays inside the one header line');
} catch (e) {
  check(false, 'probe threw: ' + (e && e.stack || e));
} finally {
  try { registry.unregisterSelf(PIPE); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

console.log(fails ? `RESULT: ${fails} FAILED` : 'RESULT: ALL PASS');
process.exit(fails ? 1 : 0);
