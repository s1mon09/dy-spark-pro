// 查看某个浏览器配置当前登录的是哪个抖音账号。
// 用法：bun scripts/whoami.ts [账号名]
import 'dotenv/config'
import { chromium } from 'playwright'
import { existsSync } from 'node:fs'
import { resolveDefaultAccountName } from '../src/config'

const accountName = process.argv[2]?.trim() || resolveDefaultAccountName()
const ownProfile = accountName ? `.profile-${accountName}` : '.profile'
const profileDir =
  process.env.DOUYIN_PROFILE_DIR ||
  (existsSync(ownProfile) ? ownProfile : existsSync('.profile') ? '.profile' : ownProfile)

const ctx = await chromium.launchPersistentContext(profileDir, {
  headless: true,
  channel: 'chromium' as const,
  args: [
    '--disable-blink-features=AutomationControlled',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
    '--window-size=1280,800',
  ],
})
const page = ctx.pages()[0] || (await ctx.newPage())

try {
  await page.goto('https://www.douyin.com/user/self', {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  })
  // 等昵称或登录按钮任一出现即可，避免固定等待。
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

  console.log(`配置：${profileDir}`)
  console.log(`昵称：${info.nickname || '（未登录）'}`)
  console.log(`登录按钮存在：${info.loginBtn}`)
} catch (error) {
  console.error('查询失败：' + (error as Error).message.split('\n')[0])
  process.exitCode = 1
} finally {
  await ctx.close().catch(() => {})
}
