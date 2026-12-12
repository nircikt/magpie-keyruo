// 动态模型目录 —— 按账号隔离的 TTL 缓存 + 失败短 TTL + inflight 去重 + 静态兜底
// G9：magpie 宿主一个进程跑所有账号，模块级单缓存会让 A 账号的私有模型列表串给 B。
// 修复记录：
//   B5  缓存 key 一律用 token 的 SHA-256 前 16 位。原始 token 曾直接做 Map key 并打进日志
//       （P7 探针实测 "catalog failed for sk-SECRET-..."），且 Map 明文长期留存凭据。
//   P-c 目录 fetch 加 10s 超时——原实现无任何超时，/models 挂死 = provider.models 永久阻塞宿主。
//   P-d failures Map 也回收：原 prune 只遍历 cache 的 key，纯失败 key 永不回收（唯一真内存泄漏）。
// UA 单一真源在 index.mjs：必须经 getHeaders 注入（与 relay 共用），本模块不另设 UA 常量。
// 自造/缺省 UA 会被上游 403 TM.00000001，所以调用方务必传 getHeaders。
import { createHash } from "node:crypto"
import { modelsForProvider } from "./provider.mjs"
import { abortError, raceAbort } from "./abort.mjs"

const OK_TTL = 10 * 60_000        // 成功缓存 10 分钟
const FAIL_TTL = 30_000           // 失败缓存 30 秒（别每次请求都重试）
const MAX_ENTRIES = 64
const CATALOG_TIMEOUT_MS = 10_000

// B5：日志与缓存只认 hash，原始 token 不落盘不留存
const hashKey = (t) => createHash("sha256").update(String(t ?? "")).digest("hex").slice(0, 16)

export function createCatalogReader({ fetchImpl, endpoint, parse, log = () => {}, getHeaders = null }) {
  const cache = new Map()       // hashKey -> {at, models}
  const failures = new Map()    // hashKey -> at
  const inflight = new Map()    // hashKey -> Promise

  // P-d：cache 与 failures 都按 TTL 清 + 上限淘汰（Map 迭代按插入序，删最老）
  function prune() {
    const now = Date.now()
    if (cache.size > MAX_ENTRIES) for (const [k, v] of cache) if (now - v.at > OK_TTL) cache.delete(k)
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value)
    for (const [k, at] of failures) if (now - at > FAIL_TTL) failures.delete(k)
    while (failures.size > MAX_ENTRIES) failures.delete(failures.keys().next().value)
  }

  async function load(key, token, signal) {
    if (signal?.aborted) throw abortError()
    const now = Date.now()
    const hit = cache.get(key)
    if (hit && now - hit.at < OK_TTL) return hit.models
    const failAt = failures.get(key)
    if (failAt && now - failAt < FAIL_TTL) return null      // 失败短 TTL 内直接兜底
    if (inflight.has(key)) return raceAbort(inflight.get(key), signal)
    // D4：启动前已取消 = 零上游包；共享 fetch 只受自己的超时控制，
    // 调用方取消只提前退出等待，不 abort 底层请求、不写失败缓存（防 inflight 取消污染）。
    if (signal?.aborted) throw abortError()

    const p = (async () => {
      let timer
      const ctrl = new AbortController()
      try {
        const baseHeaders = { ...(getHeaders ? getHeaders() : {}) }
        // P-c：无超时的目录 fetch 会让 provider.models 永久阻塞宿主；
        // C3/C5：超时必须真正 abort 底层 fetch，否则第一次请求继续在上游跑
        const res = await Promise.race([
          fetchImpl(endpoint, { headers: { ...baseHeaders, authorization: `Bearer ${token}` }, signal: ctrl.signal }),
          new Promise((_, reject) => { timer = setTimeout(() => { ctrl.abort(new Error("catalog timeout")); reject(new Error("catalog timeout")) }, CATALOG_TIMEOUT_MS) }),
        ])
        if (!res.ok) throw new Error(`catalog ${res.status}`)
        const models = parse(await res.json())
        if (!models || Object.keys(models).length === 0) throw new Error("catalog empty")
        cache.set(key, { at: Date.now(), models })
        failures.delete(key)
        prune()                               // P-d：成功路径也回收（只修失败路径 = 纯成功负载无界增长）
        return models
      } catch (error) {
        // B5：日志只打 hash key，绝不打原始 token
        log(`catalog failed for ${key}: ${error?.message ?? error}`)
        failures.set(key, Date.now())         // 失败短 TTL，防刷屏
        prune()                               // P-d：失败路径也回收（原先只在成功时）
        return null                            // 交调用方回退静态
      } finally {
        clearTimeout(timer)
        inflight.delete(key)
      }
    })()
    inflight.set(key, p)
    return raceAbort(p, signal)
  }

  return {
    // Only live directories establish ownership; a failed Claude key must not
    // acquire the static GPT fallback. First matching key wins duplicate IDs.
    async readMany(records, { force = false, signal } = {}) {
      const models = Object.create(null)
      const owners = new Map()
      if (!records.length) return { models, owners }
      const directories = await Promise.all(records.map(record => {
        const key = hashKey(record.key)
        if (force) { cache.delete(key); failures.delete(key) }
        return load(key, record.key, signal)
      }))
      for (const [index, record] of records.entries()) {
        const live = directories[index]
        if (!live) continue
        for (const [id, model] of Object.entries(live)) {
          if (owners.has(id)) continue
          owners.set(id, record.key)
          models[id] = { ...model, ...(Number.isFinite(record.rate) ? { rate: record.rate } : {}) }
        }
      }
      return { models: owners.size ? models : modelsForProvider(), owners }
    },
    async read(token, { force = false, signal } = {}) {
      const key = hashKey(token)
      if (force) { cache.delete(key); failures.delete(key) }
      const live = await load(key, token, signal)
      return live && Object.keys(live).length > 0 ? live : modelsForProvider()
    },
  }
}
