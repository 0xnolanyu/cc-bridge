'use strict';
// list agy conversation db tables + hunt for a title column
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('C:/Users/Administrator/.gemini/antigravity/conversations/4a7e3ca1-a3f9-418b-8003-5998a2570d0d.db', { readOnly: true });
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
console.log('TABLES:', JSON.stringify(tables.map(t => t.name)));
for (const t of tables.map(t => t.name)) {
  try {
    const cols = db.prepare('PRAGMA table_info(' + t + ')').all();
    console.log('COLS ' + t + ':', cols.map(c => c.name).join(','));
  } catch (e) { console.log('COLS ' + t + ' ERR ' + e.message); }
}
