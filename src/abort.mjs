// 取消语义单一真源：只认 name/code，绝不用文案子串判取消（AJ 铁律）。
// raceAbort 让调用方带着自己的 signal 提前退出，但绝不 abort 共享 inflight 的底层 fetch——
// 一个调用方取消不能毒化其他搭车方，也不能把取消写进失败缓存（W/X 章 inflight 取消污染）。
export const abortError = () => Object.assign(new Error("请求已取消"), { name: "AbortError" })
export const isAbortError = (e) => e?.name === "AbortError" || e?.code === "ABORT_ERR"

export function raceAbort(work, signal) {
  if (!signal) return work
  if (signal.aborted) {
    Promise.resolve(work).catch(() => {})
    return Promise.reject(abortError())
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener("abort", onAbort, { once: true })
    Promise.resolve(work).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}