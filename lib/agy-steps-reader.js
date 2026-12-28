'use strict';
// Child reader for lib/agy.js: stdin JSON {db, fromIdx} -> stdout JSON
// {maxIdx, replies:[{idx,text}]}; or {pendingCall:{server,tool}, dbs:[...]} ->
// {pending:[{db,convId,idx}]}. Needs node >= 22.5 (--experimental-sqlite).
const fs = require('fs');
const path = require('path');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { process.exit(3); }

const input = JSON.parse(fs.readFileSync(0, 'utf8'));

// pending-call mode: for each db, walk the newest steps downwards. The first step whose payload
// carries both markers ("ServerName":"<server>" and "ToolName":"<tool>" - JSON the language server
// embeds verbatim in the protobuf) is either the result step written after the tool ran (the call
// is over) or the call_mcp_tool step itself (step_type 15, no result above it: the call is in flight).
if (input.pendingCall) {
  const { server, tool } = input.pendingCall;
  const markServer = `"ServerName":${JSON.stringify(server)}`;
  const markTool = `"ToolName":${JSON.stringify(tool)}`;
  const pending = [];
  for (const dbPath of input.dbs || []) {
    let db = null;
    try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch (_) { continue; }
    try {
      const rows = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx DESC LIMIT 12').all();
      for (const row of rows) {
        const buf = payloadToBuf(row.step_payload);
        const s = buf ? buf.toString('utf8') : '';
        if (!s.includes(markServer) || !s.includes(markTool)) continue;
        if (Number(row.step_type) === 15) pending.push({ db: dbPath, convId: path.basename(dbPath).replace(/\.db$/, ''), idx: Number(row.idx) });
        break;
      }
    } catch (_) {} finally { try { db.close(); } catch (_) {} }
  }
  process.stdout.write(JSON.stringify({ pending }));
  process.exit(0);
}

const db = new DatabaseSync(input.db, { readOnly: true });

// title mode: {db: <conversation_summaries.db>, titlesFor: [conversationId, ...]}
if (input.titlesFor) {
  const rows = db.prepare('SELECT conversation_id, title, preview FROM conversation_summaries').all();
  const byId = new Map(rows.map(r => [r.conversation_id, r]));
  const titles = {};
  for (const id of input.titlesFor) {
    const r = byId.get(id);
    titles[id] = { title: (r && r.title) || '', preview: (r && r.preview) || '' };
  }
  process.stdout.write(JSON.stringify({ titles }));
  process.exit(0);
}

const rows = db.prepare('SELECT idx, step_type, step_payload FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx').all(input.fromIdx);
let maxIdx = input.fromIdx;
try { const m = db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM steps').get(); maxIdx = m ? m.m : input.fromIdx; } catch (_) {}
db.close();

// The step_payload is a protobuf blob; the reply text survives as printable
// UTF-8 runs. Strip uuid/base62/timestamp tokens, keep the readable runs.
const JUNK = [
  /^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/,
  /^[0-9a-fA-F]{16,}$/,
  /^sessionID/,
  /^[0-9T:.Z+-]{10,}$/,
  /^[A-Za-z0-9+/=]{24,}$/,
  /^(antigravity|gemini|google|MESSAGE_|STEP_|PRIORITY_)/,
  /^[A-Za-z0-9]{20,}$/,                      // base62 stream/step ids (no separators)
  /^[0-9]{10,}[A-Za-z]?$/,                   // timestamp-ish
  /^["']?\$?[a-z]?\$?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-/, // uuid with $/letter/quote prefix
  /^[A-Za-z0-9_-]*_[A-Za-z0-9_-]{10,}$/,     // underscore-bearing stream ids
];
function payloadToBuf(v) {
  if (v == null) return null;
  if (Buffer.isBuffer(v)) return v;
  let buf = Buffer.from(String(v), 'utf8');
  // the LS nests the real protobuf as repeated comma-separated decimal dumps —
  // decode each layer until the bytes stop being digit/comma text (max 5 layers)
  for (let i = 0; i < 5 && /^[\d,\s]+$/.test(buf.toString('latin1').trim()); i++) {
    const parts = buf.toString('latin1').trim().split(',').map(x => parseInt(x.trim(), 10)).filter(Number.isFinite);
    if (!parts.length) break;
    buf = Buffer.from(parts);
  }
  return buf;
}
function extract(buf) {
  const s = buf.toString('utf8');
  const runs = s.match(/[\x20-\x7e\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef，。！？、；：“”‘’（）《》【】…—]{8,}/g) || [];
  const keep = runs.filter(r => !JUNK.some(rx => rx.test(r)));
  // chunk framing repeats the text with a trailing digit/backtick — collapse to
  // the clean stem and prefer the variant that needs no stripping
  const byStem = new Map();
  const score = (t, key) => (t === key ? 0 : 1000) + t.length;
  for (const r of keep) {
    const t = r.trim();
    if (!t) continue;
    // strip chunk-frame markers only: trailing backticks, or ONE trailing digit
    // directly after a letter ("OK2"->"OK"); never eat real numeric tails ("...1262")
    const stem = t.replace(/`+$/, '').replace(/(?<=[A-Za-z])[0-9]$/, '');
    const key = stem.length >= 8 ? stem : t;
    const cur = byStem.get(key);
    if (!cur || score(t, key) < score(cur, key)) byStem.set(key, t);
  }
  return [...byStem.keys()].map(k => (k.length >= 8 ? k : byStem.get(k))).join(' · ').slice(0, 1200);
}
const replies = [];
for (const row of rows) {
  const text = extract(payloadToBuf(row.step_payload));
  if (text) replies.push({ idx: Number(row.idx), text });
}
process.stdout.write(JSON.stringify({ maxIdx, replies }));
