// 从浏览器配置中导出 Cookie 到 data/cookies/<账号名>.json。
// 通常扫码登录已自动导出，此脚本用于手动补导。
// 用法：bun scripts/export-cookies.ts [账号名]
import 'dotenv/config'
import { chromium } from 'playwright'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDefaultAccountName } from '../src/config'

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

try {
  const cookies = await ctx.cookies(['https://www.douyin.com', 'https://douyin.com'])
  const exported = cookies.map((c) => ({
    domain: c.domain,
    expirationDate: c.expires && c.expires > 0 ? c.expires : undefined,
    hostOnly: !c.domain.startsWith('.'),
    httpOnly: c.httpOnly,
    name: c.name,
    path: c.path,
    sameSite:
      c.sameSite === 'None'
        ? 'no_restriction'
        : c.sameSite === 'Lax'
          ? 'lax'
          : c.sameSite === 'Strict'
            ? 'strict'
            : 'unspecified',
    secure: c.secure,
    session: !c.expires || c.expires <= 0,
    storeId: null,
    value: c.value,
  }))

  mkdirSync(join('data', 'cookies'), { recursive: true })
  const out = join('data', 'cookies', `${accountName}.json`)
  writeFileSync(out, JSON.stringify(exported, null, 2), { encoding: 'utf8', mode: 0o600 })

  const names = exported.map((c) => c.name)
  console.log(`已导出 ${exported.length} 条 Cookie 到 ${out}`)
  console.log(`包含 sessionid：${names.includes('sessionid')}`)
  if (!names.includes('sessionid')) {
    console.warn('未找到 sessionid，可能尚未登录或登录态已过期')
  }
} finally {
  await ctx.close().catch(() => {})
}
