// 查看当前生效的配置（不显示 Cookie 内容），用于确认配置是否写对、哪份配置在生效。
// 用法：bun scripts/show-config.ts（或 bun run config）
import 'dotenv/config'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ACCOUNTS_FILE_NAME,
  loadAccountsConfig,
  parseNameList,
  readAccountName,
  type LoadedAccountsConfig,
} from '../src/config'
import { readAccountMeta, readTodayAccountState } from '../src/account-status'

function formatList(value: unknown): string {
  if (value === undefined || value === null) {
    return '无'
  }
  try {
    const list = parseNameList(value, 'value')
    return list.length > 0 ? list.join('、') : '无'
  } catch {
    return '（格式有误）'
  }
}

function countCookies(filePath: string): number {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}

function describeToday(accountName: string): string {
  const today = readTodayAccountState(accountName)
  if (today.autoDone) {
    const at = today.autoDoneAt ? ` ${today.autoDoneAt}` : ''
    return `已完成${at}${today.sent.length > 0 ? `（已发 ${today.sent.length} 人）` : ''}`
  }
  if (today.sent.length > 0) {
    return `进行中（已发 ${today.sent.length} 人）`
  }
  return '今日未执行'
}

function describeMeta(accountName: string): string | undefined {
  const meta = readAccountMeta(accountName)
  if (!meta?.nickname) {
    return undefined
  }
  return `${meta.nickname}（最近记录 ${meta.updatedAt}）`
}

function maskBarkUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (segments.length > 0) {
      segments[segments.length - 1] = '****'
    }
    return `${parsed.origin}/${segments.join('/')}`
  } catch {
    return '（地址格式无法识别）'
  }
}

console.log('⚙️ dy-spark-pro 当前生效配置\n')

let loaded: LoadedAccountsConfig | null = null
try {
  loaded = loadAccountsConfig()
} catch (error) {
  console.error(`❌ 账号配置解析失败：${(error as Error).message}`)
  process.exit(1)
}

const globalMode = process.env.DOUYIN_TARGET_MODE?.trim().toLowerCase()
const defaultMode = loaded ? 'auto' : 'static'

if (!loaded) {
  console.log('账号配置来源：旧版单账号（未设置 DOUYIN_ACCOUNTS，也没有 accounts.json）')
  console.log(`  账号名：默认账号`)
  console.log(`  续火模式：${globalMode || defaultMode}`)
  if ((globalMode || defaultMode) === 'static') {
    console.log(`  好友名单（DOUYIN_TARGET_NAMES）：${formatList(process.env.DOUYIN_TARGET_NAMES)}`)
  }
  console.log(
    `  排除名单（DOUYIN_TARGET_EXCLUDE）：${formatList(process.env.DOUYIN_TARGET_EXCLUDE)}`,
  )
  const defaultMeta = describeMeta('默认账号')
  if (defaultMeta) {
    console.log(`  抖音昵称：${defaultMeta}`)
  }
  console.log(`  今日进度：${describeToday('默认账号')}`)
} else {
  console.log(`账号配置来源：${loaded.source}（${loaded.accounts.length} 个账号）`)
  if (loaded.source === ACCOUNTS_FILE_NAME) {
    console.log('  （环境变量 DOUYIN_ACCOUNTS 优先级更高，当前未设置）')
  }
  loaded.accounts.forEach((account, index) => {
    const name = readAccountName(account)
    const mode =
      (typeof account.targetMode === 'string' ? account.targetMode : undefined) ??
      globalMode ??
      defaultMode
    const profileDir =
      typeof account.profileDir === 'string' && account.profileDir.trim()
        ? account.profileDir.trim()
        : `.profile-${name}`
    const cookieFile =
      typeof account.cookieFile === 'string' && account.cookieFile.trim()
        ? account.cookieFile.trim()
        : join('data', 'cookies', `${name}.json`)

    const loginParts: string[] = []
    if (existsSync(profileDir)) {
      loginParts.push(`profile=${profileDir}`)
    }
    if (existsSync(cookieFile)) {
      loginParts.push(`cookie=${cookieFile}（${countCookies(cookieFile)} 条）`)
    }
    if (Array.isArray(account.cookie) && account.cookie.length > 0) {
      loginParts.push(`内联 cookie（${account.cookie.length} 条）`)
    }
    const loginText =
      loginParts.length > 0
        ? loginParts.join(' + ')
        : `未登录（请运行 bun scripts/login-qr.ts "${name}"）`

    let targetText: string
    if (mode === 'static') {
      targetText = `固定好友：${formatList(account.targetNames)}`
    } else {
      targetText = `自动识别火花好友，排除：${formatList(account.targetExclude)}`
    }

    console.log(
      `\n  ${index + 1}) ${name}${account.enabled === false ? '（已禁用，自动续火将跳过）' : ''}`,
    )
    console.log(`     模式：${mode}（${targetText}）`)
    console.log(`     登录：${loginText}`)
    const metaText = describeMeta(name)
    if (metaText) {
      console.log(`     抖音昵称：${metaText}`)
    }
    console.log(`     今日进度：${describeToday(name)}`)
    const template =
      typeof account.messageTemplate === 'string' && account.messageTemplate.trim()
        ? account.messageTemplate.trim().replace(/\r?\n/g, '\\n')
        : undefined
    if (template) {
      console.log(`     消息模板：${template}`)
    }
  })
}

console.log('\n全局设置：')
console.log(
  `  浏览器模式：${process.env.PLAYWRIGHT_HEADLESS?.trim().toLowerCase() === 'false' ? '有头（显示窗口）' : '无头（后台运行）'}`,
)
const globalTemplate = process.env.SPARK_MESSAGE_TEMPLATE?.trim()
console.log(
  `  默认消息模板：${globalTemplate ? globalTemplate.replace(/\r?\n/g, '\\n') : '内置一言格式'}`,
)
console.log(
  `  一言出处：${process.env.YIYAN_INCLUDE_SOURCE?.trim().toLowerCase() === 'false' ? '不附带' : '附带'}`,
)

const dailyDigestOff = process.env.SPARK_DAILY_DIGEST?.trim().toLowerCase() === 'false'
const barkUrl = process.env.BARK_PUSH_URL?.trim()
const notifyCommand = process.env.BARK_NOTIFY_COMMAND?.trim()
let pushText = '未配置（不推送）'
if (dailyDigestOff) {
  pushText = '已关闭（SPARK_DAILY_DIGEST=false）'
} else if (barkUrl) {
  pushText = `Bark（${maskBarkUrl(barkUrl)}）`
} else if (notifyCommand) {
  pushText = `自定义脚本：${notifyCommand}`
}
console.log(`  每日汇总推送：${pushText}`)
