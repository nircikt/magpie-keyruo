import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { apiKeyRecords } from "./keys.mjs"
import { tokenOf } from "./auth.mjs"
import { fetchApiKeys, PANEL_UA } from "./panel.mjs"
import { storedSession, generationOf } from "./panel-store.mjs"
import { abortError, raceAbort } from "./abort.mjs"

const sha256 = (v) => createHash("sha256").update(String(v ?? "")).digest("hex")
// CF-D1..D3：accountId 只认非空字符串（与 tokenOf 同哲学）。敌意对象 {toString:null}
// 裸 String() 会 TypeError：在 acctHash 处直接炸掉 resolve，在宿主扫描处连坐跳过
// 同文件所有正常账号的会话采纳。非字符串一律回退 primary，绝不 String(42) 串号。
const accountIdOf = (auth) => (typeof auth?.accountId === "string" && auth.accountId ? auth.accountId : "")
// A4：与 panel-store 读取层同口径剥 BOM（Windows 记事本/外部工具重写会加）。
// 否则 BOM 宿主文件挡住已轮换会话采纳、BOM 快照让过期 JWT 账号丢分组 key。
const readJson = (file) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
const ACCT_PREFIX = "keyruo-keys-acct-"
const LEGACY_RE = /^keyruo-keys-[0-9a-f]{64}\.json$/
const ACCT_RE = /^keyruo-keys-acct-[0-9a-f]{64}\.json$/

// Read-only hydration for accounts saved before multi-group support. No host
// credential writes and no independent refresh-token consumer. New logins carry
// the full key list in metadata and continue working after the panel JWT expires.
// D3: one stable snapshot file per account (accountId hash); the login generation
// lives inside the file, so re-login overwrites instead of orphaning plaintext keys.
// D4: callers may cancel via signal; a cancel never aborts the shared fetch nor
// writes the failure cache — other waiters keep their result.
export function createKeyDirectory({ fetchImpl, timeoutMs, storeDir, log = () => {} }) {
  const cache = new Map()
  const pending = new Map()
  const modeWarned = new Set()
  // A3-5 世代守卫：acctHash -> 最近一次发起 fetch 的 identity。重登后旧代际的 inflight
  // 仍会完成（共享 fetch 不被取消），但它落盘时必须让位——否则旧快照覆盖新登录的快照，
  // 重启后新代际 hydration 失配，旧账号（metadata 无 apiKeys）在 JWT 过期后丢 key 列表。
  const latestByAccount = new Map()
  return async function resolve(auth, { signal } = {}) {
    if (signal?.aborted) throw abortError()
    const primary = tokenOf(auth)
    const fallback = apiKeyRecords(auth)
    // Legacy/raw API-key integrations may use a token without the panel's sk format.
    if (!fallback.length && primary) fallback.push({ key: primary })
    let credential = { token: auth?.metadata?.panelToken,
      ua: auth?.metadata?.panelUa || PANEL_UA, expiresAt: auth?.metadata?.panelExpiresAt }
    let activeAccounts = null
    if (storeDir && credential.token) {
      try {
        const hostFile = join(storeDir, "plugin-auth.json")
        const host = readJson(hostFile)
        const entries = Object.keys(host).filter(k => k === "keyruo" || k.startsWith("keyruo#"))
        activeAccounts = new Set(entries.map(k => sha256(accountIdOf(host[k]) || tokenOf(host[k]) || "")))
        const account = entries.find(k => tokenOf(host[k]) === primary && generationOf(host[k]) === generationOf(auth))
        if (account) credential = storedSession(hostFile, account, generationOf(auth), credential)
      } catch { /* retain original session; never independently consume a refresh token */ }
    }
    const panelToken = credential.token
    if (!panelToken) return fallback
    const identity = sha256(JSON.stringify([
      primary, auth?.metadata?.panelToken, auth?.metadata?.panelLoginAt, auth?.metadata?.apiKeys,
    ]))
    const hit = cache.get(identity)
    if (hit && Date.now() < hit.until && hit.panelToken === panelToken) return hit.records
    if (pending.has(identity)) return raceAbort(pending.get(identity), signal)
    // Zero upstream packets when the caller already cancelled before the fetch starts.
    if (signal?.aborted) throw abortError()
    // Stable per-account filename; generation checked inside, never in the name.
    const acctHash = sha256(accountIdOf(auth) || primary || "")
    latestByAccount.set(acctHash, identity)
    const file = storeDir ? join(storeDir, `${ACCT_PREFIX}${acctHash}.json`) : ""
    let saved
    if (file) {
      try {
        const data = readJson(file)
        if (data.identity === identity && Array.isArray(data.keys))
          saved = apiKeyRecords({ metadata: { apiKeys: data.keys } })
      } catch { /* absent/corrupt snapshot never overwrites host credentials */ }
    }
    const work = (async () => {
      const expired = Number.isFinite(credential.expiresAt) && credential.expiresAt > 0 && credential.expiresAt <= Date.now()
      const result = expired ? { ok: false } : await fetchApiKeys({ token: panelToken,
        ua: credential.ua, fetchImpl, timeoutMs })
      // An authoritative successful list replaces stale keys, it is not appended.
      // Preserve the primary order only when it is still an active list member.
      const records = result.ok
        ? apiKeyRecords({ key: result.keys.some(r => r.key === primary) ? primary : "",
            metadata: { apiKeys: result.keys } })
        : (hit?.records ?? saved ?? fallback)
      // A3-5：只有仍是本账号最新代际的 fetch 才允许落盘/清理；旧代际结果只回给调用方。
      if (result.ok && file && latestByAccount.get(acctHash) === identity) {
        const tmp = `${file}.tmp-${randomUUID()}`
        try {
          mkdirSync(storeDir, { recursive: true })
          writeFileSync(tmp, JSON.stringify({ identity, keys: records }), { mode: 0o600 })
          renameSync(tmp, file)
        } catch { /* best effort snapshot; live response remains authoritative */ }
        finally { try { rmSync(tmp, { force: true }) } catch {} }
        // Windows ignores 0600; report honestly instead of pretending it worked (AE15).
        try {
          if ((statSync(file).mode & 0o077) && !modeWarned.has(file)) {
            modeWarned.add(file)
            log(`key snapshot readable by other users on this platform: ${file}`)
          }
        } catch { /* stat failure never breaks hydration */ }
        // Best-effort hygiene: remove legacy generation-named snapshots holding this
        // account's keys, and acct snapshots of accounts deleted from the host file.
        try {
          const mine = new Set(records.map(r => r.key))
          for (const name of readdirSync(storeDir)) {
            const full = join(storeDir, name)
            if (LEGACY_RE.test(name)) {
              try {
                const data = readJson(full)
                if (Array.isArray(data?.keys) && data.keys.some(r => mine.has(r?.key))) rmSync(full, { force: true })
              } catch { /* unreadable legacy file is left for the user */ }
            } else if (activeAccounts && ACCT_RE.test(name)) {
              const h = name.slice(ACCT_PREFIX.length, -".json".length)
              if (h !== acctHash && !activeAccounts.has(h)) rmSync(full, { force: true })
            }
          }
        } catch { /* directory scan is best effort */ }
      }
      cache.set(identity, { records, panelToken, until: Date.now() + (result.ok || expired ? 600_000 : 30_000) })
      while (cache.size > 64) cache.delete(cache.keys().next().value)
      return records
    })()
    pending.set(identity, work)
    // Delete the inflight entry when the work settles, not when a caller cancels:
    // a cancelled waiter must not break dedupe for the next caller.
    Promise.resolve(work).catch(() => {}).finally(() => pending.delete(identity))
    return raceAbort(work, signal)
  }
}