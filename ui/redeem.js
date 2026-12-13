// A provider panel's hello deliberately has no service address in magpie 0.1.5560.
// This desktop-only entry navigates its own iframe, retaining the provider editor.
const CHECKIN_URL = "https://t.me/keyruobot"
// The host iframe may be sandboxed without allow-popups: open a tab when the platform
// allows it, otherwise navigate this panel so the click is never silently swallowed.
const checkin = document.getElementById("checkin")
if (checkin) {
  checkin.addEventListener("click", (event) => {
    event.preventDefault()
    let opened = null
    try { opened = window.open(CHECKIN_URL, "_blank") } catch { opened = null }
    if (opened) return
    const hint = document.getElementById("checkinHint")
    if (hint) hint.textContent = "若没有自动打开，请手动访问 " + CHECKIN_URL
    location.href = CHECKIN_URL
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
    if (options?.ui === false) { status.textContent = "兑换页面已在插件选项中关闭"; return }
    const raw = options?.uiPort
    const port = raw === undefined || raw === null || raw === "" ? 3499 : (typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("uiPort 必须是 1–65535 整数")
    button.disabled = false
    button.onclick = () => {
      button.disabled = true
      parent.postMessage({ magpie: 1, method: "size", params: { height: 260 } }, "*")
      location.replace(`http://localhost:${port}/`)
    }
  } catch (error) { status.textContent = String(error?.message || error) }
})()
