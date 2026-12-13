// 取消语义单一真源：只认 name/code，绝不用文案子串判取消（AJ 铁律）。
// raceAbort 让调用方带着自己的 signal 提前退出，但绝不 abort 共享 inflight 的底层 fetch——
// 一个调用方取消不能毒化其他搭车方，也不能把取消写进失败缓存（W/X 章 inflight 取消污染）。
// CF-A1/CF-A2：signal 可以是单个、数组（合并：任一 abort 即退出）或鸭子类型对象；
// 无 addEventListener 的 signal 不得同步 TypeError（只读 aborted 短路，其余透传 work）。
export const abortError = () => Object.assign(new Error("请求已取消"), { name: "AbortError" })
export const isAbortError = (e) => e?.name === "AbortError" || e?.code === "ABORT_ERR"

export function raceAbort(work, signal) {
  const signals = Array.isArray(signal) ? signal.filter(Boolean) : (signal ? [signal] : [])
  if (!signals.length) return work
  if (signals.some((s) => s.aborted)) {
    Promise.resolve(work).catch(() => {})
    return Promise.reject(abortError())
  }
  const observable = signals.filter((s) => typeof s.addEventListener === "function")
  if (!observable.length) return Promise.resolve(work)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    for (const s of observable) s.addEventListener("abort", onAbort, { once: true })
    Promise.resolve(work).then(resolve, reject).finally(() => {
      for (const s of observable) s.removeEventListener("abort", onAbort)
    })
  })
}