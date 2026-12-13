// Provider-card entry (OmniAI panel geometry): a wide 兑换码 field + 兑换 on row 1,
// 每日签到 and 面板 on row 2.
//
// A provider panel's hello deliberately carries no service address in magpie 0.1.5560,
// so this iframe navigates itself to the loopback service (localhost, because Wails
// refuses 127.0.0.1 navigation). Check-in goes through the service's /checkin page: a
// sandboxed panel cannot open windows, and navigating this iframe to t.me lands on a
// frame-banned blank page. The service launches Telegram through the OS shell instead.
const MANUAL_CHECKIN = "https://t.me/keyruobot"
let uiPort = 3499
// "init" until options resolve: an early click must not navigate to a guessed port, and a
// disabled/invalid service must not navigate to a dead one either.
let mode = "init"
let ready = false

const $ = (id) => document.getElementById(id)
const say = (text) => {
  const status = $("status")
  const hint = $("checkinHint")
  const target = hint || status
  if (target) target.textContent = text
  if (hint && status && hint !== status && status.textContent === text) status.textContent = ""
}
const stop = (event) => { if (event && typeof event.preventDefault === "function") event.preventDefault() }
const lock = (disabled) => {
  for (const id of ["redeem", "checkin", "open"]) { const el = $(id); if (el) el.disabled = disabled }
}
// The host applies the height asynchronously; post once now, once after layout, and once
// after fonts settle, so the two rows are never clipped.
const post = () => {
  try {
    const height = Math.ceil(document.body.getBoundingClientRect().height)
    parent.postMessage({ magpie: 1, method: "size", params: { height: Math.max(34, Math.min(180, height)) } }, "*")
  } catch { /* host bridge absent */ }
}
const later = (fn, ms) => { try { if (typeof setTimeout === "function") setTimeout(fn, ms) } catch { /* host without timers */ } }
const raf = (fn) => { try { if (typeof requestAnimationFrame === "function") requestAnimationFrame(fn); else later(fn, 16) } catch { /* host without rAF */ } }
const fit = () => { post(); raf(post); later(post, 250) }
const go = (url, tall) => {
  lock(true)
  try { parent.postMessage({ magpie: 1, method: "size", params: { height: tall || 620 } }, "*") } catch { /* host bridge absent */ }
  location.replace(url)
}

const checkin = $("checkin")
if (checkin) {
  checkin.addEventListener("click", (event) => {
    stop(event)
    if (mode === "go") { go(`http://localhost:${uiPort}/checkin`, 320); return }
    if (mode === "manual") { say(`兑换页面服务不可用，请手动访问 ${MANUAL_CHECKIN} 完成签到`); return }
    say("正在初始化兑换入口，请稍候再点签到")
  })
}

;(async () => {
  try {
    await magpie.ready
    // GUI provider IDs are namespaced by the host; auth storage still uses keyruo.
    if (!["keyruo", "keyruo-plugin"].includes(magpie.context?.provider?.id)) throw new Error("请在 KeyRuo 设置中打开签到与兑换入口")
    const options = await magpie.options.get()
    if (options?.ui === false) { say("签到与兑换页面已在插件选项中关闭"); mode = "manual"; fit(); return }
    const raw = options?.uiPort
    const port = raw === undefined || raw === null || raw === "" ? 3499 : (typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("uiPort 必须是 1–65535 整数")
    uiPort = port
    mode = "go"
    ready = true
    lock(false)
    const code = $("code")
    const redeem = $("redeem")
    if (code && redeem) {
      const sync = () => { redeem.disabled = !ready || !code.value.trim() }
      code.oninput = sync
      code.onkeydown = (event) => { if (event.key === "Enter") { stop(event); if (!redeem.disabled) redeem.onclick() } }
      sync()
      // A pasted code rides along to the redeem view only; the service page clears it from
      // the address bar once it fills the field, and still asks for an explicit confirm.
      redeem.onclick = () => {
        if (redeem.disabled) return
        const value = code.value.trim()
        go(`http://localhost:${uiPort}/?view=redeem` + (value ? "&code=" + encodeURIComponent(value) : ""))
      }
    }
    const open = $("open")
    if (open) open.onclick = () => { if (mode === "go") go(`http://localhost:${uiPort}/`) }
    fit()
  } catch (error) {
    say(String(error?.message || error))
    mode = "manual"
    lock(true)
    fit()
  }
})()
