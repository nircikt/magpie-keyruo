// 第四轮：装配层与目录故障注入。直接测真实工厂，不发真实网络。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KeyRuoPlugin } from '../index.mjs'
import { createCatalogReader } from '../src/catalog.mjs'
import { modelEntry } from '../src/provider.mjs'
import { createKeyDirectory } from '../src/key-directory.mjs'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const k of ['HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','DUCKAI_PROXY']) process.env[k]=''
const KEY='sk-'+'a'.repeat(40)
const auth=()=>({type:'api',key:KEY})
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}})
const okUsage=()=>({balance:12,unit:'USD',planName:'Pro'})
async function usageWith(response,opts={}) {
  const p=await KeyRuoPlugin({},{fetch:async()=>response,ui:false,usageTimeoutMs:500,...opts})
  return p.auth.usage(auth,null,{})
}

test('A4 usage：200 success:false 不得伪装余额卡片',async()=>{
  const u=await usageWith(json({success:false,message:'服务暂不可用',...okUsage()}))
  assert.ok(u.error,'success:false 必须给 error')
  assert.deepEqual(u.windows,[])
  assert.notEqual(u.signIn,'expired')
})
test('A4 usage：200 ok:false / 字符串 error 与 relay 同口径',async()=>{
  for(const envelope of [{ok:false,message:'upstream down'},{error:'upstream down'}]){
    const u=await usageWith(json({...envelope,...okUsage()}))
    assert.ok(u.error,JSON.stringify(envelope))
    assert.deepEqual(u.windows,[])
  }
})
test('A4 usage：200 非成功业务码不得伪装余额卡片',async()=>{
  const u=await usageWith(json({code:500,message:'upstream down',...okUsage()}))
  assert.ok(u.error)
  assert.deepEqual(u.windows,[])
})
test('A4 usage：200 对象认证码仍识别为 expired（上轮解包不得回归）',async()=>{
  const u=await usageWith(json({code:{code:'API_KEY_REQUIRED'},message:{text:'api key invalid'}}))
  assert.equal(u.signIn,'expired')
  assert.deepEqual(u.windows,[])
  assert.match(u.error,/api key invalid/)
})
test('A4 usage：headers 后 body 永挂必须有限时退出且不废账号',async()=>{
  const res=new Response(new ReadableStream({start(){}}),{status:200,headers:{'content-type':'application/json'}})
  const u=await usageWith(res,{usageTimeoutMs:35})
  assert.ok(u.error)
  assert.deepEqual(u.windows,[])
  assert.notEqual(u.signIn,'expired')
})
test('A4 usage：body 读取期间宿主取消要退出而非永挂',async()=>{
  const ctrl=new AbortController()
  const res=new Response(new ReadableStream({start(){}}),{status:200,headers:{'content-type':'application/json'}})
  const p=await KeyRuoPlugin({},{fetch:async()=>res,ui:false,usageTimeoutMs:500})
  const pending=p.auth.usage(auth,null,{signal:ctrl.signal})
  setTimeout(()=>ctrl.abort(),15)
  const u=await pending
  assert.equal(u.cancelled,true)
  assert.equal(u.signIn,'kept')
})
test('A4 usage：getAuth 抛错不裸漏，保留账号',async()=>{
  const p=await KeyRuoPlugin({},{fetch:async()=>json(okUsage()),ui:false})
  const u=await p.auth.usage(async()=>{throw new Error('temporary auth reader failure')})
  assert.ok(u.error)
  assert.notEqual(u.signIn,'expired')
})
test('A4 loader：getAuth 抛错给显式 401 kept，不裸抛炸宿主',async()=>{
  const p=await KeyRuoPlugin({},{fetch:async()=>json(okUsage()),ui:false})
  const loader=await p.auth.loader(async()=>{throw new Error('ipc window')})
  assert.equal(typeof loader.fetch,'function')
  const res=await loader.fetch('https://api.keyruo.com/v1/chat/completions',{method:'POST',body:'{}'})
  assert.equal(res.status,401)
  assert.equal(res.headers.get('x-magpie-sign-in'),'kept','瞬态读取失败不是吊销')
})
test('A4 catalog：headers 后 JSON body 永挂要有限时回退且取消上游',async()=>{
  let cancelled=false
  const res=new Response(new ReadableStream({cancel(){cancelled=true}}),{status:200,headers:{'content-type':'application/json'}})
  const c=createCatalogReader({fetchImpl:async()=>res,endpoint:'https://example.invalid/models',parse:()=>({m:{id:'m'}})})
  const out=await c.read(KEY)
  assert.ok(out['gpt-6.1-sol'],'有限时后应回退静态')
  assert.equal(cancelled,true,'超时后必须取消悬挂 body')
})
test('A4 catalog：body 半截 EOF 不当成功空目录缓存',async()=>{
  let calls=0
  const c=createCatalogReader({fetchImpl:async()=>{calls++;return new Response('{"data":',{status:200,headers:{'content-type':'application/json'}})},endpoint:'https://example.invalid/models',parse:()=>({m:{id:'m'}})})
  const a=await c.read(KEY),b=await c.read(KEY)
  assert.ok(a['gpt-6.1-sol']&&b['gpt-6.1-sol'])
  assert.equal(calls,1,'失败短TTL内不重打')
})
test('A4 config：宿主冻结 provider 配置不应炸掉插件注册',async()=>{
  const p=await KeyRuoPlugin({},{ui:false,fetch:async()=>json(okUsage())})
  await p.config(Object.freeze({provider:Object.freeze({})}))
})
test('A4 model：上游 NaN/Infinity/负数限额不得交给宿主',()=>{
  for(const value of [NaN,Infinity,-1,-Infinity]){
    const m=modelEntry({id:'m',context:value,output:value},{dynamic:true})
    assert.ok(Number.isFinite(m.limit.context)&&m.limit.context>0)
    assert.ok(Number.isFinite(m.limit.output)&&m.limit.output>0)
  }
})
test('A4 model：非 free 的敌意 cost 不得破坏所有插件注册',()=>{
  for(const value of [{input:{toString:null}},NaN,Infinity,'oops']){
    const m=modelEntry({id:'m',cost:value},{dynamic:true})
    assert.ok(m.cost===undefined || (typeof m.cost==='object' && Object.values(m.cost).every(v=>Number.isFinite(v))))
  }
})

// —— key-directory 与 panel-store 读取层同口径（BOM）——
import { createHash } from 'node:crypto'
const sha=(v)=>createHash('sha256').update(String(v??'')).digest('hex')
const KEY2='sk-'+'b'.repeat(40)
test('A4 key-dir：BOM 快照不得让过期 JWT 的账号丢分组 key',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kr-a4-'))
  try{
    const auth={type:'api',key:KEY,metadata:{panelToken:'ptok',panelLoginAt:'t0',panelExpiresAt:Date.now()-1000}}
    const identity=sha(JSON.stringify([KEY,'ptok','t0',undefined]))
    const file=join(dir,`keyruo-keys-acct-${sha(KEY)}.json`)
    writeFileSync(file,'\uFEFF'+JSON.stringify({identity,keys:[{key:KEY,platform:'openai'},{key:KEY2,platform:'anthropic'}]}))
    const resolve=createKeyDirectory({fetchImpl:async()=>{throw new Error('expired JWT 不应打上游')},timeoutMs:500,storeDir:dir})
    const records=await resolve(auth)
    assert.equal(records.length,2,'BOM 快照必须可水合，否则 JWT 过期后丢分组 key')
    assert.ok(records.some(r=>r.key===KEY2))
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
test('A4 key-dir：BOM 宿主凭据文件不得挡住已轮换会话的采纳',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kr-a4-'))
  try{
    const meta={panelToken:'ptok',panelRefresh:'',panelLoginAt:'t0',panelExpiresAt:Date.now()+3600e3}
    const auth={type:'api',key:KEY,metadata:meta}
    const generation=sha(JSON.stringify(['','ptok','t0']))
    writeFileSync(join(dir,'plugin-auth.json'),'\uFEFF'+JSON.stringify({keyruo:{type:'api',key:KEY,metadata:meta}}))
    writeFileSync(join(dir,'keyruo-panel-sessions.json'),JSON.stringify({version:1,accounts:{keyruo:{generation,token:'rotated-token',refresh:'',expiresAt:Date.now()+3600e3}}}))
    let seenAuth=''
    const resolve=createKeyDirectory({fetchImpl:async(url,init)=>{seenAuth=init?.headers?.authorization??init?.headers?.Authorization??'';return json({success:false})},timeoutMs:500,storeDir:dir})
    await resolve(auth)
    assert.equal(seenAuth,'Bearer rotated-token','BOM 宿主文件不得让 sidecar 已轮换 token 被无视')
  } finally { rmSync(dir,{recursive:true,force:true}) }
})