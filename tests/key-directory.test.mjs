import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { generationOf } from '../src/panel-store.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKeyDirectory } from '../src/key-directory.mjs'
import { fetchApiKeys } from '../src/panel.mjs'
const a = 'sk-' + 'a'.repeat(24), b = 'sk-' + 'b'.repeat(24)
const auth = { key: a, metadata: { panelToken: 'panel-fixture', panelLoginAt: 1 } }
const data = [{ key:a, group:{platform:'anthropic'} }, { key:b, group:{platform:'openai'} }]
const good = () => Response.json({code:0,data})
test('key snapshot survives a new instance and expired panel JWT, not a new login', async () => {
  const storeDir=mkdtempSync(join(tmpdir(),'keyruo-test-'))
  try {
    const first=createKeyDirectory({storeDir,fetchImpl:async()=>good(),timeoutMs:100})
    assert.equal((await first(auth)).length,2)
    const second=createKeyDirectory({storeDir,fetchImpl:async()=>Response.json({code:401},{status:401}),timeoutMs:100})
    assert.equal((await second(auth)).length,2)
    assert.equal((await second({...auth,metadata:{...auth.metadata,panelLoginAt:2}})).length,1)
  } finally { rmSync(storeDir,{recursive:true,force:true}) }
})
test('successful empty list invalidates all keys, malformed list retains fallback', async () => {
  for (const data of [[],{items:[]}]) {
    const r=createKeyDirectory({fetchImpl:async()=>Response.json({code:0,data}),timeoutMs:100})
    assert.deepEqual(await r(auth),[])
  }
  const malformed=createKeyDirectory({fetchImpl:async()=>Response.json({code:0,data:{unexpected:true}}),timeoutMs:100})
  assert.equal((await malformed(auth))[0].key,a)
})
test('keys endpoint error envelope never becomes authoritative empty list', async () => {
  for (const body of [{code:401,data:[]},{code:0,success:false,data:[]}]) {
    const r=await fetchApiKeys({fetchImpl:async()=>Response.json(body),timeoutMs:100})
    assert.equal(r.ok,false)
  }
})
test('concurrent key hydration is deduplicated without exposing other accounts', async () => {
  let calls=0
  const read=createKeyDirectory({fetchImpl:async()=>{calls++;return good()},timeoutMs:100})
  await Promise.all([read(auth),read(auth),read(auth)])
  assert.equal(calls,1)
  const other=await read({key:b})
  assert.deepEqual(other.map(x=>x.key),[b])
})
test('expired original session adopts same-generation sidecar without refreshing', async () => {
  const storeDir=mkdtempSync(join(tmpdir(),'keyruo-test-'))
  const old={...auth, metadata:{...auth.metadata,panelExpiresAt:1}}
  try {
    writeFileSync(join(storeDir,'plugin-auth.json'),JSON.stringify({'keyruo#fixture':old}))
    writeFileSync(join(storeDir,'keyruo-panel-sessions.json'),JSON.stringify({version:1,accounts:{'keyruo#fixture':{generation:generationOf(old),token:'rotated-fixture',refresh:'refresh-fixture',expiresAt:Date.now()+60000,ua:'fixture-ua'}}}))
    let calls=0
    const read=createKeyDirectory({storeDir,timeoutMs:100,fetchImpl:async(url,init)=>{
      calls++; assert.equal(init.headers.authorization,'Bearer rotated-fixture');return good()
    }})
    assert.equal((await read(old)).length,2)
    assert.equal(calls,1)
  } finally {rmSync(storeDir,{recursive:true,force:true})}
})
test('known expired panel token does not generate doomed GETs', async () => {
  const read=createKeyDirectory({timeoutMs:100,fetchImpl:async()=>{assert.fail('expired token sent')}})
  assert.equal((await read({...auth,metadata:{...auth.metadata,panelExpiresAt:1}})).length,1)
})
