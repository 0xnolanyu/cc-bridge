'use strict';
// Where does Claude Code's ListAgents 6-hex "id" come from?
// Measured so far: the id follows the PIPE (unchanged on re-register, moves when the pipe moves),
// and is NOT a plain sha256/sha1/md5 of the pipe path. Native CC pipes are shaped
// \\.\pipe\LOCAL\cc-msg-<32hex>. Test whether the id is derived from that 32hex, and whether
// the pipe SHAPE itself changes how CC treats the peer (listing, ordering, anything).
// usage: node test/listagents-id-probe.js
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { Peer } = require('../lib/peer');

const CLAUDE = 'C:\\Users\\Administrator\\.local\\bin\\claude.exe';
const listIds = () => {
  const out = execFileSync(CLAUDE, ['-p', 'Call ListAgents now, then output ONLY a raw JSON array of {name, id} for every row it returns. No prose.', '--output-format', 'json', '--max-turns', '3'], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  const line = out.split('\n').filter(l => l.trim().startsWith('{')).pop();
  return JSON.parse(JSON.parse(line).result);
};

async function probe(label, spec) {
  const p = new Peer(spec);
  await p.start();
  try {
    const row = listIds().find(r => r.name === spec.name);
    console.log(label.padEnd(44), '->', row ? row.id : '(NOT LISTED)');
    return row && row.id;
  } finally { p.stop(); }
}

(async () => {
  const hexA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const hexB = '0f9e8d7c6b5a4938271605f4e3d2c1b0';
  const a = await probe('native shape, hexA', { name: 'zz-probe-n1', pipePath: '\\\\.\\pipe\\LOCAL\\cc-msg-' + hexA });
  console.log('   hexA[:6] =', hexA.slice(0, 6), '| sha256(hexA)[:6] =', crypto.createHash('sha256').update(hexA).digest('hex').slice(0, 6));
  const b = await probe('native shape, hexB', { name: 'zz-probe-n2', pipePath: '\\\\.\\pipe\\LOCAL\\cc-msg-' + hexB });
  console.log('   hexB[:6] =', hexB.slice(0, 6), '| sha256(hexB)[:6] =', crypto.createHash('sha256').update(hexB).digest('hex').slice(0, 6));
  const c = await probe('native shape no LOCAL, hexA', { name: 'zz-probe-n3', pipePath: '\\\\.\\pipe\\cc-msg-' + hexA });
  const d = await probe('free-form name pipe (current bridge style)', { name: 'zz-probe-n4', pipePath: '\\\\.\\pipe\\cc-msg-zz-probe-n4' });
  console.log(JSON.stringify({ a, b, c, d }));
})().catch(e => { console.error('probe failed:', e.message); process.exit(1); });
