const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const {spawnSync} = require('node:child_process');
const {pathToFileURL} = require('node:url');

describe('ChatGPT session routing and idle recovery', function () {
  let dir, routing, locks;
  before(async () => {
    routing = await import('../src/textgenhub/webui/chatgpt/lib/session-routing.js');
    locks = await import('../src/textgenhub/webui/chatgpt/lib/attempt-lock.js');
  });
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgh-routing-')); });
  afterEach(() => { fs.rmSync(dir, {recursive:true, force:true}); });
  it('routes a new request around a busy session and keeps pinned requests pinned', async () => {
    const base=path.join(dir,'sessions.json');
    const sessions=[{index:0,debugPort:19001},{index:1,debugPort:19002}];
    const held=locks.acquireAttemptLock(base+'.19001.lock');
    try {
      await assert.rejects(routing.acquireSessionLock(sessions,0,base));
      const result=await routing.acquireSessionLock(sessions,0,base,{allowFallback:true});
      assert.equal(result.session.index,1); assert.equal(result.rerouted,true);
      assert.equal(result.lock.releaseIfSafe(),true);
    } finally { held.releaseIfSafe(); }
  });
  it('archives an idle dead-owner uncertain journal only with a free port', async () => {
    const server=net.createServer();
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=server.address().port, p=path.join(dir,'sessions.json.'+port+'.lock');
    const moduleUrl=pathToFileURL(path.resolve('src/textgenhub/webui/chatgpt/lib/attempt-lock.js')).href;
    const child=spawnSync(process.execPath,['--input-type=module','-e',
      `import {acquireAttemptLock} from ${JSON.stringify(moduleUrl)};
       const l=acquireAttemptLock(${JSON.stringify(p)}); l.mark('submission_uncertain');`]);
    assert.equal(child.status,0);
    const age=Date.now()-locks.SESSION_LOCK_IDLE_MS-60000;
    const rows=fs.readFileSync(p,'utf8').trim().split('\n').map(JSON.parse);
    for(const row of rows) row.observed_ms=age;
    fs.writeFileSync(p,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    fs.utimesSync(p,age/1000,age/1000);
    try { assert.equal(await locks.reapIdleSessionLock(p,port),false); }
    finally { await new Promise(resolve=>server.close(resolve)); }
    assert.equal(await locks.reapIdleSessionLock(p,port),true);
    const archive=fs.readdirSync(dir).find(n=>n.includes('.abandoned-journal.'));
    const record=JSON.parse(fs.readFileSync(path.join(dir,archive),'utf8'));
    assert.equal(record.recovery_mode,'idle_dead_owner');
    assert.equal(record.replay_permitted,false);
    assert.equal(record.remote_completion_verified,false);
  });
  it('keeps old active and unverifiable locks', async () => {
    const p=path.join(dir,'sessions.json.19003.lock');
    const lock=locks.acquireAttemptLock(p);
    const rows=fs.readFileSync(p,'utf8').trim().split('\n').map(JSON.parse);
    const age=Date.now()-locks.SESSION_LOCK_IDLE_MS-60000;
    rows[0].observed_ms=age;
    fs.writeFileSync(p,JSON.stringify(rows[0])+'\n'); fs.utimesSync(p,age/1000,age/1000);
    assert.equal(await locks.reapIdleSessionLock(p,19003),false);
    lock.releaseIfSafe();
    fs.writeFileSync(p,''); fs.utimesSync(p,age/1000,age/1000);
    assert.equal(await locks.reapIdleSessionLock(p,19003),false);
  });
});
