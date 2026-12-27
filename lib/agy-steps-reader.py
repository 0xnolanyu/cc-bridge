#!/usr/bin/env python3
"""Child reader for lib/agy.js: stdin JSON {db, fromIdx} -> stdout JSON
{maxIdx, replies:[{idx,text}]} (python sqlite3 fallback for old node)."""
import json, re, sqlite3, sys

inp = json.loads(sys.stdin.read())
db = sqlite3.connect("file:%s?mode=ro" % inp["db"].replace("\\", "/"), uri=True)
cur = db.cursor()

# title mode: {db: <conversation_summaries.db>, titlesFor: [conversationId, ...]}
if inp.get("titlesFor"):
    rows = cur.execute("SELECT conversation_id, title, preview FROM conversation_summaries").fetchall()
    by_id = {r[0]: r for r in rows}
    titles = {}
    for cid in inp["titlesFor"]:
        r = by_id.get(cid)
        titles[cid] = {"title": r[1] if r else "", "preview": r[2] if r else ""}
    sys.stdout.write(json.dumps({"titles": titles}))
    sys.exit(0)

rows = cur.execute(
    "SELECT idx, step_payload FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx",
    (inp["fromIdx"],),
).fetchall()
try:
    max_idx = cur.execute("SELECT COALESCE(MAX(idx), -1) FROM steps").fetchone()[0]
except Exception:
    max_idx = inp["fromIdx"]
db.close()

JUNK = [
    r"^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$",
    r"^[0-9a-fA-F]{16,}$",
    r"^sessionID",
    r"^[0-9T:.Z+-]{10,}$",
    r"^[A-Za-z0-9+/=]{24,}$",
    r"^(antigravity|gemini|google|MESSAGE_|STEP_|PRIORITY_)",
    r"^[A-Za-z0-9]{20,}$",
    r"^[0-9]{10,}[A-Za-z]?$",
    r"^\$?[a-z]?\$?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-",
]
RUN = re.compile(r"[\x20-\x7e\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef，。！？、；：“”‘’（）《》【】…—]{8,}")

def payload_to_bytes(v):
    if v is None:
        return b""
    if isinstance(v, (bytes, bytearray)):
        return bytes(v)
    buf = str(v).encode("utf-8")
    # the LS nests the real protobuf as repeated comma-separated decimal dumps —
    # decode each layer until the bytes stop being digit/comma text (max 5 layers)
    for _ in range(5):
        txt = buf.decode("latin-1", "replace").strip()
        if not re.fullmatch(r"[\d,\s]+", txt):
            break
        try:
            nxt = bytes(int(x) for x in txt.split(",") if x.strip() != "")
        except Exception:
            break
        if not nxt:
            break
        buf = nxt
    return buf

def extract(raw):
    s = payload_to_bytes(raw).decode("utf-8", "replace")
    keep = [r.strip() for r in RUN.findall(s) if not any(re.search(j, r) for j in JUNK)]
    out = []
    seen = set()
    for t in keep:
        stem = re.sub(r"`+$", "", t)
        stem = re.sub(r"(?<=[A-Za-z])[0-9]$", "", stem)
        if t and t not in seen and not (len(stem) >= 8 and stem in seen):
            out.append(t)
        seen.add(t)
        if len(stem) >= 8:
            seen.add(stem)
    return " · ".join(out)[:1200]

replies = []
for idx, payload in rows:
    text = extract(payload)
    if text:
        replies.append({"idx": int(idx), "text": text})
sys.stdout.write(json.dumps({"maxIdx": max_idx, "replies": replies}))
