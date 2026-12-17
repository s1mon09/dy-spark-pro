// 校验账号登录态：逐个打开创作者中心私信页，确认登录有效、会话列表能正常渲染。
// 用法：bun scripts/verify-accounts.ts
import 'dotenv/config'
import { chromium } from 'playwright'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

interface AccountInput {
  name: string
  cookie?: unknown[]
  cookieFile?: string
  profileDir?: string
}

const CHAT_PAGE = 'https://creator.douyin.com/creator-micro/data/following/chat'

const accounts: AccountInput[] = (() => {
  const raw = process.env.DOUYIN_ACCOUNTS?.trim()
  if (raw) {
    return JSON.parse(raw) as AccountInput[]
  }
  const cookieText = process.env.DOUYIN_COOKIE?.trim()
  const account: AccountInput = { name: '默认账号' }
  if (cookieText) {
    account.cookie = JSON.parse(cookieText) as unknown[]
  }
  return [account]
})()

const toPlaywrightCookies = (cookies: any[]) =>
  cookies.flatMap((c) => {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string') return []
    const sameSite =
      c.sameSite === 'no_restriction' || c.sameSite === 'None'
        ? 'None'
        : c.sameSite === 'strict' || c.sameSite === 'Strict'
          ? 'Strict'
          : 'Lax'
    return [
      {
        name: c.name as string,
        value: c.value as string,
        domain: c.domain as string,
        path: (c.path as string) || '/',
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
        sameSite: sameSite as 'None' | 'Strict' | 'Lax',
        ...(c.expirationDate ? { expires: Math.floor(c.expirationDate) } : {}),
      },
    ]
  })

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const launchOptions = {
  channel: 'chromium' as const,
  args: [
    '--disable-blink-features=AutomationControlled',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
    '--window-size=1280,800',
  ],
}

async function checkAccount(account: AccountInput): Promise<{ ok: boolean; detail: string }> {
  let context: any
  let browser: any
  try {
    const ownProfile = `.profile-${account.name}`
    const profileDir =
      account.profileDir || (existsSync(ownProfile) ? ownProfile : existsSync('.profile') ? '.profile' : undefined)

    if (profileDir) {
      context = await chromium.launchPersistentContext(profileDir, { ...launchOptions, headless: true })
    } else {
      const cookieFile = account.cookieFile || join('data', 'cookies', `${account.name}.json`)
      const rawCookies = account.cookie ?? (existsSync(cookieFile) ? JSON.parse(readFileSync(cookieFile, 'utf8')) : null)
      if (!rawCookies) {
        return { ok: false, detail: `找不到 Cookie 文件 ${cookieFile}，请先扫码登录` }
      }
      browser = await chromium.launch({ ...launchOptions, headless: true })
      context = await browser.newContext()
      await context.addCookies(toPlaywrightCookies(rawCookies))
    }

    const page = context.pages?.()[0] || (await context.newPage())
    // 先打开首页完成 SPA 鉴权，再进私信页（直接访问子页常见重定向回首页）。
    await page.goto('https://creator.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 120000 }).catch(() => {})
    await page.waitForTimeout(6000)
    await page.goto(CHAT_PAGE, { waitUntil: 'domcontentloaded', timeout: 120000 })
    await page.waitForTimeout(28000)

    const state = await page.evaluate(() => ({
      title: document.title,
      body: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 120),
      rows: document.querySelectorAll('.conversationConversationItemwrapper').length,
      hasSearch: !!document.querySelector('input.semi-input[placeholder="搜索"]'),
    }))

    const bad = state.body.includes('页面暂时无法打开') || state.body.includes('重新登录')
    const mode = profileDir ? `profile(${profileDir})` : 'cookie'
    return {
      ok: !bad,
      detail: `${mode} 标题=${state.title} 会话=${state.rows} 搜索框=${state.hasSearch}${bad ? ' 登录已失效' : ''}`,
    }
  } catch (error) {
    return { ok: false, detail: '异常 ' + (error as Error).message.split('\n')[0] }
  } finally {
    await context?.close?.().catch(() => {})
    await browser?.close?.().catch(() => {})
  }
}

let failed = 0
for (let i = 0; i < accounts.length; i += 1) {
  if (i > 0) await sleep(25000)
  const result = await checkAccount(accounts[i])
  if (!result.ok) failed += 1
  console.log(`${result.ok ? '✅' : '❌'} ${accounts[i].name}：${result.detail}`)
}

if (failed > 0) {
  console.error(`\n有 ${failed} 个账号校验未通过，建议重新扫码登录。`)
  process.exit(3)
}
console.log('\n全部账号校验通过')
