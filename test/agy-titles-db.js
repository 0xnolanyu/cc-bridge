'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('C:/Users/Administrator/.gemini/antigravity/conversation_summaries.db', { readOnly: true });
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
console.log('TABLES:', JSON.stringify(tables.map(t => t.name)));
for (const t of tables.map(t => t.name)) {
  try {
    const cols = db.prepare('PRAGMA table_info(' + t + ')').all();
    console.log('COLS ' + t + ':', cols.map(c => c.name).join(','));
    const sample = db.prepare('SELECT * FROM ' + t + ' LIMIT 3').all();
    for (const r of sample) console.log('ROW ' + t + ':', JSON.stringify(r).slice(0, 400));
  } catch (e) { console.log('ERR ' + t + ': ' + e.message); }
}
