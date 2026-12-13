import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { startRedeemUI } from "../src/redeem-ui.mjs"

const account = createHash("sha256").update("keyruo#a").digest("hex").slice(0, 16)
const store = { "keyruo#a": { key: "synthetic-key", metadata: { email: "a@example.test", panelToken: "synthetic-token" } } }

async function fixture(t, execute = async () => ({ success: true })) {
  let executions = 0
  const svc = await startRedeemUI({ port: 0, readStore: () => store, tools: {
    redeem_code: { execute: async args => { executions++; return execute(args) } },
    redeem_history: { execute: async () => ({ success: true, items: [] }) },
  } })
  t.after(() => svc.close())
  const base = `http://127.0.0.1:${svc.port}`
  const html = await fetch(base).then(r => r.text())
  const token = /const TOKEN="([a-f0-9]+)"/.exec(html)[1]
  return { base, token, html, executions: () => executions }
}

async function submit(f, code) {
  return fetch(`${f.base}/api/redeem`, { method: "POST", headers: {
    origin: "null", "content-type": "application/json", "x-keyruo-ui-token": f.token,
  }, body: JSON.stringify({ account, code }) })
}

test("UI rejects over-limit code before tool execution and marks it unsubmitted", async t => {
  const f = await fixture(t)
  const response = await submit(f, "x".repeat(257))
  assert.equal(response.status, 400)
  assert.equal(f.executions(), 0)
  assert.equal((await response.json()).submitted, false)
})

test("UI scrubs code echoes in tool result and exposes only canonical mask", async t => {
  const code = "KR-ABCD-1234-EFGH"
  const f = await fixture(t, () => ({ success: false, message: `Rejected ${code}`, notes: [`duplicate ${code}`] }))
  const response = await (await submit(f, code)).json()
  assert.equal(response.code_masked, "KR-A***EFGH")
  assert.doesNotMatch(JSON.stringify(response), new RegExp(code))
  assert.equal(response.message, "Rejected KR-A***EFGH")
  assert.equal(response.notes[0], "duplicate KR-A***EFGH")
})
