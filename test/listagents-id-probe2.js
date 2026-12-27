'use strict';
// Final check on Claude Code's ListAgents 6-hex "id": it follows the pipe path exactly
// (same hex tail under different prefixes gives different ids), so test hash slices of the
// FULL path in several encodings against the four measured values.
const crypto = require('crypto');
const cases = {
  '\\\\.\\pipe\\LOCAL\\cc-msg-a1b2c3d4e5f60718293a4b5c6d7e8f90': '40697c',
  '\\\\.\\pipe\\LOCAL\\cc-msg-0f9e8d7c6b5a4938271605f4e3d2c1b0': 'f443f8',
  '\\\\.\\pipe\\cc-msg-a1b2c3d4e5f60718293a4b5c6d7e8f90': '6e2862',
  '\\\\.\\pipe\\cc-msg-zz-probe-n4': '0c336f',
  '\\\\.\\pipe\\zz-probe-alpha': 'c9eccc',
  '\\\\.\\pipe\\zz-probe-alpha-2': '2cfbaa',
  '\\\\.\\pipe\\zz-probe-beta': '491abb',
};
const forms = (p) => ({
  p, pL: p.toLowerCase(), pU: p.toUpperCase(),
  uds: 'uds:' + p, udsL: ('uds:' + p).toLowerCase(),
  noLocal: p.replace('\\LOCAL\\', '\\'),
  tail: p.split('\\').pop(),
});
const algs = ['sha256', 'sha1', 'md5', 'sha512', 'sha3-256', 'blake2b512', 'blake2s256'];
const encodings = { utf8: 'utf8', utf16le: 'utf16le', latin1: 'latin1' };
let total = 0;
for (const [p, want] of Object.entries(cases)) {
  const hits = [];
  for (const [fk, v] of Object.entries(forms(p))) for (const alg of algs) for (const [ek, enc] of Object.entries(encodings)) {
    const buf = Buffer.from(v, enc);
    const digests = [crypto.createHash(alg).update(buf).digest('hex'), crypto.createHash(alg).update(buf).digest('base64').toLowerCase(), crypto.createHash(alg).update(buf).digest('base64url').toLowerCase()];
    if (alg !== 'sha3-256' && alg !== 'blake2b512' && alg !== 'blake2s256') digests.push(crypto.createHmac(alg, '').update(buf).digest('hex'));
    for (const h of digests) {
      for (let off = 0; off + 6 <= h.length; off++) if (h.slice(off, off + 6) === want) hits.push(`${alg}/${fk}/${enc}@${off}`);
    }
  }
  total += hits.length;
  console.log(want, '<-', p, '=>', hits.join(' ') || '(no hit)');
}
console.log('total hits:', total);
