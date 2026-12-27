'use strict';
// agy smoke test: LS discovery + sqlite reply reader + agentapi wrapper.
// usage: node test/agy-smoke.js [--conv <id>] [--send "text"]
const path = require('path');
const agy = require('../lib/agy');

(async () => {
  const ls = agy.findLs();
  console.log('LS:', ls ? `${ls.address} v${ls.version} pid=${ls.pid}` : 'NOT FOUND');
  if (!ls) process.exit(1);
  console.log('agentApi entry:', JSON.stringify(agy.findAgentApi()));

  const ci = process.argv.indexOf('--conv');
  const conv = (ci > 0 && process.argv[ci + 1]) || '4a7e3ca1-a3f9-418b-8003-5998a2570d0d';
  const max = await agy.maxStepIdx(conv);
  console.log(`conv ${conv} maxIdx=${max}`);

  const replies = await agy.readAgentReplies(conv, -1);
  for (const r of replies) console.log(`  reply idx=${r.idx} len=${r.text.length}: ${r.text.slice(0, 120).replace(/\n/g, ' | ')}`);

  if (process.argv.includes('--send')) {
    const text = process.argv[process.argv.indexOf('--send') + 1];
    const r = await agy.agySendMessage(conv, text);
    console.log('send-message ok:', JSON.stringify(r).slice(0, 200));
  }
})().catch(e => { console.error('SMOKE FAIL:', e.message); process.exit(1); });
