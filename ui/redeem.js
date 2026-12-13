// A provider panel's hello deliberately has no service address in magpie 0.1.5560.
// This desktop-only entry navigates its own iframe, retaining the provider editor.
// Check-in goes through the loopback service: a sandboxed panel cannot pop windows, and
// navigating this iframe to t.me lands on a frame-banned blank page. The service launches
// Telegram through the OS shell instead, which opens a real app window.
const MANUAL_CHECKIN = "https://t.me/keyruobot"
let uiPort = 3499
// "init" until options resolve: clicking early must not navigate to a guessed port, and a
// disabled/invalid service must not navigate to a dead one either.
let checkinMode = "init"
const checkin = document.getElementById("checkin")
const checkinSay = (text) => {
  const hint = document.getElementById("checkinHint") || document.getElementById("status")
  if (hint) hint.textContent = text
}
if (checkin) {
  checkin.addEventListener("click", (event) => {
    event.preventDefault()
    if (checkinMode === "go") { location.replace(`http://localhost:${uiPort}/checkin`); return }
    if (checkinMode === "manual") { checkinSay(`兑换页面服务不可用，请手动访问 ${MANUAL_CHECKIN} 完成签到`); return }
    checkinSay("正在初始化兑换入口，请稍候再点签到")
  })
}
;(async () => {
  const button = document.getElementById("open")
  const status = document.getElementById("status")
  try {
    await magpie.ready
    // GUI provider IDs are namespaced by the host; auth storage still uses keyruo.
    if (!["keyruo", "keyruo-plugin"].includes(magpie.context?.provider?.id)) throw new Error("请在 KeyRuo 设置中打开兑换入口")
    const options = await magpie.options.get()
    if (options?.ui === false) { status.textContent = "兑换页面已在插件选项中关闭"; checkinMode = "manual"; return }
    const raw = options?.uiPort
    const port = raw === undefined || raw === null || raw === "" ? 3499 : (typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("uiPort 必须是 1–65535 整数")
    uiPort = port
    checkinMode = "go"
    button.disabled = false
    button.onclick = () => {
      button.disabled = true
      parent.postMessage({ magpie: 1, method: "size", params: { height: 260 } }, "*")
      location.replace(`http://localhost:${port}/`)
    }
  } catch (error) { status.textContent = String(error?.message || error); checkinMode = "manual" }
})()