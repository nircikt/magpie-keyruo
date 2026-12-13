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
// 缓存里的模型条目含嵌套 capabilities/limit/api 对象：直接交出去后调用方（或宿主）
// 改一个嵌套字段就污染所有账号共享的缓存，且 read()/readMany() 两路必须同口径。
// 只克隆普通对象/数组，函数/符号等非常规值原样保留（不抛、不吞）。
const cloneModel = (value, depth = 0) => {
  if (value === null || typeof value !== "object" || depth > 8) return value
  if (Array.isArray(value)) return value.map((item) => cloneModel(item, depth + 1))
  const out = {}
  for (const key of Object.keys(value)) {
    // 上游键（含 __proto__/constructor）一律按自有数据属性写入：裸赋值会改写原型并丢字段（AF4）。
    Object.defineProperty(out, key, { value: cloneModel(value[key], depth + 1), enumerable: true, writable: true, configurable: true })
  }
  return out
}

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
    if (hit && now - hit.at < OK_TTL) return cloneModel(hit.models)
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
        // A4：一个总预算覆盖 headers + JSON body。仅 race fetch 会在 headers 已到、
        // body 永挂时绕过 finally，留下 inflight 和上游 reader；res.json() 同样不接 signal。
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("catalog timeout")
            try { ctrl.abort(error) } catch {}
            reject(error)
          }, CATALOG_TIMEOUT_MS)
        })
        deadline.catch(() => {})
        const res = await Promise.race([
          fetchImpl(endpoint, { headers: { ...baseHeaders, authorization: `Bearer ${token}` }, signal: ctrl.signal }),
          deadline,
        ])
        if (!res.ok) {
          try { await Promise.race([res.body?.cancel(), deadline]) } catch {}
          throw new Error(`catalog ${res.status}`)
        }
        // 显式 reader：Response.json 的内部锁让超时后的 body.cancel 无效，必须
        // 自己释放锁再 cancel；1MiB 帽防无限目录正文。UTF-8 用流式解码保留跨块字符。
        const reader = res.body?.getReader()
        let payload
        if (!reader) payload = await res.json()
        else {
          const decoder = new TextDecoder()
          let text = "", bytes = 0
          try {
            while (bytes < 1024 * 1024) {
              const { value, done } = await Promise.race([reader.read(), deadline])
              if (done) { text += decoder.decode(); break }
              if (!value?.byteLength) continue
              const part = value.subarray(0, 1024 * 1024 - bytes)
              bytes += part.byteLength
              text += decoder.decode(part, { stream: true })
            }
            payload = JSON.parse(text)
          } catch (error) {
            try { ctrl.abort(error) } catch {}
            throw error
          } finally {
            // 先释放自己的 read 锁，再 cancel；否则 WHATWG locked body 的 cancel 必拒绝。
            try { reader.releaseLock() } catch {}
            if (bytes >= 1024 * 1024 || ctrl.signal.aborted) {
              try { await res.body.cancel() } catch {}
            }
          }
        }
        const models = parse(payload)
        if (!models || Object.keys(models).length === 0) throw new Error("catalog empty")
        cache.set(key, { at: Date.now(), models: cloneModel(models) })
        failures.delete(key)
        prune()                               // P-d：成功路径也回收（只修失败路径 = 纯成功负载无界增长）
        return cloneModel(models)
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
          models[id] = { ...cloneModel(model), ...(Number.isFinite(record.rate) ? { rate: record.rate } : {}) }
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
