// 一键体检：检查运行环境、配置和账号登录态，并给出可操作建议。
// 用法：bun scripts/doctor.ts
import 'dotenv/config'
import { chromium } from 'playwright'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { loadAccountsConfig } from '../src/config'
import { resolveBrowserChannel, resolveHeadlessMode } from '../src/browser'

type Level = 'ok' | 'warn' | 'fail'

const counts: Record<Level, number> = { ok: 0, warn: 0, fail: 0 }
const icon: Record<Level, string> = { ok: '✅', warn: '⚠️', fail: '❌' }

function report(level: Level, title: string, detail?: string): void {
  counts[level] += 1
  console.log(`${icon[level]} ${title}${detail ? `\n   ${detail}` : ''}`)
}

console.log('🔍 dy-spark-pro 环境体检\n')

// ---------- 1. 运行环境 ----------
const bunVersion = process.versions.bun
if (bunVersion) {
  report('ok', `Bun ${bunVersion}`)
} else {
  report(
    'fail',
    '未检测到 Bun 运行时',
    '请用 bun 运行：bun scripts/doctor.ts（安装：curl -fsSL https://bun.sh/install | bash）',
  )
}

if (existsSync('node_modules/playwright')) {
  report('ok', '依赖已安装')
} else {
  report('fail', '未安装依赖', '请执行：bun install')
}

const browserPath = process.env.PLAYWRIGHT_BROWSER_PATH?.trim()
const browserChannel = resolveBrowserChannel(process.env.PLAYWRIGHT_BROWSER)
try {
  const executable = browserPath || chromium.executablePath()
  if (executable && existsSync(executable)) {
    report('ok', `浏览器可用：${executable}（通道 ${browserChannel}）`)
  } else {
    report(
      'fail',
      '未找到 Chromium 浏览器',
      `请执行：bunx playwright install ${browserChannel === 'chromium' ? 'chromium' : 'chrome'}（或配置 PLAYWRIGHT_BROWSER_PATH）`,
    )
  }
} catch {
  report('fail', '未找到 Chromium 浏览器', '请执行：bunx playwright install chromium')
}

// ---------- 2. 配置文件 ----------
if (!existsSync('.env')) {
  if (existsSync('accounts.json')) {
    report('ok', '账号配置来自 accounts.json（未使用 .env）')
  } else {
    report(
      'warn',
      '未找到 .env 或 accounts.json',
      '请执行：bun run setup 生成配置，或 cp .env.example .env 后配置 DOUYIN_ACCOUNTS',
    )
  }
} else {
  report('ok', '.env 已存在')
}

// 复用共享判定：true/未设置→无头；false→有头；auto→有 DISPLAY 才有头。
const headless = resolveHeadlessMode(process.env.PLAYWRIGHT_HEADLESS, {
  DISPLAY: process.env.DISPLAY,
  platform: process.platform,
})
if (process.platform === 'linux' && !process.env.DISPLAY) {
  let hasXvfb = false
  try {
    execFileSync('sh', ['-c', 'command -v xvfb-run'], { stdio: 'ignore' })
    hasXvfb = true
  } catch {
    hasXvfb = false
  }
  if (!headless) {
    if (hasXvfb) {
      report(
        'warn',
        '无图形界面，但 PLAYWRIGHT_HEADLESS=false',
        '请用 xvfb-run 启动：xvfb-run -a bun start',
      )
    } else {
      report(
        'fail',
        '无图形界面且未安装 xvfb',
        '请执行：apt-get install -y xvfb，然后使用 xvfb-run 启动；或设置 PLAYWRIGHT_HEADLESS=true',
      )
    }
  } else if (hasXvfb) {
    report('ok', '无图形界面，使用无头模式运行')
  }
}

// ---------- 3. 账号配置 ----------
interface AccountLike {
  name?: unknown
  targetMode?: unknown
  targetNames?: unknown
  targetExclude?: unknown
  cookie?: unknown
  cookieFile?: unknown
  profileDir?: unknown
}

let accounts: AccountLike[] = []
let configSource = '旧版单账号配置'
try {
  const loaded = loadAccountsConfig()
  if (loaded) {
    accounts = loaded.accounts as AccountLike[]
    configSource = loaded.source
    report('ok', `配置来源：${configSource}（${accounts.length} 个账号）`)
  } else {
    accounts = [{ name: '默认账号' }]
    report('ok', '配置来源：旧版单账号（未设置 DOUYIN_ACCOUNTS，也没有 accounts.json）')
  }
} catch (error) {
  report('fail', '账号配置解析失败', (error as Error).message)
  accounts = []
}

for (const account of accounts) {
  const name = typeof account.name === 'string' && account.name.trim() ? account.name.trim() : '?'
  console.log(`\n—— 账号「${name}」——`)

  const profileCandidate =
    typeof account.profileDir === 'string' && account.profileDir.trim()
      ? account.profileDir.trim()
      : `.profile-${name}`
  const hasProfile = existsSync(profileCandidate)
  const cookieFile =
    typeof account.cookieFile === 'string' && account.cookieFile.trim()
      ? account.cookieFile.trim()
      : join('data', 'cookies', `${name}.json`)
  const hasCookieFile = existsSync(cookieFile)
  const hasCookieField = Array.isArray(account.cookie) && account.cookie.length > 0

  if (hasProfile) {
    report('ok', `浏览器配置目录存在：${profileCandidate}`)
  } else {
    report(
      'warn',
      `未找到浏览器配置目录：${profileCandidate}`,
      `扫码登录后会生成：bun scripts/login-qr.ts "${name}"`,
    )
  }

  if (hasCookieFile) {
    try {
      const text = readFileSync(cookieFile, 'utf8')
      const cookies = JSON.parse(text) as Array<{
        name?: string
        value?: string
        expirationDate?: number
      }>
      const hasSession =
        Array.isArray(cookies) && cookies.some((c) => c.name === 'sessionid' && c.value)
      const ageDays = Math.floor((Date.now() - statSync(cookieFile).mtimeMs) / 86400000)
      if (hasSession) {
        report('ok', `Cookie 文件有效：${cookieFile}（${cookies.length} 条，${ageDays} 天前导出）`)
        // 优先读 Cookie 内真实过期时间；取最早过期的一条判断"最先失效"的临界点。
        const expirations = cookies
          .map((c) => c.expirationDate)
          .filter((e): e is number => typeof e === 'number' && e > 0)
        if (expirations.length > 0) {
          const left = Math.floor((Math.min(...expirations) * 1000 - Date.now()) / 86400000)
          const relogin = `重新获取登录态（本地扫码后 bun scripts/import-cookie.ts "${name}"，或 bun scripts/login-qr.ts "${name}"）`
          if (left < 0) {
            report('warn', `Cookie 已过期 ${-left} 天：${cookieFile}`, relogin)
          } else if (left <= 3) {
            report('warn', `Cookie 将在 ${left} 天内过期：${cookieFile}`, relogin)
          } else if (left <= 7) {
            report('warn', `Cookie 将在 ${left} 天内过期，建议提前更新：${cookieFile}`, relogin)
          }
        } else {
          // 全是会话级 Cookie（无 expirationDate）：只能用文件导出时间兜底，并明确标注是估算。
          if (ageDays >= 14) {
            report(
              'warn',
              `Cookie 均为会话级（无过期时间），按导出时间估算已 ${ageDays} 天，可能即将失效`,
              `重新获取登录态：bun scripts/import-cookie.ts "${name}" 或 bun scripts/login-qr.ts "${name}"`,
            )
          }
        }
      } else {
        report(
          'warn',
          `Cookie 文件中缺少 sessionid：${cookieFile}`,
          `请重新扫码登录：bun scripts/login-qr.ts "${name}"`,
        )
      }
    } catch (error) {
      report('fail', `Cookie 文件解析失败：${cookieFile}`, (error as Error).message)
    }
  } else if (hasCookieField) {
    report('ok', '使用 .env 中配置的 cookie 字段')
  } else if (!hasProfile) {
    report('fail', '该账号没有任何登录态', `请先扫码登录：bun scripts/login-qr.ts "${name}"`)
  }

  // 目标配置检查
  const legacyDefaultMode = configSource === '旧版单账号配置' ? 'static' : 'auto'
  const mode =
    (typeof account.targetMode === 'string' ? account.targetMode : undefined) ??
    process.env.DOUYIN_TARGET_MODE ??
    legacyDefaultMode
  const hasTargetNames = Array.isArray(account.targetNames)
    ? account.targetNames.length > 0
    : typeof account.targetNames === 'string' && account.targetNames.trim().length > 0

  if (mode === 'static' && !hasTargetNames) {
    const legacy = process.env.DOUYIN_TARGET_NAMES?.trim()
    if (!legacy) {
      report(
        'warn',
        'static 模式但没有配置 targetNames',
        '请在账号配置里添加 targetNames（好友名单），或把 targetMode 改为 auto',
      )
    }
  }
  if (mode === 'auto') {
    report('ok', '自动模式（按会话列表火花标记选人）')
  }

  if (hasProfile && headless) {
    report(
      'warn',
      '使用 profile 登录态但当前是无头模式',
      '若出现被踢下线/白屏/风控，建议设置 PLAYWRIGHT_HEADLESS=false（服务器配合 xvfb-run）',
    )
  }
}

// ---------- 4. 数据目录 ----------
console.log('')
if (existsSync('data')) {
  report('ok', 'data 目录存在')
} else {
  report('ok', 'data 目录尚未创建（首次运行或扫码登录时自动创建）')
}

// ---------- 总结 ----------
console.log('\n——————————————')
console.log(`体检完成：${counts.ok} 项正常，${counts.warn} 项提醒，${counts.fail} 项需要处理`)
if (counts.fail > 0) {
  console.log('请先按上面的 ❌ 项处理后再运行续火')
  process.exitCode = 1
} else if (counts.ok > 0) {
  console.log('环境基本就绪，可以运行：bun start')
}
