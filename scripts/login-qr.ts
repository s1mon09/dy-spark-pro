// 扫码登录抖音：打开创作者中心登录页，手机扫码确认后自动保存登录态并导出 Cookie。
//
// 用法：
//   bun scripts/login-qr.ts [账号名] [二维码页面端口]
//   账号名省略时自动取 .env 中第一个账号名，没有则用「默认账号」
//
// 产出：
//   .profile-<账号名>/             浏览器持久化配置（设备指纹）
//   data/cookies/<账号名>.json     登录 Cookie，src/main.ts 启动时自动读取并注入
import 'dotenv/config'
import { chromium } from 'playwright'
import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { loadAccountsConfig } from '../src/config'
import { normalizePlaywrightCookies } from '../src/cookie-format'
import { launchOptionsFromEnv } from '../src/browser'
import { withTimeoutFallback } from '../src/async'
import {
  RISK_IFRAME_SOURCE,
  RISK_TEXT_SOURCE,
  RISK_WIDGET_SOURCE,
  describeRiskSignals,
  shouldCaptureQr,
  type RiskSignals,
} from '../src/login-risk'

function resolveAccountName(): string {
  const fromArg = process.argv[2]?.trim()
  if (fromArg) return fromArg

  try {
    const loaded = loadAccountsConfig()
    const names = (loaded?.accounts ?? [])
      .map((account) => (typeof account.name === 'string' ? account.name.trim() : ''))
      .filter(Boolean)
    if (names.length > 0) {
      const first = names[0]!
      if (names.length > 1) {
        console.log(`未指定账号名，使用第一个账号「${first}」`)
        console.log(
          `如需登录其他账号：bun scripts/login-qr.ts "账号名"（已配置：${names.join('、')}）\n`,
        )
      }
      return first
    }
  } catch {
    // 配置写错时忽略，回退默认账号名；由 bun run doctor / bun run config 给出详细提示
  }

  return '默认账号'
}

const accountName = resolveAccountName()
const port = Number(process.argv[3] ?? process.env.QR_PORT ?? 8099)
const profileDir = `.profile-${accountName}`
const cookieFile = join('data', 'cookies', `${accountName}.json`)
const qrFile = join('data', 'qr', 'qr.png')

mkdirSync(join('data', 'cookies'), { recursive: true })
mkdirSync(join('data', 'qr'), { recursive: true })

console.log(`账号：${accountName}`)
console.log(`浏览器配置：${profileDir}`)
console.log(`Cookie 保存位置：${cookieFile}\n`)

if (!process.env.DISPLAY && process.platform === 'linux') {
  console.log('提示：Linux 服务器没有图形界面时，请改用 xvfb-run 启动：')
  console.log(`  xvfb-run -a bun scripts/login-qr.ts "${accountName}"\n`)
}

/**
 * 扫码页状态机：脚本主循环更新，页面通过 /status 轮询，用户能实时看到当前进度。
 * phase: starting | waiting | scanning | checking | risk | success | failed | timeout
 */
type LoginPhase =
  | 'starting'
  | 'waiting'
  | 'scanning'
  | 'checking'
  | 'risk'
  | 'success'
  | 'failed'
  | 'timeout'

interface LoginStatus {
  phase: LoginPhase
  message: string
  account: string
  updatedAt: number
  /** 二维码图片版本号：服务端每截到一张新图就 +1，前端据此刷新，避免定时盲目重载闪烁。 */
  qrVersion: number
}

const status: LoginStatus = {
  phase: 'starting',
  message: '正在打开抖音登录页…',
  account: accountName,
  updatedAt: Date.now(),
  qrVersion: 0,
}
const setStatus = (phase: LoginPhase, message: string) => {
  status.phase = phase
  status.message = message
  status.updatedAt = Date.now()
}

function lanPageUrls(): string[] {
  const urls: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}/`)
      }
    }
  }
  return urls
}

const pageHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>抖音扫码登录 · ${accountName}</title>
<style>
  :root { color-scheme: light dark; --bg:#f5f6f8; --card:#fff; --fg:#161823; --sub:#8a8d99;
    --line:#eceef2; --accent:#fe2c55; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; }
  @media (prefers-color-scheme: dark) { :root { --bg:#14151a; --card:#1e2028; --fg:#e8e9ed;
    --sub:#9296a3; --line:#2c2f3a; } }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; background:var(--bg); color:var(--fg);
    font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
    display:flex; align-items:center; justify-content:center; padding:20px; }
  .card { width:100%; max-width:400px; background:var(--card); border:1px solid var(--line);
    border-radius:20px; padding:26px 22px 22px; box-shadow:0 12px 40px rgba(0,0,0,.08);
    text-align:center; }
  .logo { width:44px;height:44px;border-radius:12px;background:var(--accent);color:#fff;
    display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700;
    margin:0 auto 12px; }
  h1 { font-size:19px; margin:0 0 4px; font-weight:600; }
  .acct { font-size:12px; color:var(--sub); margin-bottom:18px; }
  .qrbox { position:relative; display:inline-block; padding:10px; background:#fff;
    border-radius:14px; border:1px solid var(--line); line-height:0; }
  .qrbox img { width:260px; max-width:74vw; image-rendering:pixelated; border-radius:6px; }
  .qrbox.mask img { filter:blur(6px) grayscale(.6); opacity:.45; }
  .overlay { position:absolute; inset:10px; display:none; flex-direction:column; align-items:center;
    justify-content:center; gap:8px; text-align:center; padding:16px; line-height:1.5; }
  .qrbox.mask .overlay { display:flex; }
  .overlay .big { font-size:15px; font-weight:600; }
  .overlay .small { font-size:12px; color:#555; }
  .status { display:flex; align-items:center; justify-content:center; gap:8px; margin:18px 0 4px;
    font-size:14px; font-weight:500; }
  .dot { width:9px;height:9px;border-radius:50%;background:var(--warn);
    box-shadow:0 0 0 4px rgba(245,158,11,.15); animation:pulse 1.6s infinite; }
  .ok .dot { background:var(--ok); box-shadow:0 0 0 4px rgba(34,197,94,.15); animation:none; }
  .err .dot { background:var(--err); box-shadow:0 0 0 4px rgba(239,68,68,.15); animation:none; }
  @keyframes pulse { 50% { opacity:.45; } }
  .hint { font-size:12px; color:var(--sub); min-height:32px; line-height:1.5; margin-top:6px; }
  .steps { text-align:left; margin:18px 0 0; padding:14px 16px; border-radius:12px;
    background:var(--bg); font-size:12.5px; color:var(--sub); line-height:1.9; }
  .steps b { color:var(--fg); font-weight:600; }
  .steps .n { display:inline-flex; width:18px;height:18px;border-radius:50%;background:var(--accent);
    color:#fff;font-size:11px;align-items:center;justify-content:center;margin-right:6px; }
  .foot { font-size:11px; color:var(--sub); margin-top:14px; }
  /* 顶部：二维码新鲜度进度条，随截图版本重置，提示当前二维码有多新 */
  .fresh { height:3px; width:100%; background:var(--line); border-radius:3px; overflow:hidden;
    margin:-6px 0 16px; }
  .fresh i { display:block; height:100%; width:0; background:linear-gradient(90deg,var(--accent),#ff8aa8);
    border-radius:3px; transition:width .5s linear; }
  .badge { display:inline-flex; align-items:center; gap:6px; padding:5px 12px; border-radius:999px;
    background:rgba(254,44,85,.08); color:var(--accent); font-size:12px; font-weight:600; margin-bottom:10px; }
  .badge .ic { font-size:13px; }
  @media (max-width:380px) {
    .card { padding:22px 16px 18px; border-radius:16px; }
    .qrbox img { width:220px; }
    .steps { padding:12px; font-size:12px; }
  }
  @media (max-height:700px) {
    .steps { display:none; }
    .card { padding:18px; }
  }
</style></head>
<body>
<div class="card" id="card">
  <div class="fresh" title="二维码新鲜度"><i id="freshBar"></i></div>
  <div class="logo">抖</div>
  <h1>抖音扫码登录</h1>
  <div class="acct">账号：${accountName}</div>
  <div class="qrbox" id="qrbox">
    <img id="qr" src="/qr.png" alt="登录二维码">
    <div class="overlay" id="overlay">
      <div class="big" id="ovBig"></div>
      <div class="small" id="ovSmall"></div>
    </div>
  </div>
  <div class="status" id="statusRow"><span class="dot"></span><span id="msg">正在初始化…</span></div>
  <div class="badge" id="qrfresh"><span class="ic">🔄</span><span id="qrfreshTxt">二维码准备中</span></div>
  <div class="hint" id="hint">请在手机上完成确认</div>
  <div class="steps">
    <div><span class="n">1</span><b>打开抖音 App</b>，点击右上角「＋」→「扫一扫」</div>
    <div><span class="n">2</span><b>扫描上方二维码</b>（每 25 秒自动刷新）</div>
    <div><span class="n">3</span>在手机上点<b>「确认登录」</b>，本页会自动更新状态</div>
  </div>
  <div class="foot" id="foot">状态实时同步 · 无需手动刷新本页</div>
</div>
<script>
(function () {
  var card=document.getElementById('card'), qrbox=document.getElementById('qrbox'),
      qr=document.getElementById('qr'), msg=document.getElementById('msg'),
      hint=document.getElementById('hint'), statusRow=document.getElementById('statusRow'),
      ovBig=document.getElementById('ovBig'), ovSmall=document.getElementById('ovSmall'),
      foot=document.getElementById('foot'), freshBar=document.getElementById('freshBar'),
      qrfresh=document.getElementById('qrfresh'), qrfreshTxt=document.getElementById('qrfreshTxt');
  var lastPhase='', lastQrVersion=-1, qrLoading=false, statusQrVersion=0, start=Date.now(),
      qrShownAt=Date.now(), QR_LIFETIME=25000;
  var COPY={
    starting:['正在准备二维码…','马上就好，请稍候',''],
    waiting:['等待扫码','请用抖音 App 扫一扫上方二维码','waiting'],
    scanning:['已扫描，请在手机确认','手机上点「确认登录」后自动继续','waiting'],
    checking:['正在校验登录态…','即将完成，请勿关闭页面',''],
    risk:['检测到安全验证','当前网络触发抖音风控，脚本已停止','risk'],
    success:['登录成功','Cookie 已保存，可关闭本页回到终端','ok'],
    failed:['登录校验未通过','请改用本地 Cookie 导入方式','err'],
    timeout:['等待超时','请回到终端重新运行获取新二维码','err']
  };
  function tick(){ return Math.floor((Date.now()-start)/1000); }
  function isFinal(p){ return p==='success'||p==='timeout'||p==='failed'||p==='risk'; }
  function apply(s){
    var c=COPY[s.phase]||COPY.starting;
    if(s.phase!==lastPhase){
      statusRow.className='status'+(c[2]==='ok'?' ok':c[2]==='err'?' err':'');
      qrbox.className='qrbox'+(c[2]==='risk'||c[2]==='err'?' mask':'');
      msg.textContent=c[0]; hint.textContent=c[1];
      ovBig.textContent=c[0]; ovSmall.textContent=c[1];
      lastPhase=s.phase;
    }
    foot.textContent='状态实时同步 · 已等待 '+tick()+' 秒';
    if(s.message && s.message!==c[0]) hint.textContent=s.message;
  }
  // 二维码新鲜度：距上次换图越久，进度条越满；超过有效期提示即将自动刷新。
  function renderFresh(){
    if(isFinal(lastPhase)){
      freshBar.style.width='100%';
      qrfresh.style.display='none';
      return;
    }
    var age=Date.now()-qrShownAt;
    var pct=Math.min(100, Math.round(age/QR_LIFETIME*100));
    freshBar.style.width=pct+'%';
    var left=Math.max(0, Math.ceil((QR_LIFETIME-age)/1000));
    qrfreshTxt.textContent = left>0 ? ('二维码 '+left+' 秒后刷新') : '正在获取新二维码…';
  }
  // 仅在服务端截图版本号变化时刷新：先用离屏 Image 预加载完成，再替换 src，
  // 避免每 3 秒盲目重载导致二维码闪烁或短暂破图。
  function loadQr(){
    if(qrLoading) return;
    qrLoading=true;
    var pre=new Image();
    pre.onload=function(){
      qr.src=pre.src; lastQrVersion=statusQrVersion; qrShownAt=Date.now(); qrLoading=false;
      renderFresh();
    };
    pre.onerror=function(){ qrLoading=false; };
    pre.src='/qr.png?v='+statusQrVersion+'&t='+Date.now();
  }
  function poll(){
    fetch('/status',{cache:'no-store'}).then(function(r){return r.json();}).then(function(s){
      apply(s);
      statusQrVersion=s.qrVersion||0;
      if(!isFinal(s.phase) && statusQrVersion!==lastQrVersion) loadQr();
    }).catch(function(){});
  }
  loadQr(); poll();
  var timer=setInterval(function(){
    poll();
    if(lastPhase && isFinal(lastPhase)) clearInterval(timer);
  },1500);
  var freshTimer=setInterval(function(){
    renderFresh();
    if(lastPhase && isFinal(lastPhase)) clearInterval(freshTimer);
  },500);
})();
</script>
</body></html>`

let qrServer: Server | undefined
if (port > 0) {
  qrServer = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (pathname === '/qr.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
      try {
        res.end(readFileSync(qrFile))
      } catch {
        res.end()
      }
      return
    }
    if (pathname === '/status') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify(status))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(pageHtml)
  })

  try {
    await new Promise<void>((resolve, reject) => {
      qrServer!.once('error', reject)
      qrServer!.listen(port, '0.0.0.0', () => resolve())
    })
    const urls = lanPageUrls()
    console.log('📱 手机扫码页面已启动（同局域网任选一个地址）：')
    for (const url of urls.length > 0 ? urls : [`http://127.0.0.1:${port}/`]) {
      console.log(`   ${url}`)
    }
    console.log('')
  } catch (error) {
    console.warn(`二维码页面启动失败（端口 ${port} 可能已被占用）：${(error as Error).message}\n`)
    qrServer = undefined
  }
}

// 扫码必须在有头窗口里渲染二维码，因此强制有头；通道/反自动化参数与运行时共享同一套策略。
// 无图形界面时仍需 xvfb-run（脚本开头已提示），auto 模式在这里不改变"强制有头"的语义。
const loginLaunch = launchOptionsFromEnv({ forceHeaded: true, windowSize: '1280,900' })
const ctx = await chromium.launchPersistentContext(profileDir, {
  ...loginLaunch,
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 3,
})
const page = ctx.pages()[0] || (await ctx.newPage())

let pageClosed = false
process.on('SIGINT', () => {
  console.log('\n已取消扫码登录')
  pageClosed = true
  void ctx.close().catch(() => {})
  qrServer?.close()
})

const clickLogin = () =>
  withTimeoutFallback(
    page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('button,div,span,a'))
      const target = els.find((el) =>
        /^(登录|登录抖音|立即登录)$/.test((el.textContent || '').trim()),
      )
      if (target) {
        ;(target as HTMLElement).click()
        return true
      }
      return false
    }),
    5000,
    false,
  )

const hasQrCandidate = () =>
  withTimeoutFallback(
    page.evaluate(() => {
      const all = Array.from(
        document.querySelectorAll('canvas, img, [class*="qr"], [class*="Qr"], [class*="QR"]'),
      )
      return all.some((el) => {
        const rect = (el as HTMLElement).getBoundingClientRect()
        return (
          rect.width >= 80 &&
          rect.width <= 420 &&
          rect.top >= 0 &&
          rect.left >= 0 &&
          Math.abs(rect.width - rect.height) <= Math.max(8, rect.width * 0.12)
        )
      })
    }),
    4000,
    false,
  )

/**
 * 风控/验证码页双信号识别：DOM 侧看验证码 iframe 与危险文案，视觉侧看验证组件容器。
 * 命中即返回可读原因，供主循环立即停止空转——机房 IP 触发的验证页不是二维码，继续截图无意义。
 * evaluate 只采集信号，判定与文案交给可单测的 describeRiskSignals。
 */
const detectRiskPage = (): Promise<string | null> =>
  withTimeoutFallback(
    page
      .evaluate(
        (sources): RiskSignals => {
          const re = new RegExp(sources.text, 'i')
          const iframeRe = new RegExp(sources.iframe, 'i')
          const widgetRe = new RegExp(sources.widget, 'i')
          const body = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400)
          const iframeHit = Array.from(document.querySelectorAll('iframe')).some((f) =>
            iframeRe.test((f as HTMLIFrameElement).src || ''),
          )
          const widgetHit = Array.from(document.querySelectorAll('[id],[class]')).some((el) => {
            const v =
              `${el.id} ${typeof el.className === 'string' ? el.className : ''}`.toLowerCase()
            return widgetRe.test(v)
          })
          return { textMatch: body.match(re)?.[0] ?? null, iframeHit, widgetHit }
        },
        { text: RISK_TEXT_SOURCE, iframe: RISK_IFRAME_SOURCE, widget: RISK_WIDGET_SOURCE },
      )
      .then(describeRiskSignals),
    4000,
    null,
  )

/** 定位二维码元素（canvas / class 含 qr 优先），用页面级 clip 截取高清图。 */
async function captureQr(): Promise<string> {
  const cand = await withTimeoutFallback(
    page.evaluate(() => {
      const all = Array.from(
        document.querySelectorAll('canvas, img, [class*="qr"], [class*="Qr"], [class*="QR"]'),
      )
      let best: { x: number; y: number; w: number; h: number; desc: string } | null = null
      let bestScore = -99

      for (const el of all) {
        const rect = (el as HTMLElement).getBoundingClientRect()
        if (rect.width < 80 || rect.width > 420 || rect.top < 0 || rect.left < 0) continue
        if (Math.abs(rect.width - rect.height) > Math.max(8, rect.width * 0.12)) continue

        const cls = (el.getAttribute('class') || '').toLowerCase()
        const src = ((el as HTMLImageElement).src || '').slice(0, 40)
        let score = 0
        if (el.tagName.toLowerCase() === 'canvas') score += 6
        if (/qr/.test(cls)) score += 6
        if (/base64|data:image/.test(src)) score += 3
        if (/head|logo|avatar|cover|ball|decor|banner|bg/i.test(cls)) score -= 8

        if (score > bestScore) {
          bestScore = score
          best = {
            x: rect.left,
            y: rect.top,
            w: rect.width,
            h: rect.height,
            desc: `${el.tagName.toLowerCase()}|${cls.slice(0, 20)}|${Math.round(rect.width)}`,
          }
        }
      }
      return best
    }),
    8000,
    null,
  )

  if (cand && cand.w >= 80) {
    await withTimeoutFallback(
      page.screenshot({
        path: qrFile,
        clip: { x: Math.max(0, cand.x), y: Math.max(0, cand.y), width: cand.w, height: cand.h },
      }),
      10000,
      undefined,
    )
    return `裁剪 ${Math.round(cand.w)}px ${cand.desc}`
  }

  await withTimeoutFallback(page.screenshot({ path: qrFile }), 10000, undefined)
  return '整页'
}

console.log('正在打开抖音登录页…')
await page
  .goto('https://creator.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 120000 })
  .catch(() => {})
await page.waitForTimeout(2500)

// 二维码弹窗可能自动出现，也可能需要点「登录」；最多等 40 秒直至出现二维码元素。
let qrShown = false
for (let k = 0; k < 26; k += 1) {
  if (pageClosed) break
  if (await hasQrCandidate()) {
    qrShown = true
    break
  }
  await clickLogin()
  await page.waitForTimeout(1500)
}
if (qrShown) {
  setStatus('waiting', '请用抖音 App 扫码，并在手机上点「确认登录」')
  console.log('二维码已出现，请用抖音 App 扫码并在手机上确认登录\n')
} else {
  setStatus('starting', '暂未检测到二维码，正在尝试刷新页面…')
  console.log('暂未检测到二维码，继续尝试刷新页面…\n')
}

const MAX_LOGIN_ROUNDS = 900
// 二维码约 25 秒才失效，每轮（2.5 秒）截图无意义；节流到约每 8 秒一次。
const QR_CAPTURE_INTERVAL = 8000
let logged = false
let riskAborted = false
let lastCheck = 0
let lastCaptureAt = 0
// 上一次落盘二维码图片的摘要：内容未变（仍是同一张二维码）就不递增版本，
// 避免前端每 8 秒无意义地重载同一张图并重置倒计时。
let lastQrDigest = ''

for (let i = 0; i < MAX_LOGIN_ROUNDS && !pageClosed; i += 1) {
  // 风控探测与 Cookie 检查互不依赖，并行发出，缩短每轮空转时间；
  // 两者都是探测型调用，失败用兜底值，不中断循环。
  const [risk, isLogged] = await Promise.all([
    detectRiskPage(),
    // 登录 Cookie 是 httpOnly，document.cookie 读不到，必须从浏览器 Cookie 存储里检查。
    withTimeoutFallback(
      ctx.cookies().then((cookies) => cookies.some((c) => c.name === 'sessionid' && c.value)),
      6000,
      false,
    ),
  ])
  if (risk) {
    riskAborted = true
    setStatus('risk', `检测到安全验证（${risk}）：机房 IP 触发风控，脚本已停止`)
    console.log(`\n⛔ 检测到风控验证页（${risk}）：当前网络多为机房 IP，抖音要求二次安全验证。`)
    console.log('   自动脚本无法也不应绕过此验证。请改用本地登录态导入：')
    console.log('   1) 在你本地浏览器登录抖音，用 Cookie-Editor 导出 JSON')
    console.log(`   2) bun scripts/import-cookie.ts "${accountName}" <导出的JSON文件>`)
    console.log('   3) bun scripts/verify-accounts.ts 确认登录态有效\n')
    break
  }
  if (isLogged) {
    logged = true
    setStatus('checking', '已检测到扫码成功，正在校验登录态…')
    break
  }

  if (shouldCaptureQr(Date.now(), lastCaptureAt, QR_CAPTURE_INTERVAL)) {
    await captureQr()
    lastCaptureAt = Date.now()
    // 只有图片内容真的变化（抖音换了新二维码）才递增版本号通知前端刷新，
    // 同一张二维码重复截图不再触发前端重载与倒计时重置。
    try {
      const digest = createHash('sha1').update(readFileSync(qrFile)).digest('hex')
      if (digest !== lastQrDigest) {
        lastQrDigest = digest
        status.qrVersion += 1
      }
    } catch {
      // 图片尚未落盘或读取失败：跳过本次版本更新，下个节流周期再试。
    }
  }

  if (Date.now() - lastCheck > 20000) {
    const text = await withTimeoutFallback(
      page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200)),
      4000,
      '',
    )

    if (/已失效|已过期|点击刷新|重新获取/.test(text)) {
      const refreshed = await withTimeoutFallback(
        page.evaluate(() => {
          const els = Array.from(document.querySelectorAll('button,div,span,a,p'))
          const target = els.find((el) =>
            /^(刷新|点击刷新|刷新二维码|重新获取)$/.test((el.textContent || '').trim()),
          )
          if (target) {
            ;(target as HTMLElement).click()
            return true
          }
          return false
        }),
        4000,
        false,
      )

      if (!refreshed) {
        await page
          .goto('https://creator.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 90000 })
          .catch(() => {})
        await page.waitForTimeout(3000)
        await clickLogin()
        await page.waitForTimeout(3000)
      }
    }
    lastCheck = Date.now()
  }

  await page.waitForTimeout(2500)
}

if (logged) {
  // 抖音登录 Cookie 是 session cookie，不随 profile 持久化，登录成功立即导出。
  // 字段映射复用共享规范化函数，与本地 Cookie 导入路径保持一致。
  const exported = normalizePlaywrightCookies(await ctx.cookies())

  // 自检前置：私信页渲染成功、且未命中风控/失效文案，才落盘，避免留下无效登录态。
  await page
    .goto('https://creator.douyin.com/creator-micro/data/following/chat', {
      waitUntil: 'domcontentloaded',
      timeout: 120000,
    })
    .catch(() => {})
  await withTimeoutFallback(
    page
      .locator('.conversationConversationItemwrapper')
      .first()
      .waitFor({ state: 'visible', timeout: 45000 })
      .catch(() => {}),
    50000,
    undefined,
  )
  const check = await withTimeoutFallback(
    page.evaluate(() => ({
      title: document.title,
      rows: document.querySelectorAll('.conversationConversationItemwrapper').length,
      body: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
    })),
    10000,
    { title: '', rows: 0, body: '' },
  )
  const riskOnCheck = await detectRiskPage()
  const invalidOnCheck = /重新登录|登录已失效|页面暂时无法打开/.test(check.body)
  console.log(`\n创作者中心私信页自检：标题「${check.title}」，会话列表 ${check.rows} 条`)

  if (riskOnCheck || invalidOnCheck) {
    setStatus(
      'failed',
      `登录态校验未通过（${riskOnCheck ?? '登录态失效'}），请改用本地 Cookie 导入`,
    )
    console.log(`⛔ 自检未通过（${riskOnCheck ?? '登录态失效'}），已放弃保存 Cookie。`)
    console.log(
      '   请改用本地登录态导入：bun scripts/import-cookie.ts "' + accountName + '" <cookie.json>',
    )
    process.exitCode = 1
  } else {
    if (check.rows === 0) {
      console.log(
        '⚠ 未渲染出会话列表：可能设备尚未被信任或页面加载较慢，可稍后用 bun run verify 复查',
      )
    }
    writeFileSync(cookieFile, JSON.stringify(exported, null, 2), { encoding: 'utf8', mode: 0o600 })
    setStatus('success', '登录成功，Cookie 已保存，可关闭本页')
    console.log('\n✅ 登录成功')
    console.log(`   已保存 ${exported.length} 条 Cookie：${cookieFile}`)
    console.log('\n下一步：')
    console.log(
      '   1. 如果还没配置账号，把账号名加入 accounts.json（或 .env 的 DOUYIN_ACCOUNTS），例如：',
    )
    console.log(`      ["${accountName}"]`)
    console.log(
      '      （只写账号名默认自动续火；完整字段示例见 accounts.example.json，或运行 bun run setup）',
    )
    console.log('   2. 运行 bun run doctor 检查环境与登录态')
    console.log('   3. 运行 bun start 开始续火')
  }
} else if (!pageClosed && !riskAborted) {
  setStatus('timeout', '等待扫码超时，请重新运行命令获取新的二维码')
  console.log('\n⏱ 等待扫码超时，请重新运行命令获取新的二维码')
  process.exitCode = 1
}

await ctx.close().catch(() => {})
qrServer?.close()
if (!pageClosed) {
  console.log('\n结束')
}
