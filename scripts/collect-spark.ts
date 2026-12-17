// 手动刷新火花天数：只抓数据写库，不发任何消息。
// 用法：bun scripts/collect-spark.ts [账号名]
import 'dotenv/config'
import { chromium } from 'playwright'
import { existsSync } from 'node:fs'
import { resolveDefaultAccountName } from '../src/config'
import { recordSparkDays, scrapeSparkDays } from '../src/main'

const accountName = process.argv[2]?.trim() || resolveDefaultAccountName()
const ownProfile = `.profile-${accountName}`
const profileDir =
  process.env.DOUYIN_PROFILE_DIR ||
  (existsSync(ownProfile) ? ownProfile : existsSync('.profile') ? '.profile' : ownProfile)

const ctx = await chromium.launchPersistentContext(profileDir, {
  headless: true,
  channel: 'chromium' as const,
  args: ['--disable-blink-features=AutomationControlled', '--window-size=1280,800'],
})
const page = ctx.pages()[0] ?? (await ctx.newPage())

try {
  await page
    .goto('https://creator.douyin.com/creator-micro/data/following/chat', {
      waitUntil: 'domcontentloaded',
      timeout: 120000,
    })
    .catch(() => {})
  await page.waitForTimeout(20000)

  const sparkDays = await scrapeSparkDays(accountName, page)
  await recordSparkDays(accountName, sparkDays)

  console.log(`账号「${accountName}」火花天数：`)
  for (const entry of [...sparkDays.values()].slice(0, 30)) {
    console.log(`  ${entry.name}: ${entry.raw}`)
  }
} finally {
  await ctx.close().catch(() => {})
}
