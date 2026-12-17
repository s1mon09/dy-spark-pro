// 用 Cookie 文件在干净浏览器里验证登录态是否有效。
// 用法：bun scripts/test-cookie.ts [Cookie文件路径]
import 'dotenv/config'
import { chromium } from 'playwright'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDefaultAccountName } from '../src/config'

const file = process.argv[2] || join('data', 'cookies', `${resolveDefaultAccountName()}.json`)
const rawCookies = JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, any>>

// 兼容 Cookie-Editor 导出格式与扫码登录导出的格式
const cookies = rawCookies.flatMap((c) => {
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

const browser = await chromium.launch({
  headless: true,
  channel: 'chromium' as const,
  args: ['--disable-blink-features=AutomationControlled', '--window-size=1280,800'],
})

try {
  const context = await browser.newContext()
  await context.addCookies(cookies)
  const page = await context.newPage()
  await page.goto('https://www.douyin.com/user/self', {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  })
  await page
    .locator('[data-e2e="user-info"] h1, [data-e2e="login-button"]')
    .first()
    .waitFor({ state: 'visible', timeout: 20000 })
    .catch(() => {})
  await page.waitForTimeout(1500)

  const info = await page.evaluate(() => {
    const pick = (selector: string) =>
      (document.querySelector(selector) as HTMLElement | null)?.innerText?.trim() || ''
    return {
      nickname: pick('[data-e2e="user-info"] h1') || pick('h1'),
      loginBtn: !!document.querySelector('[data-e2e="login-button"]'),
    }
  })
  console.log(`Cookie 文件：${file}`)
  console.log(`昵称：${info.nickname || '（未登录）'}`)
  console.log(`登录按钮存在：${info.loginBtn}`)
} catch (error) {
  console.log('验证失败：' + (error as Error).message.split('\n')[0])
  process.exitCode = 1
} finally {
  await browser.close().catch(() => {})
}
