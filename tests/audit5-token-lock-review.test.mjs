// Real processes exercise the production UI entrypoint, never a copied lock algorithm.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const moduleURL = new URL('../src/redeem-ui.mjs', import.meta.url).href
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kr-a5-tokenfix-'))
  t.after(() => {
    const names = readdirSync(dir)
    assert.ok(names.every(n => /^keyruo-ui-token\.json(?:\.lock.*)?$/.test(n)), 'cleanup contains only token fixtures')
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
function child(t, code, dir) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, KR_TOKEN_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = '', errors = ''
  proc.stderr.on('data', b => { errors += b })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('child deadline: ' + errors)) }, 8000)
    proc.stdout.on('data', b => {
      output += b
      const match = /RESULT (.+)\n/.exec(output)
      if (match) { clearTimeout(timer); resolve(JSON.parse(match[1])) }
    })
    proc.once('error', e => { clearTimeout(timer); reject(e) })
    proc.once('exit', code => { clearTimeout(timer); if (!/RESULT /.test(output)) reject(new Error('child exit ' + code + ': ' + errors)) })
  })
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit'); proc.kill('SIGKILL'); await exited
    }
  })
  return { proc, ready }
}
async function residual(t, dir, { owner = true, live = false, old = true } = {}) {
  const c = child(t, `import {mkdirSync,writeFileSync,utimesSync} from 'node:fs';import {join} from 'node:path';
const lock=join(process.env.KR_TOKEN_DIR,'keyruo-ui-token.json.lock');mkdirSync(lock);
${owner ? "writeFileSync(join(lock,'owner.json'),JSON.stringify({pid:process.pid,ts:Date.now()-120000,token:'fixture-owner'}));" : ''}
${old ? 'utimesSync(lock,new Date(Date.now()-120000),new Date(Date.now()-120000));' : ''}
console.log('RESULT '+JSON.stringify({pid:process.pid}));${live ? 'setInterval(()=>{},1000)' : ''}`, dir)
  const result = await c.ready
  if (!live && c.proc.exitCode === null) await once(c.proc, 'exit')
  return result
}
async function starter(t, dir) {
  return child(t, `import {startRedeemUI} from ${JSON.stringify(moduleURL)};
const started=Date.now();const service=await startRedeemUI({port:0,storeDir:process.env.KR_TOKEN_DIR,readStore:()=>({}),tools:{redeem_code:{execute:async()=>({success:true})},redeem_history:{execute:async()=>({items:[]})}}});
const html=await fetch('http://127.0.0.1:'+service.port+'/').then(r=>r.text());
console.log('RESULT '+JSON.stringify({token:/const TOKEN="([a-f0-9]{64})"/.exec(html)[1],elapsed:Date.now()-started}));await service.close();`, dir).ready
}
const tokenPath = dir => join(dir, 'keyruo-ui-token.json')
const lockPath = dir => tokenPath(dir) + '.lock'

test('dead process owner lock recovers durable token across subsequent processes', { timeout: 15000 }, async t => {
  const dir = directory(t); await residual(t, dir)
  const a = await starter(t, dir)
  assert.ok(existsSync(tokenPath(dir)), 'dead-owner lock must not cause permanent random fallback')
  const b = await starter(t, dir)
  assert.equal(a.token, b.token)
  assert.equal(JSON.parse(readFileSync(tokenPath(dir), 'utf8')).token, a.token)
  assert.deepEqual(readdirSync(dir), ['keyruo-ui-token.json'])
})
test('legacy ownerless crashed directory recovers after mtime grace', { timeout: 15000 }, async t => {
  const dir = directory(t); await residual(t, dir, { owner: false })
  const a = await starter(t, dir)
  assert.ok(existsSync(tokenPath(dir)), 'old ownerless directory must be reclaimed')
  assert.equal((await starter(t, dir)).token, a.token)
  assert.deepEqual(readdirSync(dir), ['keyruo-ui-token.json'])
})
test('live owner is protected even with old timestamp and old directory mtime', { timeout: 15000 }, async t => {
  const dir = directory(t); const owner = await residual(t, dir, { live: true })
  await starter(t, dir)
  assert.equal(existsSync(tokenPath(dir)), false)
  assert.equal(JSON.parse(readFileSync(join(lockPath(dir), 'owner.json'), 'utf8')).pid, owner.pid)
  assert.equal(process.kill(owner.pid, 0), true)
})
test('fresh ownerless directory gets initialization grace', { timeout: 15000 }, async t => {
  const dir = directory(t); await residual(t, dir, { owner: false, old: false })
  await starter(t, dir)
  assert.ok(existsSync(lockPath(dir)))
  assert.equal(existsSync(tokenPath(dir)), false)
})
test('cross-process stale-lock contenders converge to one committed token', { timeout: 15000 }, async t => {
  const dir = directory(t); await residual(t, dir)
  const results = await Promise.all(Array.from({ length: 8 }, () => starter(t, dir)))
  assert.equal(new Set(results.map(r => r.token)).size, 1, 'every process must adopt the committed winner')
  assert.equal(JSON.parse(readFileSync(tokenPath(dir), 'utf8')).token, results[0].token)
  assert.deepEqual(readdirSync(dir), ['keyruo-ui-token.json'])
})
test('rename recheck restores a lock whose owner changed after stale observation', { timeout: 15000 }, async t => {
  const dir = directory(t); await residual(t, dir)
  const result = await child(t, `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import {join} from 'node:path';
const lock=join(process.env.KR_TOKEN_DIR,'keyruo-ui-token.json.lock');const rename=fs.renameSync;let replaced=false;
fs.renameSync=(from,to)=>{if(from===lock&&to.includes('.stale-')&&!replaced){replaced=true;fs.writeFileSync(join(lock,'owner.json'),JSON.stringify({pid:process.pid,ts:Date.now(),token:'replacement-live-owner'}))}return rename(from,to)};
syncBuiltinESMExports();const {startRedeemUI}=await import(${JSON.stringify(moduleURL)});
const service=await startRedeemUI({port:0,storeDir:process.env.KR_TOKEN_DIR,readStore:()=>({}),tools:{redeem_code:{execute:async()=>({})},redeem_history:{execute:async()=>({})}}});
console.log('RESULT '+JSON.stringify({replaced,owner:JSON.parse(fs.readFileSync(join(lock,'owner.json'),'utf8')),persisted:fs.existsSync(join(process.env.KR_TOKEN_DIR,'keyruo-ui-token.json')),names:fs.readdirSync(process.env.KR_TOKEN_DIR)}));await service.close();`, dir).ready
  assert.equal(result.replaced, true)
  assert.equal(result.owner.token, 'replacement-live-owner')
  assert.equal(result.persisted, false)
  assert.deepEqual(result.names, ['keyruo-ui-token.json.lock'])
})
test('new repair locks publish owner pid timestamp and unique token', { timeout: 15000 }, async t => {
  const dir = directory(t)
  const result = await child(t, `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import {join} from 'node:path';
const open=fs.openSync;let owner;fs.openSync=(path,...args)=>{if(path===join(process.env.KR_TOKEN_DIR,'keyruo-ui-token.json'))owner=JSON.parse(fs.readFileSync(path+'.lock/owner.json','utf8'));return open(path,...args)};syncBuiltinESMExports();
const {startRedeemUI}=await import(${JSON.stringify(moduleURL)});const service=await startRedeemUI({port:0,storeDir:process.env.KR_TOKEN_DIR,readStore:()=>({}),tools:{redeem_code:{execute:async()=>({})},redeem_history:{execute:async()=>({})}}});console.log('RESULT '+JSON.stringify({owner,pid:process.pid,now:Date.now()}));await service.close();`, dir).ready
  assert.equal(result.owner.pid, result.pid)
  assert.ok(Number.isFinite(result.owner.ts) && Math.abs(result.now - result.owner.ts) < 3000)
  assert.match(result.owner.token, /^[a-f0-9]{48}$/)
})
test('valid persisted token fastpath bypasses live repair lock', { timeout: 15000 }, async t => {
  const dir = directory(t)
  const a = await starter(t, dir)
  await residual(t, dir, { live: true })
  const b = await starter(t, dir)
  assert.equal(b.token, a.token)
  assert.ok(b.elapsed < 800, 'valid token does not wait for repair mutex')
  assert.ok(existsSync(join(lockPath(dir), 'owner.json')))
})
