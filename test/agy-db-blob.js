'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('C:/Users/Administrator/.gemini/antigravity/conversations/4a7e3ca1-a3f9-418b-8003-5998a2570d0d.db', { readOnly: true });
for (const row of db.prepare('SELECT id, data FROM trajectory_metadata_blob LIMIT 5').all()) {
  const s = String(row.data);
  console.log('BLOB id=' + row.id + ' len=' + s.length + ' head=' + s.slice(0, 600));
}
