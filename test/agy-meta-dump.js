'use strict';
// full get-conversation-metadata dump — hunt for a title field
const { execFileSync } = require('child_process');
const agy = require('../lib/agy');
const ls = agy.findLs();
const exe = agy.findAgentApi();
const out = execFileSync(exe.exe, [...exe.preArgs, 'get-conversation-metadata', '4a7e3ca1-a3f9-418b-8003-5998a2570d0d'], {
  encoding: 'utf8', timeout: 30000,
  env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: ls.address, ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken },
});
console.log(out.slice(0, 3000));
