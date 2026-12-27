'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('C:/Users/Administrator/.gemini/antigravity/conversation_summaries.db', { readOnly: true });
const rows = db.prepare("SELECT conversation_id, title, preview, status, last_modified_time FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 8").all();
for (const r of rows) console.log(JSON.stringify(r).slice(0, 260));
