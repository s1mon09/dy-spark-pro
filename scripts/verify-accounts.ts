// 校验账号登录态：逐个打开创作者中心私信页，确认登录有效、会话列表能正常渲染。
// 用法：bun scripts/verify-accounts.ts [账号名，多个用逗号分隔]
import 'dotenv/config'
import { chromium } from 'playwright'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadAccountsConfig } from '../src/config'

interface AccountInput {
  name: string
  cookie?: unknown[]
  cookieFile?: string
  profileDir?: string
}

const CHAT_PAGE = 'https://creator.douyin.com/creator-micro/data/following/chat'

const accounts: AccountInput[] = (() => {
  try {
    const loaded = loadAccountsConfig()
    if (loaded) {
      return loaded.accounts.map((raw, index) => {
        const name =
          typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `账号${index + 1}`
        const account: AccountInput = { name }
        if (Array.isArray(raw.cookie)) {
          account.cookie = raw.cookie
        }
        if (typeof raw.cookieFile === 'string' && raw.cookieFile.trim()) {
          account.cookieFile = raw.cookieFile.trim()
        }
        if (typeof raw.profileDir === 'string' && raw.profileDir.trim()) {
          account.profileDir = raw.profileDir.trim()
        }
        return account
      })
    }
  } catch (error) {
    console.error('读取账号配置失败：' + (error as Error).message)
    process.exit(3)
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
      account.profileDir ||
      (existsSync(ownProfile) ? ownProfile : existsSync('.profile') ? '.profile' : undefined)

    if (profileDir) {
      context = await chromium.launchPersistentContext(profileDir, {
        ...launchOptions,
        headless: true,
      })
    } else {
      const cookieFile = account.cookieFile || join('data', 'cookies', `${account.name}.json`)
      const rawCookies =
        account.cookie ??
        (existsSync(cookieFile) ? JSON.parse(readFileSync(cookieFile, 'utf8')) : null)
      if (!rawCookies) {
        return { ok: false, detail: `找不到 Cookie 文件 ${cookieFile}，请先扫码登录` }
      }
      browser = await chromium.launch({ ...launchOptions, headless: true })
      context = await browser.newContext()
      await context.addCookies(toPlaywrightCookies(rawCookies))
    }

    const page = context.pages?.()[0] || (await context.newPage())
    const startedAt = Date.now()
    // 先打开首页完成 SPA 鉴权，再进私信页（直接访问子页常见重定向回首页）。
    await page
      .goto('https://creator.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 120000 })
      .catch(() => {})
    await page.waitForTimeout(4000)
    await page.goto(CHAT_PAGE, { waitUntil: 'domcontentloaded', timeout: 120000 })

    // 事件驱动等待：会话列表或搜索框任一出现即可（最长 90 秒），比固定等待更快也更稳。
    const list = page.locator('.conversationConversationItemwrapper').first()
    const search = page.locator('input.semi-input[placeholder="搜索"]').first()
    await Promise.race([
      list.waitFor({ state: 'visible', timeout: 90000 }).catch(() => {}),
      search.waitFor({ state: 'visible', timeout: 90000 }).catch(() => {}),
    ])
    await page.waitForTimeout(2500)

    const state = await page.evaluate(() => ({
      title: document.title,
      body: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 120),
      rows: document.querySelectorAll('.conversationConversationItemwrapper').length,
      hasSearch: !!document.querySelector('input.semi-input[placeholder="搜索"]'),
    }))

    const bad = state.body.includes('页面暂时无法打开') || state.body.includes('重新登录')
    const mode = profileDir ? `profile(${profileDir})` : 'cookie'
    const elapsed = Math.round((Date.now() - startedAt) / 1000)
    return {
      ok: !bad,
      detail: `${mode} 会话=${state.rows} 搜索框=${state.hasSearch} 耗时=${elapsed}s${bad ? ' 登录已失效' : ''}`,
    }
  } catch (error) {
    return { ok: false, detail: '异常 ' + (error as Error).message.split('\n')[0] }
  } finally {
    await context?.close?.().catch(() => {})
    await browser?.close?.().catch(() => {})
  }
}

const requestedNames = [
  ...new Set(
    process.argv
      .slice(2)
      .join(',')
      .split(/[,，]/)
      .map((item) => item.trim())
      .filter(Boolean),
  ),
]
const targetAccounts =
  requestedNames.length > 0
    ? accounts.filter((account) => {
        if (requestedNames.includes(account.name)) {
          return true
        }
        return false
      })
    : accounts

if (requestedNames.length > 0) {
  const available = accounts.map((account) => account.name)
  const unknown = requestedNames.filter((name) => !available.includes(name))
  if (unknown.length > 0) {
    console.error(`找不到指定账号：${unknown.join('、')}（当前已配置：${available.join('、')}）`)
    process.exit(3)
  }
}

let failed = 0
for (let i = 0; i < targetAccounts.length; i += 1) {
  if (i > 0) await sleep(25000)
  const result = await checkAccount(targetAccounts[i]!)
  if (!result.ok) failed += 1
  console.log(`${result.ok ? '✅' : '❌'} ${targetAccounts[i]!.name}：${result.detail}`)
}

if (failed > 0) {
  console.error(`\n有 ${failed} 个账号校验未通过，建议重新扫码登录。`)
  process.exit(3)
}
console.log('\n全部账号校验通过')
