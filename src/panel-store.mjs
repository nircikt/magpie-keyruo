// 插件独立会话存储：绝不写宿主 plugin-auth.json。
import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, constants } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"

const FILE = "keyruo-panel-sessions.json"
const hash = (v) => createHash("sha256").update(v).digest("hex")
export const generationOf = (auth) => hash(JSON.stringify([
  auth?.metadata?.panelRefresh ?? "", auth?.metadata?.panelToken ?? "", auth?.metadata?.panelLoginAt ?? "",
]))
const pathOf = (hostFile) => join(dirname(hostFile), FILE)
const problem = (code) => Object.assign(new Error(code === "PANEL_SESSION_STORE_CORRUPT"
  ? "插件面板会话文件损坏，请保留文件并重新登录或恢复备份"
  : "等待面板会话锁超时，尚未刷新会话"), { code })
function read(file) {
  if (!existsSync(file)) return { version: 1, accounts: {} }
  try {
    // 与宿主读取层同口径：剥 BOM（Windows 记事本重写会加）；空文件=无已存会话，不是损坏。
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
    if (raw.trim() === "") return { version: 1, accounts: {} }
    const j = JSON.parse(raw)
    if (j?.version !== 1 || !j.accounts || typeof j.accounts !== "object" || Array.isArray(j.accounts)) throw new Error()
    for (const item of Object.values(j.accounts)) {
      if (!item || typeof item.generation !== "string" || typeof item.token !== "string" || !item.token || typeof item.refresh !== "string") throw new Error()
    }
    return j
  } catch { throw problem("PANEL_SESSION_STORE_CORRUPT") }
}
export function storedSession(hostFile, account, generation, original) {
  const item = read(pathOf(hostFile)).accounts[account]
  return item?.generation === generation ? { ...original, ...item } : original
}
const modeWarned = new Set()
function save(file, data) {
  const tmp = `${file}.tmp-${randomUUID()}`
  try {
    // 备份失败即停，不覆盖旧文件。
    if (existsSync(file)) copyFileSync(file, `${file}.bak-${Date.now()}-${randomUUID()}`, constants.COPYFILE_EXCL)
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
    // Windows 不执行 0600：权限位实际泄露时如实告警一次（同 key-directory 的 AE15 口径），绝不假装已保护。
    try {
      if ((statSync(file).mode & 0o077) && !modeWarned.has(file)) {
        modeWarned.add(file)
        process.emitWarning(`面板会话文件在当前平台可被其他用户读取（0600 未生效）: ${file}`, "KeyRuoPanelStoreWarning")
      }
    } catch { /* stat 失败不影响保存结果 */ }
    return true
  } catch { return false }
  finally { try { rmSync(tmp, { force: true }) } catch { /* 保存失败仍由 persisted:false 报告 */ } }
}
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); reject(Object.assign(new Error("请求已取消"), { name: "AbortError" })) }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve() }, ms)
    signal?.addEventListener("abort", stop, { once: true })
    if (signal?.aborted) stop()
  })
}

// ---- 陈旧锁回收（AC3 + A5-S1/S2）----
// 崩溃/被杀的持有者会留下锁目录；无回收则所有后续刷新永久 LOCK_TIMEOUT。
// 判定：owner.ts 超龄（阈值 ≥ 持有者声明的租约 leaseMs，慢刷新持有者不被误回收），
// 或 owner.pid 已死且过 mkdir→owner 写入宽限。无 owner 的裸锁按目录 mtime 超龄判。
// 时钟回拨/未来 ts 致 age<0 不可信：超龄闸跳过，死 pid 宽限退回 mtime，仍不可信视为已过宽限。
// 回收用 rename 原子搬走（两抢者恰一个成功），搬后复读确认仍是判陈旧那份，
// 被换新锁则原样放回；释放时先读回比对 token 再删，绝不误删新主的锁。
const LOCK_STALE_MS = 30_000
const LOCK_PID_GRACE_MS = 2_000
const LOCK_LEASE_CAP_MS = 120_000
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === "EPERM" }
}
const readOwner = (lock) => {
  try {
    const j = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"))
    return j && typeof j === "object" && !Array.isArray(j) ? j : null
  } catch { return null }
}
// 统一安全数值闸（A5-lease-review）：owner 来自 JSON.parse，可产出 {toString:null,valueOf:null} 等敌意值；
// 裸 Number() 对其 ToPrimitive 无可用 valueOf/toString 直接抛 TypeError，冒到外层 catch 会跳过死 pid 回收
// → 永久 PANEL_SESSION_STORE_ERROR。只认有限 number 与非空白数字 string，其余一律 null 走默认
// （ts→退回 mtime 计龄，leaseMs→默认 30s 租约），绝不抛、绝不用敌意值抬高阈值护死锁。
const safeNum = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : null }
  return null
}
const lockIsStale = (lock, owner) => {
  const now = Date.now()
  const ts = safeNum(owner?.ts)
  const mtimeAge = () => { try { return now - statSync(lock).mtimeMs } catch { return null } }
  let age = ts !== null && ts > 0 ? now - ts : mtimeAge()
  if (age === null) age = 0
  // 持有者租约（本次 timeoutMs）：超龄阈值须 ≥ 租约，否则慢持有者（刷新 hop 可 > 30s）被误回收 → 双写丢更新。
  const lease = safeNum(owner?.leaseMs)
  const staleMs = Math.max(LOCK_STALE_MS, lease !== null && lease > 0 ? Math.min(lease, LOCK_LEASE_CAP_MS) : 0)
  if (age > staleMs) return true
  // 死 pid 回收：宽限计龄。age<0（时钟回拨/未来 ts）不可信 → 退回目录 mtime；仍不可信视为已过宽限，
  // 否则死主 + 未来 ts 会令锁永久瘫痪（age 恒负，永不超龄也永不满足宽限）。
  const deadPid = !!owner && Number.isInteger(owner.pid) && owner.pid !== process.pid
  if (!deadPid) return false
  let graceAge = age
  if (graceAge < 0) { const m = mtimeAge(); graceAge = (m === null || m < 0) ? LOCK_PID_GRACE_MS + 1 : m }
  return graceAge > LOCK_PID_GRACE_MS && !pidAlive(owner.pid)
}

export async function rotateStoredSession({ hostFile, account, generation, credential, signal, timeoutMs, refresh }) {
  const file = pathOf(hostFile)
  const lock = `${file}.lock`
  const end = Date.now() + timeoutMs
  const myToken = randomUUID()
  let acquired = false
  try {
    // 配置目录级磁盘互斥；所有账号 RMW 共锁，避免覆盖其他账号。
    while (!acquired) {
      if (signal?.aborted) throw Object.assign(new Error("请求已取消"), { name: "AbortError" })
      if (end - Date.now() < 2_000) throw problem("PANEL_SESSION_LOCK_TIMEOUT")
      try {
        await mkdir(lock)
        acquired = true
        try {
          // leaseMs 记录本次持锁预算：回收方据此把超龄阈值抬到 ≥ 租约，慢刷新持有者不被误回收（A5-S1）。
          const leaseMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, LOCK_LEASE_CAP_MS) : LOCK_STALE_MS
          writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, ts: Date.now(), token: myToken, leaseMs }), "utf8")
        } catch (error) {
          // owner 写失败即放弃本次持锁，不留无主锁。
          acquired = false
          try { rmSync(lock, { recursive: true, force: true }) } catch { /* 留待超龄回收 */ }
          throw error
        }
        break
      } catch (error) {
        if (error.code !== "EEXIST") throw error
        const owner = readOwner(lock)
        if (lockIsStale(lock, owner)) {
          const moved = `${lock}.stale-${randomUUID()}`
          try { renameSync(lock, moved) } catch (renameError) {
            if (renameError.code !== "ENOENT") throw renameError
            await pause(Math.min(40, end - Date.now()), signal)
            continue
          }
          // 搬后复读：确认搬走的仍是判陈旧那份；若已被换新锁则原样放回。
          const movedOwner = readOwner(moved)
          if ((movedOwner?.token ?? null) === (owner?.token ?? null)) {
            try { rmSync(moved, { recursive: true, force: true }) } catch { /* 残留按超龄回收自愈 */ }
          } else {
            try { renameSync(moved, lock) } catch { /* 锁位已被新主占用：残留按超龄回收自愈 */ }
          }
          continue
        }
        await pause(Math.min(40, end - Date.now()), signal)
      }
    }
    const data = read(file)
    const latest = data.accounts[account]
    // 等锁时若宿主已重新登录，不刷新或采纳旧代际。
    const host = JSON.parse(readFileSync(hostFile, "utf8").replace(/^\uFEFF/, ""))
    if (generationOf(host[account]) !== generation) return { ok: false, message: "面板登录代际已变更，请重新执行查询", failure: { code: "PANEL_LOGIN_CHANGED", error_category: "AUTH", retryable: false } }
    if (latest?.generation === generation && (latest.refresh !== credential.refresh || latest.token !== credential.token)) {
      return { ok: true, accessToken: latest.token, refreshToken: latest.refresh, expiresAt: latest.expiresAt, persisted: true, adopted: true }
    }
    const out = await refresh(Math.max(1, Math.min(20_000, end - Date.now())))
    if (!out.ok) return out
    data.accounts[account] = { generation, token: out.accessToken, refresh: out.refreshToken, expiresAt: out.expiresAt, ua: credential.ua }
    return { ...out, persisted: save(file, data) }
  } catch (error) {
    return { ok: false, aborted: error.name === "AbortError", message: error.code ? problem(error.code).message : "插件面板会话存储读取失败", failure: { code: error.code ?? "PANEL_SESSION_STORE_ERROR", error_category: "SERVER", retryable: false, timed_out: error.code === "PANEL_SESSION_LOCK_TIMEOUT" } }
  } finally {
    if (acquired) {
      // token 比对后才删：锁若已被回收/易主，绝不误删新主的锁。
      try {
        const cur = readOwner(lock)
        if (cur && cur.token === myToken) rmSync(lock, { recursive: true, force: true })
      } catch { /* 释放失败留待超龄回收 */ }
    }
  }
}
