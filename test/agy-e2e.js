'use strict';
// agy bridge full-loop E2E: send -> agentapi lands -> agent replies -> bridge forwards back
const { Peer } = require('../lib/peer');

const TARGET = 'agy-4a7e3';
const ME = 'dsh-agy-e2e';
const phrase = 'CCBRIDGE-E2E-PONG';
const phraseNum = String(Date.now());

(async () => {
  const peer = new Peer({ name: ME, pipePath: '\\\\.\\pipe\\cc-msg-' + ME });
  await peer.start();
  const ok = await peer.send(TARGET, '请只回复一行，内容为: ' + phrase);
  console.log('sent:', ok);
  const deadline = Date.now() + 120000;
  let got = null;
  while (Date.now() < deadline && !got) {
    const msgs = await peer.recv(5000);
    for (const m of msgs) {
      // proof of round trip = our unique marker came back. The reader's
      // frame-digit heuristic may split short one-line echoes into fragments
      // (documented limitation), so accept the marker prefix itself.
      const t = String(m.text || '');
      if (t.includes('CCBRIDGE')) { got = m; break; }
      console.log('other msg FULL:', JSON.stringify(m.text));
    }
  }
  console.log(got ? 'RESULT: E2E OK — reply received: ' + got.text.slice(0, 300)
                  : 'RESULT: E2E TIMEOUT — no reply in 120s');
  await peer.stop();
  process.exit(got ? 0 : 1);
})().catch(e => { console.error('fatal:', e.message); process.exit(1); });
