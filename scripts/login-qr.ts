// 抖音扫码登录：支持单账号、多账号（逗号分隔）与 --all 依次登录。
// 用法：
//   bun scripts/login-qr.ts [账号名 ...] [端口] [--all] [--timeout=秒]
// 产出：
//   .profile-<账号名>/             浏览器持久化配置（设备指纹）
//   data/cookies/<账号名>.json     登录 Cookie，src/main.ts 启动时自动读取并注入
//   data/account-meta.json         记录登录后的抖音昵称，方便核对是否扫错号
import 'dotenv/config'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { loadAccountsConfig } from '../src/config'
import { readAccountMeta, saveAccountMeta } from '../src/account-status'

interface LoginOptions {
  accounts: string[]
  port: number
  timeoutSeconds: number
}

function configuredAccountNames(): string[] {
  try {
    return (loadAccountsConfig()?.accounts ?? [])
      .map((account) => (typeof account.name === 'string' ? account.name.trim() : ''))
      .filter(Boolean)
  } catch {
    return []
  }
}

function parseLoginArgs(): LoginOptions {
  const configured = configuredAccountNames()
  const names: string[] = []
  let loginAll = false
  let port = Number(process.env.QR_PORT ?? 8099)
  let timeoutSeconds = Number(process.env.QR_TIMEOUT ?? 600)
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    timeoutSeconds = 600
  }

  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    const arg = (args[index] ?? '').trim()
    if (!arg) {
      continue
    }
    if (arg === '--all' || arg === '-a') {
      loginAll = true
      continue
    }
    if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length))
      if (Number.isInteger(parsed) && parsed > 0) {
        port = parsed
      }
      continue
    }
    if (arg === '--timeout' || arg === '-t') {
      const next = args[index + 1]
      const parsed = Number(next)
      if (next && Number.isFinite(parsed) && parsed > 0) {
        timeoutSeconds = parsed
        index += 1
      }
      continue
    }
    if (arg.startsWith('--timeout=')) {
      const parsed = Number(arg.slice('--timeout='.length))
      if (Number.isFinite(parsed) && parsed > 0) {
        timeoutSeconds = parsed
      }
      continue
    }
    if (/^\d+$/.test(arg)) {
      port = Number(arg)
      continue
    }
    for (const name of arg.split(/[,，]/)) {
      const trimmed = name.trim()
      if (trimmed) {
        names.push(trimmed)
      }
    }
  }

  let accounts: string[]
  if (loginAll) {
    accounts = configured.length > 0 ? configured : ['默认账号']
  } else if (names.length > 0) {
    accounts = [...new Set(names)]
  } else if (configured.length > 0) {
    accounts = [configured[0]!]
    if (configured.length > 1) {
      console.log(`未指定账号名，本次登录第一个账号「${configured[0]}」`)
      console.log(
        `登录其他账号：bun scripts/login-qr.ts "账号名"；依次登录全部：bun scripts/login-qr.ts --all\n`,
      )
    }
  } else {
    accounts = ['默认账号']
  }

  return { accounts: [...new Set(accounts)], port, timeoutSeconds }
}

/**
 * 把底层错误翻译成用户能看懂的排查建议。
 */
function explainLoginError(error: Error): string {
  const message = error.message.split('\n')[0] ?? error.message
  if (/Executable doesn't exist|playwright install|browserType\.launch/i.test(error.message)) {
    return `${message}。请先安装浏览器：bunx playwright install chromium`
  }
  if (
    /ProcessSingleton|SingletonLock|profile is already in use|already in use/i.test(error.message)
  ) {
    return `${message}。浏览器配置目录可能被占用，请关闭残留的 Chromium 进程后重试`
  }
  if (/Target page, context or browser has been closed/i.test(error.message)) {
    return `${message}。浏览器窗口被关闭或崩溃，请重新运行登录`
  }
  if (
    /net::ERR_|ECONNREFUSED|ETIMEDOUT|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/i.test(error.message)
  ) {
    return `${message}。网络连接失败：请检查网络/代理；云服务器或 AI 工具所在 IP 容易触发抖音风控，建议在本机或住宅网络完成扫码`
  }
  return message
}

type LoginStatus = 'preparing' | 'waiting' | 'success' | 'error' | 'done'

interface LoginPageState {
  accountName: string
  index: number
  total: number
  status: LoginStatus
  message: string
}

const options = parseLoginArgs()
const qrFile = join('data', 'qr', 'qr.png')
mkdirSync(join('data', 'cookies'), { recursive: true })
mkdirSync(join('data', 'qr'), { recursive: true })

let pageState: LoginPageState = {
  accountName: options.accounts[0] ?? '默认账号',
  index: 1,
  total: options.accounts.length,
  status: 'preparing',
  message: '正在准备登录页…',
}

if (options.accounts.length > 1) {
  console.log(`将依次登录 ${options.accounts.length} 个账号：${options.accounts.join('、')}`)
}

const pageHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>扫码登录 · dy-spark-pro</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 24px 16px;
    background: radial-gradient(900px 500px at 20% -10%, #341425 0%, #12121a 50%, #0a0a0f 100%);
    color: #f0f0f7; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  .card {
    width: 100%; max-width: 430px; padding: 26px 22px 22px; text-align: center;
    background: rgba(255,255,255,.055); border: 1px solid rgba(255,255,255,.1);
    border-radius: 22px; box-shadow: 0 24px 70px rgba(0,0,0,.45); backdrop-filter: blur(10px);
  }
  .brand { font-size: 13px; letter-spacing: 1px; color: #ff86a8; font-weight: 600; margin-bottom: 10px; }
  h1 { font-size: 20px; margin: 0 0 6px; font-weight: 600; }
  .account { font-size: 15px; color: #fff; margin-top: 4px; font-weight: 500; }
  .progress { font-size: 12px; color: #9a9ab5; margin-top: 4px; min-height: 16px; }
  .pill {
    display: inline-flex; align-items: center; justify-content: center; margin: 14px 0 16px;
    padding: 5px 12px; border-radius: 999px; font-size: 12px;
    background: rgba(255,255,255,.08); color: #c9c9df;
  }
  .pill.waiting { background: rgba(90,170,255,.15); color: #7cb9ff; }
  .pill.success, .pill.done { background: rgba(80,220,140,.15); color: #66dfa0; }
  .pill.error { background: rgba(255,92,138,.16); color: #ff8aab; }
  .qr-box {
    width: min(300px, 86vw); aspect-ratio: 1; margin: 0 auto; padding: 12px;
    background: #fff; border-radius: 18px; display: flex; align-items: center; justify-content: center;
  }
  .qr-box img { width: 100%; height: 100%; object-fit: contain; image-rendering: pixelated; border-radius: 10px; }
  .qr-box.hidden, .done-box.hidden { display: none; }
  .done-box { padding: 22px 6px 8px; }
  .done-icon { font-size: 46px; line-height: 1; }
  .message { margin-top: 14px; font-size: 14px; color: #d6d6e8; min-height: 20px; }
  .steps {
    margin: 18px auto 0; padding: 14px 16px 14px 32px; text-align: left;
    background: rgba(0,0,0,.22); border-radius: 14px;
    font-size: 13px; color: #a9a9c2; line-height: 1.9;
  }
  .steps b { color: #ffd0dd; font-weight: 500; }
  .hint { margin-top: 14px; font-size: 12px; color: #77778f; line-height: 1.6; }
</style>
</head>
<body>
<main class="card">
  <div class="brand">🔥 dy-spark-pro</div>
  <h1 id="heading">正在准备登录</h1>
  <div class="account" id="account">—</div>
  <div class="progress" id="progress"></div>
  <div class="pill preparing" id="pill"><span id="pillText">准备中</span></div>
  <div class="qr-box" id="qrBox"><img id="qrImg" src="/qr.png" alt="抖音登录二维码"></div>
  <div class="done-box hidden" id="doneBox"><div class="done-icon" id="doneIcon">✅</div></div>
  <div class="message" id="message">正在打开抖音登录页…</div>
  <ol class="steps">
    <li>打开手机 <b>抖音 App</b>，点击首页的「扫一扫」</li>
    <li>扫描上方二维码（电脑端可放大或截图）</li>
    <li>在手机上点击 <b>确认登录</b>，本页会自动提示成功</li>
  </ol>
  <div class="hint">二维码会自动刷新 · 扫码后请停留在本页等待结果</div>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id) }
  var lastQr = 0
  var meta = {
    preparing: { heading: '正在准备登录', pill: '准备中', pillClass: 'preparing' },
    waiting: { heading: '请扫码登录', pill: '等待扫码', pillClass: 'waiting' },
    success: { heading: '登录成功', pill: '已完成', pillClass: 'success' },
    error: { heading: '登录未完成', pill: '需处理', pillClass: 'error' },
    done: { heading: '全部完成', pill: '完成', pillClass: 'done' }
  }
  async function refresh() {
    try {
      var res = await fetch('/api/status', { cache: 'no-store' })
      var state = await res.json()
      $('account').textContent = state.accountName || '—'
      $('progress').textContent = state.total > 1 ? ('第 ' + state.index + ' / ' + state.total + ' 个账号') : ''
      var info = meta[state.status] || meta.preparing
      $('heading').textContent = info.heading
      $('pill').className = 'pill ' + info.pillClass
      $('pillText').textContent = info.pill
      $('message').textContent = state.message || ''
      var showQr = state.status === 'waiting' || state.status === 'preparing'
      var showDone = state.status === 'success' || state.status === 'done' || state.status === 'error'
      $('qrBox').classList.toggle('hidden', !showQr)
      $('doneBox').classList.toggle('hidden', !showDone)
      if (showDone) {
        $('doneIcon').textContent = state.status === 'error' ? '⚠️' : state.status === 'done' ? '🎉' : '✅'
      }
      if (showQr && Date.now() - lastQr > 1800) {
        lastQr = Date.now()
        $('qrImg').src = '/qr.png?t=' + lastQr
      }
    } catch (err) {
      $('message').textContent = '页面已结束或连接已断开，可关闭本页'
    }
  }
  refresh()
  setInterval(refresh, 1000)
})()
</script>
</body>
</html>`

function lanPageUrls(port: number): string[] {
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

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const pathname = (req.url ?? '/').split('?')[0]
  if (pathname === '/api/status') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(JSON.stringify(pageState))
    return
  }
  if (pathname === '/qr.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
    try {
      res.end(readFileSync(qrFile))
    } catch {
      res.end()
    }
    return
  }
  if (pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(pageHtml)
    return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('not found')
}

async function startQrServer(basePort: number): Promise<{ server: Server; port: number } | null> {
  if (basePort <= 0) {
    return null
  }

  for (let offset = 0; offset <= 10; offset += 1) {
    const candidate = basePort + offset
    const server = createServer(handleRequest)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(candidate, '0.0.0.0', () => resolve())
      })
      return { server, port: candidate }
    } catch (error) {
      server.close()
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EADDRINUSE') {
        console.warn(`二维码页面启动失败：${(error as Error).message}`)
        return null
      }
    }
  }

  console.warn(`端口 ${basePort} 起的 11 个端口都被占用，二维码网页未启动`)
  return null
}

let qrServer: Server | undefined
let cancelled = false
let activeContext: BrowserContext | undefined

process.on('SIGINT', () => {
  if (cancelled) {
    return
  }
  cancelled = true
  console.log('\n已取消扫码登录')
  void activeContext?.close().catch(() => {})
  qrServer?.close()
})

const serverInfo = await startQrServer(options.port)
if (serverInfo) {
  qrServer = serverInfo.server
  if (serverInfo.port !== options.port) {
    console.log(`端口 ${options.port} 被占用，二维码页面已改用 ${serverInfo.port}`)
  }
  const urls = lanPageUrls(serverInfo.port)
  console.log('📱 手机扫码页面已启动（同局域网任选一个地址）：')
  for (const url of urls.length > 0 ? urls : [`http://127.0.0.1:${serverInfo.port}/`]) {
    console.log(`   ${url}`)
  }
  console.log('')
} else {
  console.warn('未启动二维码网页，可稍后查看 data/qr/qr.png 手动扫码\n')
}

const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ])

const clickLogin = (page: Page) =>
  withTimeout(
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

const hasQrCandidate = (page: Page) =>
  withTimeout(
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

/** 定位二维码元素（canvas / class 含 qr 优先），用页面级 clip 截取高清图。 */
async function captureQr(page: Page): Promise<string> {
  const cand = await withTimeout(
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
    await withTimeout(
      page.screenshot({
        path: qrFile,
        clip: { x: Math.max(0, cand.x), y: Math.max(0, cand.y), width: cand.w, height: cand.h },
      }),
      10000,
      undefined,
    )
    return `裁剪 ${Math.round(cand.w)}px ${cand.desc}`
  }

  await withTimeout(page.screenshot({ path: qrFile }), 10000, undefined)
  return '整页'
}

/** 登录成功后读取当前抖音昵称，用于提示是否扫错账号。 */
async function detectNickname(page: Page): Promise<string | undefined> {
  try {
    await page.goto('https://www.douyin.com/user/self', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    await page
      .locator('[data-e2e="user-info"] h1, [data-e2e="login-button"]')
      .first()
      .waitFor({ state: 'visible', timeout: 15000 })
      .catch(() => {})
    await page.waitForTimeout(1200)

    const info = await page.evaluate(() => {
      const pick = (selector: string) =>
        (document.querySelector(selector) as HTMLElement | null)?.innerText?.trim() || ''
      return {
        nickname: pick('[data-e2e="user-info"] h1') || pick('h1'),
        loginBtn: !!document.querySelector('[data-e2e="login-button"]'),
      }
    })

    if (info.loginBtn || !info.nickname) {
      return undefined
    }
    return info.nickname.slice(0, 60)
  } catch {
    return undefined
  }
}

function reportNickname(accountName: string, nickname: string | undefined): void {
  const previous = readAccountMeta(accountName)
  const meta = saveAccountMeta(accountName, nickname ? { nickname } : {})

  if (!nickname) {
    console.log('当前登录昵称：未识别（可稍后运行 bun run whoami 查看）')
    return
  }

  console.log(`当前登录昵称：${nickname}`)
  if (previous?.nickname && previous.nickname !== nickname) {
    console.log(
      `⚠ 本次登录昵称与上次不一致（上次：${previous.nickname}，本次：${nickname}），请确认是否扫错账号！`,
    )
  } else if (nickname !== accountName) {
    console.log(
      `提示：账号名「${accountName}」与抖音昵称「${nickname}」不同（使用自定义别名可忽略）`,
    )
  } else {
    console.log('✅ 账号名与抖音昵称一致')
  }

  if (meta.updatedAt) {
    console.log(`昵称已记录到 data/account-meta.json（${meta.updatedAt}）`)
  }
}

let failed = false
const failedAccounts: string[] = []
const configuredNames = new Set(configuredAccountNames())

for (let index = 0; index < options.accounts.length; index += 1) {
  if (cancelled) {
    break
  }

  const accountName = options.accounts[index]!
  const total = options.accounts.length
  const profileDir = `.profile-${accountName}`
  const cookieFile = join('data', 'cookies', `${accountName}.json`)

  console.log(`\n=== ${total > 1 ? `[${index + 1}/${total}] ` : ''}账号：${accountName} ===`)
  console.log(`浏览器配置：${profileDir}`)
  console.log(`Cookie 保存位置：${cookieFile}`)

  pageState = {
    accountName,
    index: index + 1,
    total,
    status: 'preparing',
    message: '正在打开抖音登录页…',
  }
  rmSync(qrFile, { force: true })

  if (!process.env.DISPLAY && process.platform === 'linux') {
    console.log('提示：Linux 服务器没有图形界面时，请改用 xvfb-run 启动')
  }

  let ctx: BrowserContext | undefined
  try {
    ctx = await chromium.launchPersistentContext(profileDir, {
      headless: false,
      channel: 'chromium' as const,
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 3,
      args: ['--disable-blink-features=AutomationControlled', '--window-size=1280,900'],
    })
    activeContext = ctx
    const page = ctx.pages()[0] || (await ctx.newPage())

    console.log('正在打开抖音登录页…')
    const navError = await page
      .goto('https://creator.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 120000 })
      .then(() => undefined)
      .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
    if (navError) {
      console.log(`打开登录页失败：${explainLoginError(navError)}`)
    }
    await page.waitForTimeout(2500)

    // 二维码弹窗可能自动出现，也可能需要点「登录」；最多等 40 秒直至出现二维码元素。
    let qrShown = false
    for (let attempt = 0; attempt < 26; attempt += 1) {
      if (cancelled) {
        break
      }
      if (await hasQrCandidate(page)) {
        qrShown = true
        break
      }
      await clickLogin(page)
      await page.waitForTimeout(1500)
    }

    if (!cancelled) {
      if (qrShown) {
        pageState = {
          accountName,
          index: index + 1,
          total,
          status: 'waiting',
          message: '二维码已就绪，请用抖音 App 扫码并在手机上确认登录',
        }
        console.log('二维码已出现，请用抖音 App 扫码并在手机上确认登录\n')
      } else {
        const pageInfo = await withTimeout(
          page.evaluate(() => ({
            url: location.href,
            title: document.title,
            text: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
          })),
          5000,
          { url: page.url(), title: '', text: '' },
        )
        const riskHint = /验证码|访问频繁|环境异常|安全验证|滑块|操作频繁/.test(pageInfo.text)
          ? '页面出现风控/验证提示，请换用本机或住宅网络重试，或稍后再试'
          : '二维码可能加载较慢，脚本会继续等待；若一直不出现请检查网络后重试'
        pageState = {
          accountName,
          index: index + 1,
          total,
          status: 'waiting',
          message: `暂未检测到二维码：${riskHint}`,
        }
        console.log(`暂未检测到二维码：${riskHint}`)
        console.log(`页面状态：${JSON.stringify(pageInfo)}`)
      }
    }

    let logged = false
    let lastCheck = 0
    const deadline = Date.now() + options.timeoutSeconds * 1000

    while (!cancelled && Date.now() < deadline) {
      await captureQr(page)

      // 登录 Cookie 是 httpOnly，document.cookie 读不到，必须从浏览器 Cookie 存储里检查。
      const isLogged = await withTimeout(
        ctx
          .cookies()
          .then((cookies) => cookies.some((cookie) => cookie.name === 'sessionid' && cookie.value)),
        6000,
        false,
      )
      if (isLogged) {
        logged = true
        break
      }

      if (Date.now() - lastCheck > 20000) {
        const text = await withTimeout(
          page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200)),
          4000,
          '',
        )

        if (/已失效|已过期|点击刷新|重新获取/.test(text)) {
          const refreshed = await withTimeout(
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
              .goto('https://creator.douyin.com/', {
                waitUntil: 'domcontentloaded',
                timeout: 90000,
              })
              .catch(() => {})
            await page.waitForTimeout(3000)
            await clickLogin(page)
            await page.waitForTimeout(3000)
          }
        }
        lastCheck = Date.now()
      }

      await page.waitForTimeout(2500)
    }

    if (cancelled) {
      break
    }

    if (!logged) {
      failed = true
      failedAccounts.push(accountName)
      pageState = {
        accountName,
        index: index + 1,
        total,
        status: 'error',
        message: `等待扫码超时（${options.timeoutSeconds} 秒），请重新运行命令获取新二维码`,
      }
      console.log(
        `⏱ 等待扫码超时（${options.timeoutSeconds} 秒），请重新运行命令获取新二维码；可用 --timeout=秒 调整等待时长`,
      )
      continue
    }

    // 抖音登录 Cookie 是 session cookie，不随 profile 持久化，登录成功立即导出。
    const cookies = await ctx.cookies()
    const exported = cookies.map((cookie) => ({
      domain: cookie.domain,
      expirationDate: cookie.expires && cookie.expires > 0 ? cookie.expires : undefined,
      hostOnly: !cookie.domain.startsWith('.'),
      httpOnly: cookie.httpOnly,
      name: cookie.name,
      path: cookie.path,
      sameSite:
        cookie.sameSite === 'None'
          ? 'no_restriction'
          : cookie.sameSite === 'Lax'
            ? 'lax'
            : cookie.sameSite === 'Strict'
              ? 'strict'
              : 'unspecified',
      secure: cookie.secure,
      session: !cookie.expires || cookie.expires <= 0,
      storeId: null,
      value: cookie.value,
    }))

    writeFileSync(cookieFile, JSON.stringify(exported, null, 2), { encoding: 'utf8', mode: 0o600 })

    console.log('\n✅ 登录成功')
    console.log(`   已保存 ${exported.length} 条 Cookie：${cookieFile}`)

    pageState = {
      accountName,
      index: index + 1,
      total,
      status: 'success',
      message:
        total > 1 && index + 1 < total
          ? `账号「${accountName}」登录成功，正在准备下一个账号…`
          : '登录成功，可以关闭本页',
    }

    // 读取抖音昵称，帮助发现扫错账号的情况。
    const nickname = await detectNickname(page)
    if (!cancelled) {
      reportNickname(accountName, nickname)
    }

    // 额外校验一次创作中心私信页是否可打开，方便排查设备信任问题。
    if (!cancelled) {
      await page
        .goto('https://creator.douyin.com/creator-micro/data/following/chat', {
          waitUntil: 'domcontentloaded',
          timeout: 120000,
        })
        .catch(() => {})
      await withTimeout(
        page
          .locator('.conversationConversationItemwrapper')
          .first()
          .waitFor({ state: 'visible', timeout: 45000 })
          .catch(() => {}),
        50000,
        undefined,
      )
      const check = await withTimeout(
        page.evaluate(() => ({
          title: document.title,
          rows: document.querySelectorAll('.conversationConversationItemwrapper').length,
        })),
        10000,
        { title: '', rows: 0 },
      )
      console.log(`\n创作者中心私信页自检：标题「${check.title}」，会话列表 ${check.rows} 条`)
      if (check.rows === 0) {
        console.log(
          '⚠ 未渲染出会话列表：可能设备尚未被信任或页面加载较慢，可稍后用 bun run verify 复查',
        )
      }
    }
  } catch (error) {
    // Ctrl+C 取消时浏览器上下文会主动关闭，这属于正常退出，不应当作登录失败。
    if (!cancelled) {
      failed = true
      failedAccounts.push(accountName)
      const reason =
        error instanceof Error ? explainLoginError(error) : String(error).split('\n')[0]
      pageState = {
        accountName,
        index: index + 1,
        total,
        status: 'error',
        message: `登录异常：${reason}`,
      }
      console.error(`❌ 账号「${accountName}」登录异常：${reason}`)
    }
  } finally {
    await ctx?.close().catch(() => {})
    activeContext = undefined
  }
}

if (!cancelled) {
  pageState = {
    ...pageState,
    status: failed ? 'error' : 'done',
    message: failed
      ? `以下账号未完成登录：${failedAccounts.join('、')}`
      : options.accounts.length > 1
        ? '全部账号登录完成，可以关闭本页'
        : '登录流程已结束',
  }

  const missingConfig = options.accounts.filter((name) => !configuredNames.has(name))
  if (missingConfig.length > 0) {
    console.log('\n提示：以下账号还没写进配置：' + missingConfig.join('、'))
    console.log(`   可在 accounts.json 中加入 ["${missingConfig[0]}"]，或运行 bun run setup`)
  }
  console.log('\n下一步：')
  console.log('   bun run doctor   检查环境与登录态')
  console.log('   bun run config   查看账号配置与今日状态')
  console.log('   bun start        执行续火')
}

if (failed) {
  console.error(`\n有 ${failedAccounts.length} 个账号登录未完成：${failedAccounts.join('、')}`)
  process.exitCode = 1
}

await activeContext?.close().catch(() => {})
qrServer?.close()
if (!cancelled) {
  console.log('\n结束')
}
