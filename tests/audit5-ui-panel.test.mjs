// Offline fifth-audit probes; imports are all available on f01259b.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Script } from 'node:vm'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { startRedeemUI } from '../src/redeem-ui.mjs'
for (const k of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','DUCKAI_PROXY','http_proxy','https_proxy','all_proxy','duckai_proxy']) delete process.env[k]
const ID = createHash('sha256').update('keyruo#a').digest('hex').slice(0,16)
const store = { 'keyruo#a': { key:'fixture',metadata:{email:'<img src=x onerror=alert(1)>',panelToken:'fixture-token'} } }
const tools = {redeem_code:{execute:async()=>({success:true})},redeem_history:{execute:async()=>({success:true,items:[]})}}
function directory(t) { const d=mkdtempSync(join(tmpdir(),'audit5-ui-panel-')); t.after(()=>rmSync(d,{recursive:true,force:true})); return d }
async function fixture(t, extra={}) {
 const svc=await startRedeemUI({port:0,tools,readStore:()=>store,...extra});t.after(()=>svc.close())
 const base=`http://127.0.0.1:${svc.port}/`;const html=await fetch(base).then(r=>r.text());const token=/const TOKEN="([a-f0-9]{64})"/.exec(html)[1]
 const api=(path,body,override={})=>fetch(base+'api/'+path,{method:body?'POST':'GET',headers:{origin:'null','x-keyruo-ui-token':token,...(body?{'content-type':'application/json'}:{}),...override},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(3000)})
 return {svc,base,html,token,api}
}
async function page(html, response) {
 const e=Object.fromEntries(['account','code','redeem','lookup','reload','status','history','hint','checkin'].map(k=>[k,{value:'',disabled:false,textContent:'',replaceChildren(){},append(){},addEventListener(){}}]))
 new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1]).runInNewContext({document:{getElementById:k=>e[k],createElement:()=>({}),body:{getBoundingClientRect:()=>({height:200})}},parent:{postMessage(){}},ResizeObserver:class{observe(){}},URL,location:{href:'http://localhost:3499/',reload(){}},fetch:async url=>String(url).endsWith('/accounts')?{ok:true,json:async()=>({accounts:[{id:ID,label:'fixture',panel:true}]})}:response})
 await delay(5); e.account.value=ID;e.code.value='fixture-code';e.code.oninput();return e
}
test('persistent token accepts old page after service reload', {timeout:7000}, async t=>{
 const d=directory(t);const a=await fixture(t,{storeDir:d});await a.svc.close();const b=await fixture(t,{storeDir:d})
 assert.equal((await b.api('accounts',null,{'x-keyruo-ui-token':a.token})).status,200)
 assert.equal(a.token,b.token)
})
test('concurrent starters use first writer token and repair damaged token once', {timeout:7000},async t=>{
 const d=directory(t);writeFileSync(join(d,'keyruo-ui-token.json'),'{broken')
 const f=await Promise.all(Array.from({length:4},()=>fixture(t,{storeDir:d})))
 assert.equal(new Set(f.map(x=>x.token)).size,1)
 const saved=JSON.parse(readFileSync(join(d,'keyruo-ui-token.json'),'utf8'));assert.equal(saved.token,f[0].token)
})
test('persistent token rejects coercible non-string JSON fields', {timeout:5000},async t=>{
 const d=directory(t);writeFileSync(join(d,'keyruo-ui-token.json'),JSON.stringify({token:['a'.repeat(64)]}))
 const f=await fixture(t,{storeDir:d});assert.equal((await f.api('accounts')).status,200);assert.equal(typeof JSON.parse(readFileSync(join(d,'keyruo-ui-token.json'),'utf8')).token,'string')
})
test('unwritable storage falls back to a live process token', {timeout:5000},async t=>{
 const d=directory(t);const file=join(d,'file');writeFileSync(file,'block')
 const f=await fixture(t,{storeDir:file});assert.equal((await f.api('accounts')).status,200)
})
test('uncertain claims beyond 2000 entries remain visible across reload', {timeout:10000},async t=>{
 const d=directory(t);const j=join(d,'keyruo-ui-submissions');mkdirSync(j)
 for(let i=0;i<2001;i++)writeFileSync(join(j,i.toString(16).padStart(64,'0')+'.json'),JSON.stringify({state:'success',account:ID}))
 writeFileSync(join(j,'f'.repeat(64)+'.json'),JSON.stringify({state:'uncertain',account:ID}))
 const f=await fixture(t,{storeDir:d});const a=await (await f.api('accounts')).json();assert.equal(a.accounts[0].uncertain,true)
 assert.equal(readdirSync(j).length,2002,'uncertain history must never be pruned')
})
test('business 403 history displays business message', {timeout:5000},async t=>{
 const f=await fixture(t);const e=await page(f.html,{ok:false,status:403,json:async()=>({code:'BUSINESS_DENIED',message:'Business permission required'})})
 await e.lookup.onclick();assert.equal(e.history.textContent,'Business permission required')
})
test('provably unsubmitted 503 preserves code and permits manual retry', {timeout:5000},async t=>{
 const f=await fixture(t);const e=await page(f.html,{ok:false,status:503,json:async()=>({submitted:false,message:'Storage unavailable'})})
 await e.redeem.onclick();assert.equal(e.code.value,'fixture-code');assert.equal(e.redeem.disabled,false);assert.match(e.status.textContent,/Storage unavailable/)
})
test('unproven 503 clears code and blocks manual resubmission', {timeout:5000},async t=>{
 const f=await fixture(t);const e=await page(f.html,{ok:false,status:503,json:async()=>({message:'Result unknown'})})
 await e.redeem.onclick();assert.equal(e.code.value,'');e.code.value='another';e.code.oninput();assert.equal(e.redeem.disabled,true)
})
test('opaque account adversarial forms reject before tool execution', {timeout:5000},async t=>{
 let calls=0;const f=await fixture(t,{tools:{...tools,redeem_code:{execute:async()=>{calls++;return {success:true}}}}})
 for(const account of ['__proto__','constructor','toString','\u2603','a'.repeat(300),true,{},null])assert.equal((await f.api('redeem',{account,code:'fixture'})).status,400)
 assert.equal(calls,0)
})
test('same account parallel requests execute only once, regardless of code', {timeout:7000},async t=>{
 let release,started;const begin=new Promise(r=>{started=r});let calls=0
 const f=await fixture(t,{tools:{...tools,redeem_code:{execute:async()=>{calls++;started();return new Promise(r=>{release=r})}}}})
 const first=f.api('redeem',{account:ID,code:'first'});await begin
 try {for(const code of ['first','second']){const r=await f.api('redeem',{account:ID,code});assert.equal(r.status,409);assert.equal((await r.json()).submitted,false)}}finally{release({success:true});await (await first).text()}
 assert.equal(calls,1)
})
test('claim failure releases pending and allows later deterministic retry', {timeout:5000},async t=>{
 const d=directory(t);const block=join(d,'keyruo-ui-submissions');writeFileSync(block,'block');let calls=0
 const f=await fixture(t,{storeDir:d,tools:{...tools,redeem_code:{execute:async()=>{calls++;return {success:true}}}}})
 const r=await f.api('redeem',{account:ID,code:'first'});assert.equal(r.status,503);assert.equal((await r.json()).submitted,false);assert.equal(calls,0)
 rmSync(block);assert.equal((await f.api('redeem',{account:ID,code:'first'})).status,200);assert.equal(calls,1)
})
test('cross-process token repair converges without crashing child hosts', {timeout:15000},async t=>{
 const d=directory(t);writeFileSync(join(d,'keyruo-ui-token.json'),'broken')
 const url=new URL('../src/redeem-ui.mjs',import.meta.url).href
 const code=`import {startRedeemUI} from ${JSON.stringify(url)};const s=await startRedeemUI({port:0,storeDir:process.env.AUDIT5_DIR,readStore:()=>(${JSON.stringify(store)}),tools:${'{redeem_code:{execute:async()=>({success:true})},redeem_history:{execute:async()=>({success:true,items:[]})}}'}});setInterval(()=>{},1000);console.log('READY '+s.port);`
 const children=[]
 try {
 const ports=await Promise.all(Array.from({length:4},()=>new Promise((resolve,reject)=>{
  const c=spawn(process.execPath,['--input-type=module','-e',code],{env:{...process.env,AUDIT5_DIR:d},stdio:['ignore','pipe','pipe']});children.push(c)
  const timer=setTimeout(()=>{c.kill('SIGKILL');reject(new Error('child timeout'))},10000);c.once('exit',()=>{clearTimeout(timer);reject(new Error('child exited'))})
  let out='';c.stdout.on('data',b=>{out+=b;const m=/READY (\d+)/.exec(out);if(m){clearTimeout(timer);resolve(+m[1])}})
 })))
 const tokens=await Promise.all(ports.map(async port=>{const html=await fetch(`http://127.0.0.1:${port}/`,{signal:AbortSignal.timeout(2000)}).then(r=>r.text());return /const TOKEN="([a-f0-9]{64})"/.exec(html)[1]}))
 assert.equal(new Set(tokens).size,1);for(let i=0;i<ports.length;i++){assert.equal(children[i].exitCode,null);const r=await fetch(`http://127.0.0.1:${ports[i]}/api/accounts`,{headers:{origin:'null','x-keyruo-ui-token':tokens[0]},signal:AbortSignal.timeout(2000)});assert.equal(r.status,200)}
 } finally {await Promise.all(children.map(c=>new Promise(resolve=>{if(c.exitCode!==null)return resolve();c.once('exit',resolve);c.kill('SIGKILL')})))}
})
test('slow body returns 408 with no claim, execution, or late-body execution', {timeout:5000},async t=>{
 const d=directory(t);let calls=0;const f=await fixture(t,{storeDir:d,bodyTimeoutMs:30,tools:{...tools,redeem_code:{execute:async()=>{calls++;return {success:true}}}}})
 const body=JSON.stringify({account:ID,code:'late'});let socket
 try {const response=await new Promise((resolve,reject)=>{let data='';socket=net.connect(f.svc.port,'127.0.0.1',()=>socket.write(`POST /api/redeem HTTP/1.1\r\nHost: 127.0.0.1:${f.svc.port}\r\nOrigin: null\r\nContent-Type: application/json\r\nx-keyruo-ui-token: ${f.token}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`));const timer=setTimeout(()=>reject(new Error('408 timeout')),2000);socket.on('data',b=>{data+=b;if(data.includes('submitted')){clearTimeout(timer);resolve(data)}});socket.on('error',reject)})
 assert.match(response,/HTTP\/1.1 408/);socket.write(body);await delay(50);assert.equal(calls,0);assert.ok(!readdirSync(d).includes('keyruo-ui-submissions'))
 }finally{socket?.destroy()}
})
test('account label markup stays data and token never enters request URLs', {timeout:5000},async t=>{
 const f=await fixture(t);const a=await (await f.api('accounts')).json();assert.equal(a.accounts[0].label,store['keyruo#a'].metadata.email)
 assert.match(f.html,/o\.textContent=a\.label/);assert.doesNotMatch(f.html,/innerHTML/);assert.match(f.html,/'x-keyruo-ui-token':TOKEN/);assert.doesNotMatch(f.html,/searchParams|token=/)
})
test('page CSP limits connections to its own listening port', {timeout:5000},async t=>{
 const f=await fixture(t);const r=await fetch(f.base);const csp=r.headers.get('content-security-policy');const connect=/connect-src ([^;]+)/.exec(csp)[1]
 assert.equal(connect,`http://127.0.0.1:${f.svc.port} http://localhost:${f.svc.port} http://[::1]:${f.svc.port}`)
})
test('OPTIONS precedes token gate and malformed token is rejected', {timeout:5000},async t=>{
 const f=await fixture(t);assert.equal((await fetch(f.base+'api/accounts',{method:'OPTIONS',headers:{origin:'null'},signal:AbortSignal.timeout(3000)})).status,204)
 for(const token of ['a','a'.repeat(63),'A'.repeat(64),'a'.repeat(65)]){const r=await f.api('accounts',null,{'x-keyruo-ui-token':token});assert.equal(r.status,403);assert.equal((await r.json()).code,'UI_TOKEN_STALE')}
})
