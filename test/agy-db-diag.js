'use strict';
// Diagnose: where does the reply text actually live in the conversation db?
const fs = require('fs');
const path = require('path');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');
const needle = process.argv[2] || 'ACK-LIB';
const conv = '4a7e3ca1-a3f9-418b-8003-5998a2570d0d';
const dbPath = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations', conv + '.db');
const db = new DatabaseSync(dbPath, { readOnly: true });
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
console.log('tables:', tables.join(', '));
for (const t of tables) {
  const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(t).replace(/"/g, '')})`).all();
  console.log(`-- ${t}: ${cols.map(c => c.name).join(', ')}`);
  for (const c of cols) {
    try {
      const hits = db.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE CAST("${c.name}" AS TEXT) LIKE ?`).all('%' + needle + '%');
      if (hits[0].n > 0) console.log(`   HIT ${t}.${c.name}: ${hits[0].n} row(s) contain "${needle}"`);
    } catch (_) {}
  }
}
// dump the agent-reply step (type=15) payload decoded as latin1-printable preview
const rows = db.prepare('SELECT idx, length(step_payload) AS len FROM steps WHERE step_type = 15 ORDER BY idx DESC LIMIT 1').all();
if (rows.length) {
  const r = db.prepare('SELECT step_payload FROM steps WHERE step_type = 15 AND idx = ?').get(rows[0].idx);
  const v = r.step_payload;
  const buf = Buffer.isBuffer(v) ? v : (typeof v === 'string' && /^[\d,\s]+$/.test(v) ? Buffer.from(v.split(',').map(x => parseInt(x, 10))) : Buffer.from(String(v), 'utf8'));
  console.log(`latest agent reply idx=${rows[0].idx} payloadLen=${rows[0].len} decodedBytes=${buf.length}`);
  const ascii = buf.toString('latin1').replace(/[^\x20-\x7e]/g, '.');
  console.log('latin1 preview:', ascii.slice(0, 600));
  const i = ascii.indexOf(needle);
  console.log(`"${needle}" at latin1 offset:`, i);
  if (i >= 0) console.log('context:', ascii.slice(Math.max(0, i - 80), i + 120));
}
db.close();
