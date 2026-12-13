// 插件独立会话存储：绝不写宿主 plugin-auth.json。
import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, constants } from "node:fs"
import { mkdir, rmdir } from "node:fs/promises"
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
export async function rotateStoredSession({ hostFile, account, generation, credential, signal, timeoutMs, refresh }) {
  const file = pathOf(hostFile)
  const lock = `${file}.lock`
  const end = Date.now() + timeoutMs
  let acquired = false
  try {
    // 配置目录级磁盘互斥；所有账号 RMW 共锁，避免覆盖其他账号。
    while (!acquired) {
      if (signal?.aborted) throw Object.assign(new Error("请求已取消"), { name: "AbortError" })
      if (end - Date.now() < 2_000) throw problem("PANEL_SESSION_LOCK_TIMEOUT")
      try { await mkdir(lock); acquired = true }
      catch (error) { if (error.code !== "EEXIST") throw error; await pause(Math.min(40, end - Date.now()), signal) }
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
  } finally { if (acquired) await rmdir(lock).catch(() => {}) }
}
