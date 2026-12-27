'use strict';
// Targeted scan of a binary for ASCII code fragments around given literal keys.
// usage: node bin-scan.js <file> <out.txt> <width> <maxPerKey> <key>...   (keys are literal, case-sensitive)
const fs = require('fs');
const [file, out, widthS, maxS, ...keys] = process.argv.slice(2);
const width = Number(widthS) || 500, maxPer = Number(maxS) || 3;
const buf = fs.readFileSync(file);
const latin = buf.toString('latin1');
const lines = [];
for (const key of keys) {
  let start = 0, shown = 0;
  while (shown < maxPer) {
    const i = latin.indexOf(key, start);
    if (i < 0) break;
    const a = Math.max(0, i - Math.round(width * 0.6));
    const seg = latin.slice(a, Math.min(latin.length, a + width)).replace(/[^\x20-\x7e]/g, '·');
    lines.push(`### [${key}] @${i}`, seg);
    start = i + key.length; shown++;
  }
}
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log('written', out, lines.length / 2, 'segments');
