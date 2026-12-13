// Desktop provider-panel transport. No credentials or redemption codes enter options or logs.
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { readFileSync, readdirSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, rmdirSync, statSync } from "node:fs"
import { randomBytes, createHash, timingSafeEqual } from "node:crypto"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
import { readAuthStore, accountRecords, credentialOf } from "./tools.mjs"
import { MAX_CODE_LENGTH } from "./panel.mjs"
import { maskCode, scrubCode, scrubValue } from "./mask.mjs"

const VERSION = createRequire(import.meta.url)("../package.json").version
const MARKER = "magpie-keyruo-redeem-ui"
const MAX_BODY = 8192
// The provider panel is a sandbox iframe (no allow-popups): window.open is blocked and
// navigating it to t.me lands on a frame-banned blank page. Launch the URL from the
// loopback service instead, via the OS shell, so Telegram opens as a real app window.
const CHECKIN_URL = "https://t.me/keyruobot"
const CHECKIN_DEEPLINK = "tg://resolve?domain=keyruobot"
// tg: opens the chat in Telegram's existing window, which may stay minimized or behind the
// provider panel. Cold start is the hard case: at the first focus attempt Telegram often has
// no main window yet (0.3.10 gave up immediately there, so nothing ever came to the front).
// One bounded worker waits for the window, re-hands the link to ShellExecute for tray-only
// Telegram, and only then restores/foregrounds it.
const FOCUS_WAIT_MS = 8000
const focusScript = (clickAt) => [
  `$Click=${Math.trunc(Number(clickAt) || 0)}`,
  "$deadline=(Get-Date).AddMilliseconds(" + FOCUS_WAIT_MS + ")",
  "$refired=$false",
  "$p=$null",
  "while((Get-Date) -lt $deadline){",
  "$any=Get-Process Telegram -ErrorAction SilentlyContinue",
  "$p=$any|Where-Object {$_.MainWindowHandle -ne 0}|Select-Object -First 1",
  "if($p){break}",
  // Tray-only Telegram has a process but no main window: ShellExecute restores it.
  "if($any -and -not $refired){Start-Process 'tg://resolve?domain=keyruobot';$refired=$true}",
  "Start-Sleep -Milliseconds 400",
  "}",
  "if(-not $p){exit 0}",
  'Add-Type -Namespace Kr -Name W -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out int pid); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h,bool alt); [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);\'',
  "$h=$p.MainWindowHandle",
  "$fgPid=0;[Kr.W]::GetWindowThreadProcessId([Kr.W]::GetForegroundWindow(),[ref]$fgPid)|Out-Null",
  "$fgName=(Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName",
  "$started=[long](($p.StartTime.ToUniversalTime()-[datetime]'1970-01-01T00:00:00Z').TotalMilliseconds)",
  // Act when Telegram is minimized, when the user is still on the magpie panel, or when this
  // click just started Telegram. Never yank focus from an unrelated app they switched to.
  "if(-not [Kr.W]::IsIconic($h) -and $fgName -notmatch '^magpie' -and $started -lt ($Click-2000)){exit 0}",
  "[Kr.W]::ShowWindow($h,9)|Out-Null",
  "[Kr.W]::BringWindowToTop($h)|Out-Null",
  "[Kr.W]::SwitchToThisWindow($h,$true)",
  "[Kr.W]::SetForegroundWindow($h)|Out-Null",
].join(";")
// -EncodedCommand (base64 UTF-16LE) keeps the script byte-exact across runtimes: no argv
// quoting rules (Node vs Bun) can rewrite the inner double quotes of the Add-Type definition.
export function buildFocusCommand(clickAt = Date.now()) {
  return {
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(focusScript(clickAt), "utf16le").toString("base64")],
  }
}
// Rapid clicks (or a page that reloads /checkin in a loop) must not spawn a storm of shell
// and PowerShell children. One launch per gap is enough; the UI still shows its confirmation.
const CHECKIN_MIN_GAP_MS = 1200
const pendingFocusTimers = new Set()
const pendingFocusChildren = new Set()
export function pendingFocusCount() { return pendingFocusTimers.size }
export function cancelPendingFocus() {
  for (const timer of pendingFocusTimers) clearTimeout(timer)
  pendingFocusTimers.clear()
  for (const child of pendingFocusChildren) { try { child.kill() } catch { /* already gone */ } }
  pendingFocusChildren.clear()
}
let launchWarned = false
const warnLaunchFailure = (error) => {
  if (launchWarned) return
  launchWarned = true
  try { process.emitWarning(`签到唤起失败（可手动访问 ${CHECKIN_URL}）: ${String(error?.message || error)}`, "KeyRuoCheckinWarning") } catch {}
}
export function checkinLaunchAllowed(now, lastAt, minGap = CHECKIN_MIN_GAP_MS) {
  if (!Number.isFinite(lastAt) || lastAt <= 0) return true
  if (!Number.isFinite(now) || now < lastAt) return true // clock moved backwards: do not wedge
  return now - lastAt >= minGap
}
// Injectable seams keep the launcher testable without opening Telegram on the test machine.
export function createCheckinLauncher({ spawnImpl = spawn, schedule = setTimeout, platform = process.platform, nowImpl = Date.now } = {}) {
  let lastLaunchAt = 0
  const focus = (clickAt) => {
    if (platform !== "win32") return
    try {
      const { file, args } = buildFocusCommand(clickAt)
      const child = spawnImpl(file, args, { detached: true, stdio: "ignore", windowsHide: true })
      child.once("error", warnLaunchFailure)
      child.once("exit", () => pendingFocusChildren.delete(child))
      pendingFocusChildren.add(child)
      child.unref()
    } catch (error) { warnLaunchFailure(error) }
  }
  return function launchTelegramCheckin() {
    const now = nowImpl()
    if (!checkinLaunchAllowed(now, lastLaunchAt)) return true
    lastLaunchAt = now
    const fire = (target) => {
      // `cmd /c start "" <link>` goes through ShellExecute, which activates the handler window;
      // explorer.exe hands the link over but leaves an existing Telegram window minimized.
      const child = platform === "win32"
        ? spawnImpl("cmd.exe", ["/c", "start", "", target], { detached: true, stdio: "ignore", windowsHide: true })
        : platform === "darwin"
          ? spawnImpl("open", [target], { detached: true, stdio: "ignore" })
          : spawnImpl("xdg-open", [target], { detached: true, stdio: "ignore" })
      child.once("error", warnLaunchFailure)
      child.unref()
    }
    try { fire(CHECKIN_DEEPLINK) } catch (error) { warnLaunchFailure(error) }
    // One worker owns the whole wait/restore budget, so a click never stacks focus processes.
    const timer = schedule(() => { pendingFocusTimers.delete(timer); focus(now) }, 900)
    pendingFocusTimers.add(timer)
    if (typeof timer?.unref === "function") timer.unref()
    // No tg: handler means nothing opens; the UI always shows the https address as a manual fallback.
    return true
  }
}
const launchTelegramCheckin = createCheckinLauncher()
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src http://127.0.0.1:* http://localhost:*; frame-ancestors wails: http://wails.localhost http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'none'"

// Transport-origin errors carry uiMessage so the outer catch may echo their (controlled) text.
// Tool-origin throws never carry it: their message is uncontrolled and must not leak.
const uiError = (status, message) => Object.assign(new Error(message), { status, uiMessage: true })

export function uiPortOf(value, fallback = 3499) {
  if (value === undefined || value === null || value === "") return fallback
  const n = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("KeyRuo uiPort 必须是 1–65535 整数")
  return n
}
const jsonEscape = (value) => JSON.stringify(value).replace(/</g, "\\u003c")
const UI_STYLE = readFileSync(new URL("../ui/redeem.css", import.meta.url), "utf8")

// The GET only serves a page; the launch itself happens through the token-gated POST the page
// fires on load. An unauthenticated GET must never spawn anything: any external page could
// otherwise trigger it with <img src> or a no-cors fetch (Host gate alone does not stop that).
// The page also refuses to auto-post unless it was reached from this service: a remote page can
// still navigate a victim here top-level, and an auto-post there would launch Telegram unasked.
function checkinPage(port, token) {
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>KeyRuo 签到</title><style>${UI_STYLE}</style><body class="entry"><p id="msg" class="note" role="status" aria-live="polite" style="padding:0 12px">正在唤起 Telegram 机器人 @keyruobot…</p><p class="note" style="padding:0 12px">若没有弹出窗口，请手动访问 <a href="${CHECKIN_URL}" target="_blank" rel="noopener noreferrer">${CHECKIN_URL}</a>。</p><div class="bar" style="padding:0 12px"><button id="launch-checkin" type="button" hidden>唤起 Telegram 机器人</button><a class="linkbtn" href="http://localhost:${port}/">返回兑换页</a></div><script>
const TOKEN=${jsonEscape(token)};
const REFERRER=(()=>{try{return new URL(document.referrer).origin}catch{return ''}})();
const FROM_SERVICE=REFERRER===location.origin&&document.referrer===location.origin+'/';
const resize=()=>parent.postMessage({magpie:1,method:'size',params:{height:Math.min(320,Math.max(190,Math.ceil(document.body.getBoundingClientRect().height)))}},'*');
new ResizeObserver(resize).observe(document.body);resize();
async function launch(){const b=document.getElementById('launch-checkin');b.disabled=true;document.getElementById('msg').textContent='正在唤起 Telegram 机器人 @keyruobot…';try{const r=await fetch(new URL('api/checkin',location.href),{method:'POST',headers:{'x-keyruo-ui-token':TOKEN,'content-type':'application/json'},body:'{}'});document.getElementById('msg').textContent=r.ok?'已唤起 Telegram 机器人 @keyruobot。':'自动唤起失败，请手动访问 https://t.me/keyruobot';}catch(e){document.getElementById('msg').textContent='自动唤起失败，请手动访问 https://t.me/keyruobot';}finally{b.disabled=false;resize();}}
document.getElementById('launch-checkin').onclick=launch;
(async()=>{if(!FROM_SERVICE){document.getElementById('msg').textContent='请从兑换页点击「每日签到」，或点击按钮手动唤起；也可直接访问 ${CHECKIN_URL}';document.getElementById('launch-checkin').hidden=false;resize();return;}await launch();})();
<\/script></body></html>`
}

function page(token) {
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KeyRuo 兑换码</title>
<style>${UI_STYLE}</style>
<body><label>兑换至<select id="account" aria-label="目标账号"><option value="">正在读取…</option></select></label><div id="hint" class="note"></div>
<label>兑换码<input id="code" type="password" autocomplete="off" spellcheck="false" maxlength="${MAX_CODE_LENGTH}" placeholder="粘贴兑换码，不是 sk API key"></label>
<div class="bar"><button id="redeem" type="button" disabled>兑换</button><button id="lookup" type="button" disabled>兑换历史</button><button id="reload" type="button" class="ghost">重新载入</button><a id="checkin" class="linkbtn primary" href="https://t.me/keyruobot" target="_blank" rel="noopener noreferrer" role="button">每日签到</a></div>
<p id="status" role="status" aria-live="polite"></p><div id="history" role="status" aria-live="polite"></div><p class="note footnote">兑换后余额自动更新 · 结果待核实时，请先查历史 · 每日签到在 Telegram 机器人内完成（打开后点「每日签到」）</p>
<script>
const TOKEN=${jsonEscape(token)};
const $=id=>document.getElementById(id);let busy=false, ready=false;const uncertain=new Set();
// The provider-card entry hands a pasted code over in the URL; fill it once, then drop it
// from the address bar so it is not left in history/screenshots. Still an explicit confirm.
const qs=(()=>{try{return typeof URLSearchParams==='function'?new URLSearchParams((typeof location!=='undefined'&&location&&location.search)||''):null}catch(e){return null}})();
const seeded=qs?qs.get('code'):null;
if(seeded){$('code').value=seeded;try{history.replaceState(null,'',location.pathname+(qs.get('view')?'?view='+encodeURIComponent(qs.get('view')):''))}catch(e){}}
if(qs&&qs.get('view')==='redeem'){try{$('code').focus()}catch(e){}}
const resize=()=>parent.postMessage({magpie:1,method:'size',params:{height:Math.min(560,Math.max(180,Math.ceil(document.body.getBoundingClientRect().height)))}},'*');
new ResizeObserver(resize).observe(document.body);resize();
function controls(){const a=$('account').value;$('redeem').disabled=busy||!ready||!a||!$('code').value.trim()||uncertain.has(a);$('lookup').disabled=busy||!ready||!a;$('account').disabled=busy;$('code').disabled=busy;$('reload').disabled=busy;}
const errorMessage=e=>e.status===403?((e.code==='UI_HOST_REJECTED'||e.code==='UI_ORIGIN_REJECTED'||(e.code&&e.code!=='UI_TOKEN_STALE'))?e.message:'页面已更新，请点击「重新载入」后重新选择账号。'):e.message;
$('reload').onclick=()=>{if(!busy)location.reload();};
$('checkin').addEventListener('click',async event=>{event.preventDefault();if($('checkin').getAttribute('aria-disabled')==='true')return;$('checkin').setAttribute('aria-disabled','true');$('status').textContent='正在唤起 Telegram 机器人…';try{await api('api/checkin',{});$('status').textContent='已唤起 Telegram 机器人 @keyruobot。若没有窗口弹出，请手动访问 https://t.me/keyruobot';}catch(e){$('status').textContent='自动唤起失败，请手动访问 https://t.me/keyruobot';}finally{$('checkin').removeAttribute('aria-disabled');resize();}});
async function api(path,body){const r=await fetch(new URL(path,location.href),{method:body?'POST':'GET',headers:{'x-keyruo-ui-token':TOKEN,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});let out;try{out=await r.json();}catch(e){if(r.ok)throw e;}if(!r.ok)throw Object.assign(new Error(out?.message||'请求失败'),{status:r.status,code:out?.code,submitted:out?.submitted});return out;}
async function load(){try{const r=await api('api/accounts');$('account').replaceChildren();const first=document.createElement('option');first.value='';first.textContent='请选择目标账号';$('account').append(first);for(const a of r.accounts){const o=document.createElement('option');o.value=a.id;o.textContent=a.label+(a.panel?'':'（请先用面板账号登录）');o.disabled=!a.panel;$('account').append(o);if(a.uncertain)uncertain.add(a.id);}ready=true;$('hint').textContent=r.accounts.length?'':'请先在 KeyRuo 登录方式中选择「面板账号（邮箱+密码）」。';}catch(e){$('status').textContent=errorMessage(e)}controls();resize();}
$('code').oninput=controls;$('account').onchange=()=>{controls();$('history').textContent='';$('status').textContent=uncertain.has($('account').value)?'这个账号有待核实的提交，请先查看兑换历史。':'';};
$('redeem').onclick=async()=>{if(busy||$('redeem').disabled)return;const account=$('account').value,code=$('code').value;busy=true;controls();$('status').textContent='正在兑换，请勿重复提交…';try{const r=await api('api/redeem',{account,code});if(r.success){$('code').value='';$('status').textContent=(r.message||'兑换成功')+(r.balance_after!=null?'\\n兑换后余额：'+r.balance_after:'')+(r.balance_delta!=null?'\\n余额变动：'+r.balance_delta:'')+(r.host_refresh==='notified'?'\\n宿主余额卡片已通知刷新':'')+(r.duplicate?'\\n这是之前提交的结果，没有再次兑换。':'');}else{if(r.ambiguous||r.do_not_retry){uncertain.add(account);$('code').value='';}$('status').textContent=(r.message||'兑换未完成')+(r.hint?'\\n'+r.hint:'')+(r.ambiguous?'\\n结果待核实：请点击「兑换历史」，不要重复提交。':'');}}catch(e){if(e.submitted===false){$('status').textContent=errorMessage(e)+'\\n本次兑换未提交，请处理提示后手动操作。';}else{uncertain.add(account);$('code').value='';$('status').textContent=e.message+'\\n提交结果待核实，请先查兑换历史。';}}finally{busy=false;controls();resize()}};
$('lookup').onclick=async()=>{if(busy||$('lookup').disabled)return;busy=true;controls();try{const r=await api('api/history',{account:$('account').value});const items=r.items||[];$('history').textContent=r.success?(items.length?items.map(x=>[x.code_masked,x.type==='balance'?'余额':x.type,x.value,x.status==='used'?'已兑换':x.status,x.used_at?String(x.used_at).replace('T',' ').slice(0,16):''].filter(v=>v!==null&&v!==undefined&&v!=='').join(' · ')).join('\\n'):'暂无兑换记录'):(r.message||'查询失败');}catch(e){$('history').textContent=errorMessage(e)}finally{busy=false;controls();resize()}};load();
</script></body></html>`
}

// Time- and size-bounded body read. A slow/dripping client is cut off with 408 (provably
// zero tool executions); an over-size body with 413. Listeners are detached on settle so the
// stream pauses and Node closes the connection after the response flushes.
function bodyOf(req, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let length = 0
    let settled = false
    const cleanup = () => { clearTimeout(timer); req.off("data", onData); req.off("end", onEnd); req.off("error", onError); req.off("aborted", onAborted) }
    const fail = (err) => { if (settled) return; settled = true; cleanup(); reject(err) }
    const done = (val) => { if (settled) return; settled = true; cleanup(); resolve(val) }
    const timer = setTimeout(() => fail(uiError(408, "请求体读取超时，本次未提交")), timeoutMs)
    const onData = (chunk) => {
      length += chunk.length
      if (length > MAX_BODY) { fail(uiError(413, "请求内容超过 8KiB")); return }
      chunks.push(chunk)
    }
    const onEnd = () => {
      try {
        const out = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        if (!out || typeof out !== "object" || Array.isArray(out)) throw new Error()
        done(out)
      } catch { fail(uiError(400, "请求必须是 JSON 对象")) }
    }
    const onError = () => fail(uiError(400, "请求体读取失败"))
    const onAborted = () => fail(uiError(400, "请求已中断"))
    req.on("data", onData); req.on("end", onEnd); req.on("error", onError); req.on("aborted", onAborted)
  })
}

// A durable claim is created before any upstream write. Crashed/partial claims stay blocked.
// Only fixed state fields, an opaque account id and numeric balances are persisted: no code,
// credential, account plaintext or upstream text. The opaque id lets the UI restore its lock.
function submissionJournal(storeDir, inMemory) {
  const memory = new Map()
  const directory = !inMemory && join(storeDir || ".", "keyruo-ui-submissions")
  const uncertain = { success: false, ambiguous: true, do_not_retry: true, message: "该兑换已有提交记录，结果待核实，请先查兑换历史，不要重复提交。" }
  const duplicate = entry => entry?.state === "success"
    ? { success: true, message: "此前兑换已成功，没有再次提交。", ...Object.fromEntries(["balance_after", "balance_delta"].filter(k => typeof entry[k] === "number" && Number.isFinite(entry[k])).map(k => [k, entry[k]])) }
    : { ...uncertain }
  return {
    claim(hash, account) {
      if (inMemory) {
        if (memory.has(hash)) return duplicate(memory.get(hash))
        memory.set(hash, { state: "pending", account })
        return null
      }
      let fd, opening = false
      try {
        mkdirSync(directory, { recursive: true })
        opening = true
        fd = openSync(join(directory, hash + ".json"), "wx", 0o600)
        writeFileSync(fd, JSON.stringify({ state: "pending", account }))
        fsyncSync(fd)
        return null
      } catch (error) {
        if (opening && fd === undefined && error.code === "EEXIST") {
          let entry
          try { entry = JSON.parse(readFileSync(join(directory, hash + ".json"), "utf8")) } catch {}
          return duplicate(entry)
        }
        if (fd !== undefined) { try { unlinkSync(join(directory, hash + ".json")) } catch { /* An incomplete claim remains fail-closed. */ } }
        throw uiError(503, "提交记录写入失败，本次兑换未提交，请检查插件存储目录。")
      } finally { if (fd !== undefined) try { closeSync(fd) } catch {} }
    },
    finish(hash, result, account) {
      const definitiveFailure = result?.success === false && !result.ambiguous && !result.do_not_retry
      const entry = { state: result?.success === true ? "success" : "uncertain", account }
      for (const key of ["balance_after", "balance_delta"]) if (typeof result?.[key] === "number" && Number.isFinite(result[key])) entry[key] = result[key]
      if (inMemory) {
        if (definitiveFailure) memory.delete(hash)
        else memory.set(hash, entry)
        return
      }
      const path = join(directory, hash + ".json")
      if (definitiveFailure) { unlinkSync(path); return }
      const temporary = path + "." + randomBytes(12).toString("hex") + ".tmp"
      let fd
      try {
        fd = openSync(temporary, "wx", 0o600)
        writeFileSync(fd, JSON.stringify(entry))
        fsyncSync(fd)
        closeSync(fd)
        fd = undefined
        renameSync(temporary, path)
      } finally {
        if (fd !== undefined) closeSync(fd)
        try { unlinkSync(temporary) } catch {}
      }
    },
    // Accounts with a pending/uncertain claim stay locked in the UI across reloads. A corrupt
    // or unreadable entry is skipped (the server-side claim still blocks resubmission).
    uncertainFor(id) {
      if (!id) return false
      if (inMemory) {
        for (const entry of memory.values()) if (entry && entry.account === id && entry.state !== "success") return true
        return false
      }
      let names
      try { names = readdirSync(directory) } catch { return false }
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
        try {
          const entry = JSON.parse(readFileSync(join(directory, name), "utf8"))
          if (entry && entry.account === id && entry.state !== "success") return true
        } catch { /* corrupt entry: conservative server-side block still applies */ }
      }
      return false
    },
  }
}

// Shared by listeners using one store, including after a host reload. A directory mutex
// serializes damaged-file repair; atomic publication prevents readers seeing partial JSON.
const fallbackTokens = new Map()
const tokenModeWarned = new Set()
// Same honest warning as panel-store/key-directory: 0600 does not hold on every platform.
// Windows synthesizes POSIX mode bits (a normal file reads as 0o666) and enforces NTFS ACLs
// instead, so the bit test there reports a false positive on every load — skip it.
export function warnTokenMode(path, platform = process.platform) {
  if (platform === "win32") return
  try {
    if ((statSync(path).mode & 0o077) && !tokenModeWarned.has(path)) {
      tokenModeWarned.add(path)
      process.emitWarning(`兑换页面令牌文件在当前平台可被其他用户读取（0600 未生效）: ${path}`, "KeyRuoUIWarning")
    }
  } catch { /* unreadable metadata is not a reason to fail the service */ }
}
const TOKEN_LOCK_GRACE_MS = 30_000
// Unknown liveness (permissions, transient read errors) is deliberately treated as live.
function tokenLockSnapshot(lock) {
  try {
    const stat = statSync(lock)
    let raw = null, owner = null
    try { raw = readFileSync(join(lock, "owner.json"), "utf8"); owner = JSON.parse(raw) }
    catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) return null }
    return { stat, raw, owner }
  } catch { return null }
}
function staleTokenLock(snapshot) {
  if (!snapshot) return false
  const { owner, stat } = snapshot
  if (Number.isInteger(owner?.pid) && owner.pid > 0) {
    try { process.kill(owner.pid, 0); return false }
    catch (error) { return error.code === "ESRCH" }
  }
  // Covers old mkdir-only locks and a crash between mkdir and publishing owner metadata.
  return Date.now() - stat.mtimeMs > TOKEN_LOCK_GRACE_MS
}
function reclaimTokenLock(lock) {
  const before = tokenLockSnapshot(lock)
  if (!staleTokenLock(before)) return false
  const moved = lock + ".stale-" + process.pid + "-" + randomBytes(12).toString("hex")
  try { renameSync(lock, moved) } catch { return false }
  const after = tokenLockSnapshot(moved)
  const same = after && before.raw === after.raw && before.stat.ino === after.stat.ino && before.stat.mtimeMs === after.stat.mtimeMs
  if (!same || !staleTokenLock(after)) {
    // The observed lock was replaced/initialized before rename: restore, never delete it.
    try { renameSync(moved, lock) } catch { /* A new owner already occupies the name; preserve the moved lock. */ }
    return false
  }
  try {
    if (after.raw !== null) unlinkSync(join(moved, "owner.json"))
    rmdirSync(moved)
    return true
  } catch { return false }
}
async function persistentToken(storeDir) {
  const key = resolve(String(storeDir || "."))
  if (!fallbackTokens.has(key)) fallbackTokens.set(key, randomBytes(32).toString("hex"))
  const fallback = fallbackTokens.get(key)
  if (!storeDir) return fallback
  const path = join(storeDir, "keyruo-ui-token.json"), lock = path + ".lock"
  const read = () => {
    try { const value = JSON.parse(readFileSync(path, "utf8")); return typeof value?.token === "string" && /^[a-f0-9]{64}$/.test(value.token) ? value.token : null } catch { return null }
  }
  // A committed valid token never needs the repair mutex.
  const existing = read()
  if (existing) { warnTokenMode(path); return existing }
  let locked = false, temporary, fd
  const owner = JSON.stringify({ pid: process.pid, ts: Date.now(), token: randomBytes(24).toString("hex") })
  try {
    mkdirSync(storeDir, { recursive: true })
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        mkdirSync(lock)
        locked = true
        fd = openSync(join(lock, "owner.json"), "wx", 0o600)
        writeFileSync(fd, owner); fsyncSync(fd); closeSync(fd); fd = undefined
        break
      } catch (error) {
        if (locked || error.code !== "EEXIST") throw error
        const winner = read()
        if (winner) return winner
        if (reclaimTokenLock(lock)) continue
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    if (!locked) return fallback
    const winner = read()
    if (winner) return winner
    const token = randomBytes(32).toString("hex")
    const payload = JSON.stringify({ token })
    try {
      fd = openSync(path, "wx", 0o600)
      writeFileSync(fd, payload); fsyncSync(fd); closeSync(fd); fd = undefined
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      temporary = path + "." + randomBytes(12).toString("hex") + ".tmp"
      fd = openSync(temporary, "wx", 0o600)
      writeFileSync(fd, payload); fsyncSync(fd); closeSync(fd); fd = undefined
      renameSync(temporary, path)
    }
    warnTokenMode(path)
    return token
  } catch { return fallback }
  finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
    if (temporary) try { unlinkSync(temporary) } catch {}
    if (locked) try {
      // A live owner is never reclaimed, so only our exact owner record may release this name.
      if (readFileSync(join(lock, "owner.json"), "utf8") === owner) {
        unlinkSync(join(lock, "owner.json"))
        rmdirSync(lock)
      }
    } catch {}
  }
}

// tools: the existing createKeyRuoTools() result. readStore without storeDir is an in-memory test seam.
// One service per store+port inside this process. A host reload builds a new instance while the
// old one still holds the port: without this registry the new instance either throws on a version
// mismatch (the GUI then keeps serving the OLD page until magpie restarts) or becomes a follower
// that polls every second forever. Retire the previous instances for the same store+port first.
const activeServices = new Map()
const serviceStarts = new Map()
async function withServiceStart(key, operation) {
  if (!key) return operation()
  const previous = serviceStarts.get(key) || Promise.resolve()
  let release
  const current = new Promise(resolve => { release = resolve })
  const tail = previous.catch(() => {}).then(() => current)
  serviceStarts.set(key, tail)
  await previous.catch(() => {})
  try { return await operation() }
  finally {
    release()
    if (serviceStarts.get(key) === tail) serviceStarts.delete(key)
  }
}
export function activeServiceCount() {
  let total = 0
  for (const set of activeServices.values()) total += set.size
  return total
}
export function startRedeemUI(options = {}) {
  const port = options.port ?? 3499
  const requestedPort = port === 0 ? 0 : uiPortOf(port)
  const storeIdentity = createHash("sha256").update(resolve(String(options.storeDir || ".")).toLowerCase()).digest("hex")
  const registryKey = requestedPort === 0 ? null : `${storeIdentity}:${requestedPort}`
  // A start queued behind a predecessor must be cancellable before it binds. The caller still
  // awaits this for the instance; close() on the pending start retires it without a bind.
  let cancelStart
  const startup = withServiceStart(registryKey, () => startRedeemUIInstance(options, requestedPort, storeIdentity, registryKey, cancel => { cancelStart = cancel }))
  startup.close = () => { cancelStart?.(); return Promise.resolve() }
  return startup
}
async function startRedeemUIInstance({ port = 3499, tools, storeDir, readStore, version = VERSION, gatewayPort = 3425, refreshHost, followerIntervalMs = 1000, bodyTimeoutMs = 15000, toolTimeoutMs = 45000, openCheckin = launchTelegramCheckin } = {}, requestedPort, storeIdentity, registryKey, registerCancel) {
  if (!tools?.redeem_code?.execute || !tools?.redeem_history?.execute) throw new Error("KeyRuo UI 缺少兑换工具")
  const self = { close: async () => {} }
  let closed = false, owned = false, watcher, inflight, closing
  const deregister = () => {
    if (!registryKey) return
    const set = activeServices.get(registryKey)
    if (!set) return
    set.delete(self)
    if (!set.size) activeServices.delete(registryKey)
    if (!activeServices.size) cancelPendingFocus()
  }
  if (registryKey) {
    let set = activeServices.get(registryKey)
    if (!set) { set = new Set(); activeServices.set(registryKey, set) }
    const previous = [...set]
    set.add(self)
    self.close = async () => { closed = true; deregister() }
    registerCancel?.(self.close)
    for (const entry of previous) { try { await entry.close() } catch { /* The bind below determines ownership; never infer it from close. */ } }
    // A caller may close this handle while it waits for a predecessor. Never bind after that.
    if (closed) { deregister(); return Object.assign(self, { port: requestedPort, reused: false }) }
  }
  const token = await persistentToken(storeDir)
  const pending = new Set()
  const journal = submissionJournal(storeDir, !!readStore && !storeDir)
  const bodyTimeout = Number.isFinite(bodyTimeoutMs) && bodyTimeoutMs > 0 ? Math.min(60000, Math.max(1, bodyTimeoutMs)) : 15000
  const toolTimeout = Number.isFinite(toolTimeoutMs) && toolTimeoutMs > 0 ? Math.min(45000, Math.max(1, toolTimeoutMs)) : 45000
  const accountID = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16)
  const load = () => {
    const out = readStore ? { ok: true, store: readStore() } : readAuthStore(join(storeDir, "plugin-auth.json"))
    if (!out.ok) throw uiError(503, "账号文件读取失败，请检查登录状态")
    return accountRecords(out.store)
  }
  const notifyRefresh = () => {
    try {
      if (typeof refreshHost === "function") {
        Promise.resolve().then(() => refreshHost()).catch(() => {})
        return "notified"
      }
      let lanKey
      try { lanKey = JSON.parse(readFileSync(join(storeDir, "settings.json"), "utf8")).lanKey } catch { return "skipped" }
      if (typeof lanKey !== "string" || !lanKey.trim()) return "skipped"
      const port = uiPortOf(gatewayPort, 3425)
      void fetch(`http://127.0.0.1:${port}/v1/magpie/quotas/refresh?provider=keyruo`, {
        method: "POST", headers: { authorization: `Bearer ${lanKey}` }, signal: AbortSignal.timeout(6000),
      }).then(r => r.body?.cancel()).catch(() => {})
      return "notified"
    } catch { return "skipped" }
  }
  const handler = async (req, res) => {
    const actualPort = server.address()?.port
    const allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`])
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin" }
    // submitted:false is proven by a zero tool-execution count on the write path, never inferred
    // from the HTTP status class. A read-path (history) error carries no redemption field at all.
    let executions = 0
    let path = ""
    let cors = {}
    const reply = (status, value, extra = {}) => {
      if (res.destroyed || res.headersSent) return
      let safeStatus = Number.isInteger(status) && status >= 200 && status <= 599 ? status : 500
      const body = safeStatus >= 400 && executions === 0 && path === "/api/redeem" && value && typeof value === "object" && !Array.isArray(value)
        ? { ...value, submitted: false } : value
      let payload
      try { payload = JSON.stringify(body) } catch { safeStatus = 500; payload = JSON.stringify({ message: "兑换页面服务异常，请重新打开页面" }) }
      res.writeHead(safeStatus, { ...headers, "content-type": "application/json; charset=utf-8", ...extra })
      res.end(payload)
    }
    try {
      if (!allowedHosts.has(req.headers.host)) return reply(403, { message: "Host 不匹配", code: "UI_HOST_REJECTED" })
      let url
      try { url = new URL(req.url, `http://127.0.0.1:${actualPort}`) } catch { return reply(400, { message: "请求地址无效" }) }
      path = url.pathname
      if (path === "/health" && req.method === "GET") return reply(200, { service: MARKER, version, storeIdentity })
      if (path === "/" && req.method === "GET") {
        res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP.replace("connect-src http://127.0.0.1:* http://localhost:*", `connect-src http://127.0.0.1:${actualPort} http://localhost:${actualPort} http://[::1]:${actualPort}`) })
        return res.end(page(token))
      }
      if (path === "/checkin" && req.method === "GET") {
        // Page only: the launch runs through the token-gated POST this page fires on load.
        res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP.replace("connect-src http://127.0.0.1:* http://localhost:*", `connect-src http://127.0.0.1:${actualPort} http://localhost:${actualPort} http://[::1]:${actualPort}`) })
        return res.end(checkinPage(actualPort, token))
      }
      if (!path.startsWith("/api/")) return reply(404, { message: "入口不存在" })
      const origin = req.headers.origin
      // The panel runs in a sandboxed iframe, so its own requests arrive with Origin: null and
      // cross-site Fetch Metadata: a Fetch Metadata gate would break the real page. The 64-hex
      // token, which a foreign page cannot read, is the write gate; the origin allowlist only
      // stops a named remote origin from being accepted.
      // Same-origin fetches from a top-level document legitimately omit Origin in Chromium;
      // the Wails panel iframe sends Origin: null. Both are accepted here. A foreign page still
      // cannot pass because the 64-hex token (header) and matching Host are page-local, and a
      // named remote origin is still rejected.
      const allowedOrigin = origin === undefined || origin === null || origin === "null" || origin === `http://127.0.0.1:${actualPort}` || origin === `http://localhost:${actualPort}`
      if (!allowedOrigin) return reply(403, { message: "页面来源不匹配", code: "UI_ORIGIN_REJECTED" })
      cors = { "access-control-allow-origin": origin || "null", "vary": "Origin" }
      if (req.method === "OPTIONS") return reply(204, null, { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, x-keyruo-ui-token" })
      const given = req.headers["x-keyruo-ui-token"]
      if (typeof given !== "string" || !/^[0-9a-f]{64}$/.test(given) || !timingSafeEqual(Buffer.from(given), Buffer.from(token))) return reply(403, { message: "页面已过期，请重新打开 KeyRuo 编辑页", code: "UI_TOKEN_STALE" }, cors)
      if (path === "/api/checkin" && req.method === "POST") {
        if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return reply(415, { message: "请求必须使用 application/json" }, cors)
        await bodyOf(req, bodyTimeout)
        await openCheckin()
        return reply(200, { success: true, url: CHECKIN_URL })
      }
      if (path === "/api/accounts" && req.method === "GET") {
        return reply(200, { accounts: load().map(({ key, auth }) => {
          const id = accountID(key)
          return {
            id,
            label: String(auth?.metadata?.email || (auth?.accountId && !/^sk-|^Bearer |^eyJ/.test(String(auth.accountId)) ? auth.accountId : "") || `KeyRuo 账号 ${id.slice(0, 6)}`),
            panel: !!credentialOf(auth).token,
            ...(journal.uncertainFor(id) ? { uncertain: true } : {}),
          }
        }) }, cors)
      }
      if (req.method !== "POST" || !["/api/redeem", "/api/history"].includes(path)) return reply(404, { message: "入口不存在" }, cors)
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return reply(415, { message: "请求必须使用 application/json" }, cors)
      const args = await bodyOf(req, bodyTimeout)
      const opaqueID = typeof args.account === "string" ? args.account : ""
      const record = load().find(x => accountID(x.key) === opaqueID)
      if (!opaqueID || !record) return reply(400, { message: "请明确选择当前存在的 KeyRuo 账号" }, cors)
      const account = record.key
      const publicResult = (result, code = "") => {
        const { accounts, ...rest } = result ?? {}
        const sanitized = scrubValue(rest, code)
        for (const key of ["message", "hint"]) if (typeof sanitized[key] === "string") sanitized[key] = scrubCode(sanitized[key], code)
        return { ...sanitized, ...(code ? { code_masked: maskCode(code) } : {}), account: opaqueID }
      }
      const ctrl = new AbortController()
      res.once("close", () => { if (!res.writableEnded) ctrl.abort() })
      const ctx = { directory: storeDir, abort: ctrl.signal }
      if (path === "/api/history") { executions++; return reply(200, publicResult(await tools.redeem_history.execute({ account, limit: 10 }, ctx)), cors) }
      if (typeof args.code !== "string") return reply(400, { message: "兑换码必须是字符串" }, cors)
      if (!args.code || args.code.length > MAX_CODE_LENGTH) return reply(400, { message: `兑换码长度必须为 1–${MAX_CODE_LENGTH} 字符` }, cors)
      if (pending.has(account)) return reply(409, { message: "该账号正在兑换，请等待当前结果" }, cors)
      const hash = createHash("sha256").update(JSON.stringify([account, args.code])).digest("hex")
      const previous = journal.claim(hash, opaqueID)
      if (previous) return reply(200, { ...publicResult(previous), duplicate: true }, cors)
      pending.add(account)
      try {
        let result, timer, expired = false, onAbort, resolveAbort, interrupted = false
        const timeout = new Promise(resolve => {
          timer = setTimeout(() => {
            expired = true
            resolve({ success: false, ambiguous: true, do_not_retry: true, timed_out: true, message: "兑换等待超时，服务端是否执行未知，请先查兑换历史，不要重复提交" })
          }, toolTimeout)
          timer.unref?.()
        })
        try {
          executions++
          const execution = Promise.resolve().then(() => tools.redeem_code.execute({ account, code: args.code }, ctx))
          execution.catch(() => {})
          const abort = new Promise(resolve => {
            resolveAbort = resolve
            if (ctrl.signal.aborted) { interrupted = true; resolve(null); return }
            onAbort = () => { interrupted = true; resolve(null) }
            ctrl.signal.addEventListener("abort", onAbort, { once: true })
          })
          result = await Promise.race([execution, timeout, abort])
          // Give an aborted tool a bounded chance to report its authoritative send boundary.
          // cancelled:true means pre-send and releases the claim; ambiguous means post-send.
          if (!result && interrupted) {
            let graceTimer
            result = await Promise.race([execution, new Promise(resolve => { graceTimer = setTimeout(() => resolve(null), 250); graceTimer.unref?.() })])
            clearTimeout(graceTimer)
          }
          if (!result) result = { success: false, ambiguous: true, do_not_retry: true, message: "兑换连接已中断，服务端是否执行未知，请先查兑换历史，不要重复提交" }
        } catch { result = { success: false, ambiguous: true, do_not_retry: true, message: "兑换处理意外结束，请先查兑换历史确认结果" } }
        finally { clearTimeout(timer); if (onAbort) ctrl.signal.removeEventListener("abort", onAbort); if (expired) ctrl.abort() }
        result = publicResult(result, args.code)
        if (result.success) result.host_refresh = notifyRefresh()
        try { journal.finish(hash, result, opaqueID) }
        catch { /* Keep the original durable pending claim: persistence failure must never permit a retry. */ }
        reply(200, result, cors)
      } finally { pending.delete(account) }
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
      const message = error?.uiMessage === true && typeof error.message === "string" ? error.message : "兑换页面服务异常，请重新打开页面"
      reply(status, { message }, cors)
    }
  }
  const server = createServer(handler)
  // `localhost` resolves to ::1 first on Windows. A panel/webview that does not fall back to
  // IPv4 then shows "拒绝连接" although the service is up. Serving the same handler on the IPv6
  // loopback keeps this loopback-only and makes both spellings work; if the stack has no IPv6
  // the secondary bind simply fails and IPv4 keeps serving.
  const server6 = createServer(handler)
  server.requestTimeout = 50_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 1000
  server6.requestTimeout = 50_000
  server6.headersTimeout = 10_000
  server6.keepAliveTimeout = 1000
  const interval = Number.isFinite(followerIntervalMs) && followerIntervalMs > 0
    ? Math.min(2_147_483_647, Math.max(1, followerIntervalMs)) : 1000
  const matches = r => r?.service === MARKER && r?.version === version && r?.storeIdentity === storeIdentity
  const probe = () => fetch(`http://127.0.0.1:${requestedPort}/health`, { signal: AbortSignal.timeout(2000) })
    .then(x => x.json()).catch(() => null)
  const listen = () => new Promise((resolve, reject) => {
    const cleanup = () => { server.off("error", failed); server.off("listening", listening) }
    const failed = error => { cleanup(); reject(error) }
    const listening = () => {
      cleanup()
      // Only a successful bind grants ownership; a matching health response never does.
      owned = true
      server.unref()
      const port = server.address()?.port
      // Best effort: no IPv6 stack (or ::1 taken by something else) must never break IPv4 service.
      try {
        server6.once("error", () => {})
        server6.listen(port, "::1", () => server6.unref())
      } catch { /* IPv4 alone is still a working service */ }
      resolve()
    }
    server.once("error", failed)
    try { server.listen(requestedPort, "127.0.0.1", listening) } catch (error) { failed(error) }
  })
  const close = () => {
    if (closing) return closing
    closed = true
    clearTimeout(watcher)
    closing = (async () => {
      // A pending listen can succeed after close starts. Drain it before closing the listener.
      await inflight
      if (owned) await new Promise(resolve => {
        try { server6.close(() => resolve()); server6.closeAllConnections?.() } catch { resolve() }
      })
      if (owned) await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() })
      owned = false
      deregister()
    })()
    return closing
  }
  self.close = close
  const watch = () => {
    if (closed || owned) return
    watcher = setTimeout(() => {
      if (closed || owned) return
      inflight = (async () => {
        try { await listen() }
        catch (error) {
          if (error.code !== "EADDRINUSE" || closed) return
          const current = await probe()
          // An unreadable/disappearing peer is inconclusive: retry bind, never infer ownership.
          // A positively identified different service/version/store ends this follower.
          if (!closed && (current === null || matches(current))) watch()
        }
      })()
    }, interval)
    watcher.unref()
  }
  let reused = false
  try { await listen() }
  catch (error) {
    if (error.code !== "EADDRINUSE") { deregister(); throw error }
    if (!matches(await probe())) { deregister(); throw new Error(`KeyRuo 兑换端口 ${requestedPort} 已被其他服务或版本占用，请配置 uiPort`) }
    reused = true
    watch()
  }
  // The registry and the caller must share one handle: retiring a predecessor and a caller's
  // close() have to act on the same state, or a reload can outlive the instance it replaced.
  return Object.assign(self, { port: reused ? requestedPort : server.address().port, reused })
}
