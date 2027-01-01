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
  async function unusedPort(){
    const server=net.createServer();
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=server.address().port;
    await new Promise(resolve=>server.close(resolve));
    return port;
  }
  function writeV1(p,phase='submission_uncertain'){
    const acquired=Date.now()-locks.SESSION_LOCK_IDLE_MS-60000;
    const owner='12345678-1234-1234-1234-123456789abc';
    const phases=phase==='acquired'?['acquired']:['acquired',phase];
    fs.writeFileSync(p,phases.map(name=>JSON.stringify({schema_version:1,owner,pid:2147483647,
      phase:name,observed_ms:acquired})).join('\n')+'\n');
    fs.utimesSync(p,acquired/1000,acquired/1000);
    return acquired;
  }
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

  it('can lock a retired session by stable ID when its numeric index is active again', async () => {
    const base=path.join(dir,'sessions.json');
    const current={index:0,id:'new-session',debugPort:19011};
    const retired={index:0,id:'old-session',debugPort:19012};
    const result=await routing.acquireSessionLock([current,retired],retired,base);
    assert.equal(result.session.id,'old-session');
    assert.equal(result.rerouted,false);
    assert.equal(result.lock.releaseIfSafe(),true);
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

  it('automatically recovers a legacy journal whose PID was reused after acquisition',async()=>{
    const port=await unusedPort(),p=path.join(dir,'sessions.json.'+port+'.lock');
    const acquired=writeV1(p);
    const recovered=await locks.reapIdleSessionLock(p,port,{
      processInspector:()=>({state:'present',started_ms:acquired+7*24*60*60*1000})
    });
    assert.equal(recovered,true);
    assert.equal(fs.existsSync(p),false);
    const name=fs.readdirSync(dir).find(n=>n.includes('.abandoned-journal.'));
    const archive=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
    assert.equal(archive.recovery_mode,'idle_dead_owner');
    assert.equal(archive.replay_permitted,false);
    assert.equal(archive.remote_completion_verified,false);
    assert.equal(archive.loopback_port_reserved,true);
  });

  it('routes concurrent requests to distinct sessions while recovering a stale legacy lock',async()=>{
    const base=path.join(dir,'sessions.json');
    const ports=await Promise.all([unusedPort(),unusedPort(),unusedPort()]);
    const sessions=ports.map((debugPort,index)=>({index,debugPort}));
    writeV1(base+'.'+ports[0]+'.lock');
    const processInspector=()=>({state:'absent'});
    const results=await Promise.all([0,1,2].map(()=>routing.acquireSessionLock(
      sessions,0,base,{allowFallback:true,processInspector}
    )));
    assert.deepEqual(new Set(results.map(r=>r.session.index)),new Set([0,1,2]));
    assert.equal(new Set(results.map(r=>r.lock.owner)).size,3);
    assert.equal(results.filter(r=>r.rerouted).length,2);
    assert.ok(results.every(r=>fs.existsSync(base+'.'+r.session.debugPort+'.lock')));
    for(const result of results) assert.equal(result.lock.releaseIfSafe(),true);
  });
 });
