import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, request } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { startRedeemUI, activeServiceCount } from '../src/redeem-ui.mjs'
for (const k of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','DUCKAI_PROXY','http_proxy','https_proxy','all_proxy','duckai_proxy']) delete process.env[k]
const store = { 'keyruo#fixture': { key:'fixture', metadata:{ panelToken:'fixture-panel' } } }
const id = createHash('sha256').update('keyruo#fixture').digest('hex').slice(0,16)
const tools = { redeem_code:{execute:async()=>({success:true})},redeem_history:{execute:async()=>({success:true,items:[]})} }
async function fixture(t, extra={}) {
 const svc=await startRedeemUI({port:0,readStore:()=>store,tools,openCheckin:()=>true,...extra});t.after(()=>svc.close())
 const base=`http://127.0.0.1:${svc.port}/`;const response=await fetch(base);const html=await response.text();const token=/const TOKEN="([a-f0-9]{64})"/.exec(html)[1]
 const api=(path,body)=>fetch(base+'api/'+path,{method:body?'POST':'GET',headers:{origin:'null','x-keyruo-ui-token':token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(2000)})
 return {svc,base,html,token,response,api}
}
function directory(t){const d=mkdtempSync(join(tmpdir(),'keyruo-ui-final-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d}
function freePort(){return new Promise((resolve,reject)=>{const s=createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const {port}=s.address();s.close(()=>resolve(port))})})}
test('UI-final referrer policy retains only same-origin navigation evidence',async t=>{
 const f=await fixture(t);assert.equal(f.response.headers.get('referrer-policy'),'same-origin')
})
test('UI-final deceptive referrer prefixes never auto-launch checkin',async t=>{
 const f=await fixture(t);const html=await fetch(f.base+'checkin').then(r=>r.text());const origin=new URL(f.base).origin
 for(const referrer of [origin+'9/',origin+'@evil.example/',origin+'.evil.example/']){
  let calls=0;const elements={};const el=id=>elements[id]??={textContent:'',addEventListener(){}}
  new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1]).runInNewContext({URL,document:{referrer,getElementById:el,body:{getBoundingClientRect:()=>({height:200})}},location:{origin,href:f.base+'checkin'},parent:{postMessage(){}},ResizeObserver:class{observe(){}},fetch:async()=>{calls++;return {ok:true}}})
  await new Promise(r=>setTimeout(r,5));assert.equal(calls,0,referrer)
 }
})
test('UI-final checkin entry has explicit action when referrer is missing',async t=>{
 const f=await fixture(t);const html=await fetch(f.base+'checkin').then(r=>r.text());assert.match(html,/<button[^>]*id="launch-checkin"/)
})
test('UI-final async checkin launcher settles before success reply',async t=>{
 let finished=false;const f=await fixture(t,{openCheckin:async()=>{await new Promise(r=>setTimeout(r,25));finished=true}})
 const r=await f.api('checkin',{});assert.equal(r.status,200);assert.equal(finished,true)
})
test('UI-final stalled injected write aborts and durable claim survives reload',async t=>{
 const dir=directory(t);let calls=0,signal
 const fake={...tools,redeem_code:{execute:async(_a,ctx)=>{calls++;signal=ctx.abort;return new Promise(()=>{})}}}
 const f=await fixture(t,{storeDir:dir,tools:fake,toolTimeoutMs:35});const args={account:id,code:'fixture-timeout'}
 const r=await f.api('redeem',args);const out=await r.json();assert.equal(out.ambiguous,true);assert.equal(out.do_not_retry,true);assert.equal(signal.aborted,true)
 await f.svc.close();const g=await fixture(t,{storeDir:dir,tools:fake,toolTimeoutMs:35});const dup=await (await g.api('redeem',args)).json();assert.equal(dup.duplicate,true);assert.equal(calls,1)
})
test('UI-final disconnected write preserves claim and ignores late success',async t=>{
 const dir=directory(t);let calls=0,resolve
 const fake={...tools,redeem_code:{execute:async()=>{calls++;return new Promise(r=>{resolve=r})}}}
 const f=await fixture(t,{storeDir:dir,tools:fake});const args={account:id,code:'fixture-disconnect'}
 const body=JSON.stringify(args)
 await new Promise(resolve=>{const q=request(f.base+'api/redeem',{method:'POST',headers:{origin:'null','content-type':'application/json','x-keyruo-ui-token':f.token,'content-length':Buffer.byteLength(body)}},()=>{});q.on('error',()=>{});q.end(body);setTimeout(()=>{q.destroy();resolve()},35)})
 await new Promise(r=>setTimeout(r,300));resolve({success:true})
 await f.svc.close();const g=await fixture(t,{storeDir:dir,tools:fake});const out=await (await g.api('redeem',args)).json();assert.equal(out.duplicate,true);assert.equal(out.ambiguous,true);assert.equal(calls,1)
})
test('UI-final null write result is ambiguous, never a retryable failure',async t=>{
 const dir=directory(t);let calls=0;const fake={...tools,redeem_code:{execute:async()=>{calls++;return null}}}
 const f=await fixture(t,{storeDir:dir,tools:fake});const args={account:id,code:'fixture-null'};assert.equal((await (await f.api('redeem',args)).json()).ambiguous,true)
 const g=await fixture(t,{storeDir:dir,tools:fake});assert.equal((await (await g.api('redeem',args)).json()).duplicate,true);assert.equal(calls,1)
})
test('UI-final a remote origin or a wrong token cannot write',async t=>{
 let calls=0;const f=await fixture(t,{tools:{...tools,redeem_code:{execute:async()=>{calls++;return {success:true}}}}})
 const post=(headers)=>{const body=JSON.stringify({account:id,code:'fixture-csrf'})
  return new Promise((resolve,reject)=>{const q=request(f.base+'api/redeem',{method:'POST',headers:{...headers,'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{res.resume();resolve(res)});q.on('error',reject);q.end(body)})}
 // A remote page cannot help it: it can only send its own origin, and the panel token is not readable.
 assert.equal((await post({origin:'https://evil.example','x-keyruo-ui-token':f.token})).statusCode,403)
 assert.equal((await post({origin:`http://127.0.0.1:${f.svc.port+1}`,'x-keyruo-ui-token':f.token})).statusCode,403)
 // The sandboxed panel sends Origin: null, so the unguessable token is what gates the write.
 assert.equal(calls,0)
 assert.equal((await post({origin:'null','x-keyruo-ui-token':'0'.repeat(64)})).statusCode,403)
 assert.equal(calls,0)
 assert.equal((await post({origin:'null','x-keyruo-ui-token':f.token})).statusCode,200)
 assert.equal(calls,1)
})
test('UI-final close while waiting for predecessor never binds',async t=>{
 const dir=directory(t);const port=await freePort()
 const first=await fixture(t,{storeDir:dir,port});const original=first.svc.close;let release
 first.svc.close=()=>new Promise(r=>{release=r})
 const pending=startRedeemUI({port,storeDir:dir,readStore:()=>store,tools,openCheckin:()=>true})
 await new Promise(r=>setTimeout(r,10));await pending.close();release();first.svc.close=original;await original()
 const closed=await pending;assert.equal(closed.reused,false);await new Promise(r=>setTimeout(r,25))
 await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));assert.equal(activeServiceCount(),0)
})

test('UI-final concurrent hot reloads serialize ownership and leave one listener',async t=>{
 const dir=directory(t);const initial=await fixture(t,{storeDir:dir});const port=initial.svc.port;await initial.svc.close()
 const services=[];t.after(async()=>{for(const s of services)await s.close()})
 const result=await Promise.allSettled([1,2,3].map(n=>startRedeemUI({port,storeDir:dir,readStore:()=>store,tools,version:'fixture-'+n,openCheckin:()=>true}).then(s=>{services.push(s);return s})))
 assert.equal(result.filter(x=>x.status==='rejected').length,0);assert.equal(activeServiceCount(),1)
 const health=await fetch(`http://127.0.0.1:${port}/health`).then(r=>r.json());assert.equal(health.version,'fixture-3')
})
