import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"

const enc = new TextEncoder()
const good = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
const badJson = '{"error":{"code":"API_KEY_REQUIRED","message":"expired fixture"}}'
const bad = 'data: ' + badJson + '\n\n'
const post = (relay, signal) => relay("https://fixture.invalid/v1/chat/completions", {
  method: "POST", body: '{"model":"fixture"}', ...(signal ? { signal } : {}),
})
const setup = (chunks = [], { stall = false, idleMs = 100 } = {}) => {
  let cancelled = 0
  const source = new ReadableStream({
    start(c) { for (const chunk of chunks) c.enqueue(typeof chunk === "string" ? enc.encode(chunk) : chunk); if (!stall) c.close() },
    cancel() { cancelled++ },
  })
  const relay = createRelay({
    fetchImpl: async () => new Response(source, { headers: { "content-type": "text/event-stream" } }),
    getAuth: async () => ({ key: "fixture" }), tokenOf: a => a.key, idleMs, ttfbMs: 2000,
  })
  return { relay, cancelled: () => cancelled }
}
const bounded = async (promise, ms = 2000) => {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("test deadline")), ms) })]) }
  finally { clearTimeout(timer) }
}

for (const [label, frame] of [
  ["LF", 'data: ' + badJson + '\n\n'],
  ["CRLF", 'data: ' + badJson + '\r\n\r\n'],
  ["CR", 'data: ' + badJson + '\r\r'],
  ["no optional space", 'data:' + badJson + '\n\n'],
  ["EOF event", 'data: ' + badJson],
]) test(`SSE audit: first error with ${label} maps to HTTP 401`, async () => {
  const { relay } = setup([frame])
  const response = await bounded(post(relay))
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("x-magpie-error"), "1")
})

test("SSE audit: second error in first chunk is checked before replay", async () => {
  const { relay } = setup([good + bad])
  assert.equal((await bounded(post(relay))).status, 401)
})

test("SSE audit: first-chunk half event remains in parser for next chunk", async () => {
  const { relay } = setup([good + bad.slice(0, 23), bad.slice(23)])
  const response = await bounded(post(relay))
  assert.equal(response.status, 200)
  const text = await bounded(response.text())
  assert.match(text, /"type":"upstream_error"/)
  assert.match(text, /\n\ndata: \{"error":/)
  assert.match(text, /\[DONE\]/)
})

test("SSE audit: split CRLF, UTF-8 and multiline JSON stay byte-identical", async () => {
  const frame = 'data: {"choices":[\r\ndata: {"delta":{"content":"hello 世界"}}]}\r\n\r\ndata: [DONE]\r\n\r\n'
  const bytes = enc.encode(frame)
  const chunks = Array.from(bytes, byte => new Uint8Array([byte]))
  const { relay } = setup(chunks)
  const response = await bounded(post(relay))
  assert.equal(response.status, 200)
  assert.equal(await bounded(response.text()), frame)
})

for (const phase of ["preflight", "stream"]) {
  test(`SSE audit: ${phase} rejects oversized tail after complete same-chunk frames`, async () => {
    const oversized = good + 'data: ' + 'x'.repeat(1024 * 1024 + 1)
    const { relay, cancelled } = setup(phase === "preflight" ? [oversized] : [good, oversized], { stall: true })
    const response = await bounded(post(relay))
    assert.equal(response.status, phase === "preflight" ? 502 : 200)
    assert.match(await bounded(response.text()), /1MiB/)
    assert.equal(cancelled(), 1)
  })
  test(`SSE audit: ${phase} caps a multiline unterminated event`, async () => {
    const oversized = 'data: {}\n'.repeat(120000)
    const { relay, cancelled } = setup(phase === "preflight" ? [oversized] : [good, oversized], { stall: true })
    const response = await bounded(post(relay))
    assert.equal(response.status, phase === "preflight" ? 502 : 200)
    assert.match(await bounded(response.text()), /1MiB/)
    assert.equal(cancelled(), 1)
  })
}

test("SSE audit: complete legal frames over 2MiB in one chunk remain intact", async () => {
  const frames = good.repeat(50000)
  const { relay } = setup([frames])
  const response = await bounded(post(relay), 5000)
  assert.equal(response.status, 200)
  assert.equal(await bounded(response.text()), frames)
})

test("SSE audit: stalled preflight times out and cancels source", async () => {
  const { relay, cancelled } = setup([], { stall: true, idleMs: 20 })
  assert.equal((await bounded(post(relay))).status, 504)
  assert.equal(cancelled(), 1)
})

test("SSE audit: cancelled preflight maps 499 and cancels source", async () => {
  const { relay, cancelled } = setup([], { stall: true })
  const controller = new AbortController()
  const pending = post(relay, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  assert.equal((await bounded(pending)).status, 499)
  assert.equal(cancelled(), 1)
})

test("SSE audit: streaming idle timeout separates error frame and cancels source", async () => {
  const { relay, cancelled } = setup([good + 'data: {"partial":'], { stall: true, idleMs: 20 })
  const response = await bounded(post(relay))
  const text = await bounded(response.text())
  assert.match(text, /\n\ndata: \{"error":/)
  assert.match(text, /upstream idle timeout/)
  assert.equal(cancelled(), 1)
})

test("SSE audit: abort after response rejects body with AbortError and cancels source", async () => {
  const { relay, cancelled } = setup([good], { stall: true })
  const controller = new AbortController()
  const response = await bounded(post(relay, controller.signal))
  const body = response.text()
  controller.abort()
  await assert.rejects(bounded(body), { name: "AbortError" })
  assert.equal(cancelled(), 1)
})

test("SSE audit: consumer cancellation propagates to source", async () => {
  const { relay, cancelled } = setup([good], { stall: true })
  const response = await bounded(post(relay))
  await response.body.cancel()
  assert.equal(cancelled(), 1)
})

test("SSE audit: a pending upstream cancel hook still releases the reader lock", async () => {
  let cancelled = 0
  const source = new ReadableStream({
    start(c) { c.enqueue(enc.encode(good)) },
    cancel() { cancelled++; return new Promise(() => {}) },
  })
  const relay = createRelay({
    fetchImpl: async () => new Response(source, { headers: { "content-type": "text/event-stream" } }),
    getAuth: async () => ({ key: "fixture" }), tokenOf: a => a.key, idleMs: 100, ttfbMs: 2000,
  })
  const response = await bounded(post(relay))
  await bounded(response.body.cancel())
  assert.equal(cancelled, 1)
  assert.equal(source.locked, false)
})

test("SSE audit: active partial data without newline renews streaming idle time", async () => {
  let controller
  const source = new ReadableStream({ start(c) { controller = c; c.enqueue(enc.encode(good)) } })
  const relay = createRelay({
    fetchImpl: async () => new Response(source, { headers: { "content-type": "text/event-stream" } }),
    getAuth: async () => ({ key: "fixture" }), tokenOf: a => a.key, idleMs: 80, ttfbMs: 2000,
  })
  const response = await bounded(post(relay))
  const result = response.text()
  const parts = ['da', 'ta:', ' {"choices":[{"delta":{"content":"', 'a', 'b', 'c', 'd', 'e', '"}}]}\n\n']
  try {
    for (const part of parts) {
      controller.enqueue(enc.encode(part))
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    controller.close()
    const text = await bounded(result)
    assert.equal(text, good + parts.join(""))
    assert.doesNotMatch(text, /upstream idle timeout/)
  } finally { await response.body?.cancel().catch(() => {}) }
})

for (const line of [': ping', 'data:   ']) test(`SSE audit: partial ${JSON.stringify(line)} does not renew idle time`, async () => {
  let controller, cancelled = 0
  const source = new ReadableStream({
    start(c) { controller = c; c.enqueue(enc.encode(good)) },
    cancel() { cancelled++ },
  })
  const relay = createRelay({
    fetchImpl: async () => new Response(source, { headers: { "content-type": "text/event-stream" } }),
    getAuth: async () => ({ key: "fixture" }), tokenOf: a => a.key, idleMs: 40, ttfbMs: 2000,
  })
  const response = await bounded(post(relay))
  const textPromise = response.text()
  controller.enqueue(enc.encode(line))
  const timer = setInterval(() => { try { controller.enqueue(enc.encode(' ')) } catch { /* source cancelled */ } }, 10)
  try {
    assert.match(await bounded(textPromise), /upstream idle timeout/)
    assert.equal(cancelled, 1)
  } finally { clearInterval(timer) }
})
