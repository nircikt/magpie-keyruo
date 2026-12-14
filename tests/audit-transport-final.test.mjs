import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRelay } from '../src/relay.mjs'
import { CODEX_REGISTRY_URL, resetCodexVersionCache } from '../src/responses.mjs'
// 桥接现在会先向 npm registry 协商客户端版本：mock 必须按 URL 分路，
// 否则协商会消费/锁定聊天 mock 的共享流。每例重置缓存，杜绝失败 TTL 掩蔽。
beforeEach(() => resetCodexVersionCache())
const registryOr = (chatResponse) => async (url) => String(url) === CODEX_REGISTRY_URL ? Response.json({ version: '0.177.4' }) : chatResponse()
const enc=new TextEncoder()
const ev=(type,extra={})=>`data: ${JSON.stringify({type,...extra})}\n\n`
const delta=ev('response.output_text.delta',{delta:'你好🙂'})
const done=ev('response.completed',{response:{status:'completed',usage:{input_tokens:1,output_tokens:2}}})
const request=async(parts,stream=true,opts={})=>{
 let cancelled=0
 const source=new ReadableStream({start(c){ for(const p of parts)c.enqueue(typeof p==='string'?enc.encode(p):p); if(!opts.open)c.close()},cancel(){cancelled++}})
 const relay=createRelay({fetchImpl:registryOr(()=>new Response(source,{headers:{'content-type':'text/event-stream'}})),getAuth:async()=>({key:'fixture'}),tokenOf:a=>a.key,resolveRoute:async()=>({token:'fixture',platform:'openai'}),idleMs:60})
 const response=await relay('https://api.keyruo.invalid/v1/chat/completions',{method:'POST',signal:opts.signal,body:JSON.stringify({model:'m',stream,messages:[{role:'user',content:'x'}]})})
 return {response,cancelled:()=>cancelled}
}
test('transport: preflight preserves partial next event',async()=>{const n=done.indexOf('completed')+4;const {response}=await request([delta+done.slice(0,n),done.slice(n)]);const t=await response.text();assert.match(t,/"finish_reason":"stop"/);assert.match(t,/"prompt_tokens":1/);assert.doesNotMatch(t,/error/);assert.match(t,/你好🙂/)})
test('transport: every-byte UTF8 boundary after preflight is lossless',async()=>{const parts=[delta,...Array.from(enc.encode(delta+done),b=>Uint8Array.of(b))];const {response}=await request(parts);const t=await response.text();assert.doesNotMatch(t,/\uFFFD/);assert.match(t,/你好🙂/);assert.doesNotMatch(t,/error/)})
test('transport: EOF without completed is not successful completion',async()=>{const {response}=await request([delta],false);assert.equal(response.status,502)})
test('transport: completed cancels open upstream in nonstream mode',async()=>{const r=await request([delta+done],false,{open:true});await r.response.text();assert.equal(r.cancelled(),1)})
test('transport: completed cancels open upstream during preflight',async()=>{const r=await request([delta+done],true,{open:true});await r.response.text();assert.equal(r.cancelled(),1)})
test('transport: late error preserves rate-limit classification',async()=>{const r=await request([ev('error',{error:{code:'rate_limit_exceeded',message:'Too many requests',status:429}})],false);assert.equal(r.response.status,429);assert.ok(r.response.headers.get('retry-after'))})
test('transport: downstream cancellation cancels upstream',async()=>{const r=await request([delta],true,{open:true});await r.response.body.cancel();assert.equal(r.cancelled(),1)})

test('transport: upstream auth error becomes account-level 401, never 502',async()=>{const r=await request([ev('error',{error:{code:'invalid_api_key',message:'Invalid API key',status:401}})],false);assert.equal(r.response.status,401);assert.match((await r.response.json()).error.code,/session_expired/)})
test('transport: downstream cancel unblocks a pending upstream read fast',async()=>{const started=Date.now();const r=await request([delta],true,{open:true});await r.response.body.cancel();assert.ok(Date.now()-started<800,'cancel must not wait for the idle budget');assert.equal(r.cancelled(),1)})
test('transport: idle budget is not renewed by keepalive comments',async()=>{const r=await request([': ping\n\n',delta],false,{open:true});const res=await r.response;assert.equal(res.status,504)})
test('transport: bridged 200 JSON response is translated, never leaked as responses shape',async()=>{const payload={id:'resp_1',object:'response',status:'completed',model:'m',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'json ok'}]}],usage:{input_tokens:3,output_tokens:2}};const relay=createRelay({fetchImpl:async()=>Response.json(payload),getAuth:async()=>({key:'k'}),tokenOf:a=>a.key,resolveRoute:async()=>({token:'k',platform:'openai'}),idleMs:200});const res=await relay('https://api.keyruo.invalid/v1/chat/completions',{method:'POST',body:JSON.stringify({model:'m',messages:[{role:'user',content:'x'}]})});assert.equal(res.status,200);const body=await res.json();assert.equal(body.object,'chat.completion');assert.equal(body.choices[0].message.content,'json ok');assert.equal(body.usage.prompt_tokens,3)})
test('transport: string stream flag still yields SSE',async()=>{const {response}=await request([delta+done],true);const res=await (async()=>{const relay=createRelay({fetchImpl:async()=>new Response(new ReadableStream({start(c){c.enqueue(enc.encode(delta+done));c.close()}}),{headers:{'content-type':'text/event-stream'}}),getAuth:async()=>({key:'k'}),tokenOf:a=>a.key,resolveRoute:async()=>({token:'k',platform:'openai'}),idleMs:200});return relay('https://api.keyruo.invalid/v1/chat/completions',{method:'POST',body:JSON.stringify({model:'m',stream:'true',messages:[{role:'user',content:'x'}]})})})();assert.equal(res.headers.get('content-type').startsWith('text/event-stream'),true);await res.text()})