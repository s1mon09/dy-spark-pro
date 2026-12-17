// 交互式配置向导：引导生成 accounts.json 并更新 .env 中的常用设置，可选立即扫码登录。
// 用法：bun scripts/setup.ts（或 bun run setup）
import 'dotenv/config'
import { argv } from 'node:process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import {
  ACCOUNTS_FILE_NAME,
  loadAccountsConfig,
  parseNameList,
  readAccountName,
  type LoadedAccountsConfig,
  type RawAccountConfig,
} from '../src/config'

// 自己按行读取 stdin：兼容交互式终端与管道输入（Bun 的 readline 在管道遇到空行会卡住）。
const stdinIterator = process.stdin[Symbol.asyncIterator]()
let inputBuffer = ''

async function readLine(): Promise<string | null> {
  while (true) {
    const newlineIndex = inputBuffer.indexOf('\n')
    if (newlineIndex >= 0) {
      const line = inputBuffer.slice(0, newlineIndex).replace(/\r$/, '')
      inputBuffer = inputBuffer.slice(newlineIndex + 1)
      return line
    }

    const next = await stdinIterator.next()
    if (next.done) {
      if (inputBuffer.length > 0) {
        const line = inputBuffer.replace(/\r$/, '')
        inputBuffer = ''
        return line
      }
      return null
    }

    const chunk = next.value as Buffer | string
    inputBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  }
}

async function ask(question: string, fallback = ''): Promise<string> {
  const suffix = fallback ? `（回车默认：${fallback}）` : ''
  process.stdout.write(`${question}${suffix} `)
  const line = await readLine()
  const answer = line === null ? '' : line.trim()
  return answer || fallback
}

async function askYesNo(question: string, defaultYes = true): Promise<boolean> {
  const hint = defaultYes ? 'Y/n' : 'y/N'
  process.stdout.write(`${question} (${hint}) `)
  const line = await readLine()
  const answer = line === null ? '' : line.trim().toLowerCase()
  if (!answer) return defaultYes
  return ['y', 'yes', '是', '1', 'true'].includes(answer)
}

function splitNames(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,，\n\r]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ]
}

function safeFormatList(value: unknown): string {
  try {
    return parseNameList(value, 'value').join(',')
  } catch {
    return ''
  }
}

function formatEnvValue(value: string): string {
  const singleLine = value.replace(/\r?\n/g, '\\n')
  // 只有可能被 dotenv 误解析（含 # 或首尾空白）时才加引号，尽量保留字面 \n。
  if (/^\s|\s$|#/.test(singleLine)) {
    if (!singleLine.includes("'")) {
      return `'${singleLine}'`
    }
    return `"${singleLine.replace(/"/g, '\\"')}"`
  }
  return singleLine
}

/**
 * 更新 .env 中的指定键：已有键替换，没有则追加；同时把旧的 DOUYIN_ACCOUNTS 行注释掉，
 * 因为环境变量优先级高于 accounts.json。
 */
function upsertEnvFile(updates: Record<string, string | undefined>): string[] {
  const envPath = '.env'
  const envExists = existsSync(envPath)
  const lines = envExists
    ? readFileSync(envPath, 'utf8').split(/\r?\n/)
    : ['# dy-spark-pro 本地配置（由 bun run setup 生成）', '']
  const changedKeys: string[] = []

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) {
      continue
    }
    const line = `${key}=${formatEnvValue(value)}`
    const pattern = new RegExp(`^\\s*${key}\\s*=`)
    const index = lines.findIndex((item) => pattern.test(item))
    if (index >= 0) {
      lines[index] = line
    } else {
      lines.push(line)
    }
    changedKeys.push(key)
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (/^\s*DOUYIN_ACCOUNTS\s*=/.test(line)) {
      lines[index] = `# [已迁移到 ${ACCOUNTS_FILE_NAME}] ${line}`
    }
  }

  const content = `${lines.join('\n').replace(/\n+$/, '')}\n`
  writeFileSync(envPath, content, 'utf8')
  if (!envExists) {
    changedKeys.unshift('.env（新建）')
  }
  return changedKeys
}

async function main(): Promise<void> {
  console.log('🔥 dy-spark-pro 配置向导\n')
  console.log(`将生成 ${ACCOUNTS_FILE_NAME}（已加入 .gitignore），并更新 .env 中的常用设置。\n`)

  let existing: LoadedAccountsConfig | null = null
  try {
    existing = loadAccountsConfig()
  } catch (error) {
    console.log(`现有配置无法解析，本次将重新生成：${(error as Error).message.split('\n')[0]}\n`)
  }

  const existingByName = new Map<string, RawAccountConfig>()
  for (const account of existing?.accounts ?? []) {
    existingByName.set(readAccountName(account), account)
  }
  if (existing && existing.source === 'DOUYIN_ACCOUNTS') {
    console.log(
      `提示：当前账号来自 .env 的 DOUYIN_ACCOUNTS，保存后会自动注释旧行并迁移到 ${ACCOUNTS_FILE_NAME}\n`,
    )
  }

  const existingNames = [...existingByName.keys()].filter((name) => name !== '?')
  const defaultNames = existingNames.length > 0 ? existingNames.join(',') : '默认账号'
  const names = splitNames(await ask('1) 账号名（多个用逗号分隔）', defaultNames))
  if (names.length === 0) {
    throw new Error('至少需要配置一个账号名')
  }

  const accounts: RawAccountConfig[] = []
  for (const name of names) {
    const previous = existingByName.get(name)
    console.log(`\n—— 配置账号「${name}」——`)
    const previousMode = previous?.targetMode === 'static' ? 'static' : 'auto'
    const modeInput = (
      await ask('  续火模式（auto=自动识别火花好友 / static=固定名单）', previousMode)
    ).toLowerCase()
    const mode =
      modeInput === 'static' || modeInput === 's' || modeInput === '固定' ? 'static' : 'auto'

    // 保留已有账号上的其他字段（如 cookie / cookieFile / profileDir / messageTemplate）。
    const account: RawAccountConfig = previous
      ? { ...previous, name, targetMode: mode }
      : { name, targetMode: mode }

    if (mode === 'static') {
      const previousFriends = safeFormatList(previous?.targetNames)
      let friends: string[] = []
      while (friends.length === 0) {
        friends = splitNames(await ask('  要续火的好友名称（多个用逗号分隔）', previousFriends))
        if (friends.length === 0) {
          console.log('  static 模式至少需要一个好友名称')
        }
      }
      account.targetNames = friends
      delete account.targetExclude
    } else {
      const previousExclude = safeFormatList(previous?.targetExclude)
      const exclude = splitNames(
        await ask('  要排除的好友（多个用逗号分隔，可留空）', previousExclude),
      )
      if (exclude.length > 0) {
        account.targetExclude = exclude
      } else {
        delete account.targetExclude
      }
      delete account.targetNames
    }

    accounts.push(account)
  }

  console.log('\n—— 全局设置 ——')
  const currentTemplate = (process.env.SPARK_MESSAGE_TEMPLATE ?? '').trim()
  const templateDefault = currentTemplate.replace(/\r?\n/g, '\\n')
  const template = await ask(
    '  自定义消息模板（回车保留当前，留空表示默认一言格式）',
    templateDefault,
  )
  const currentBark = (process.env.BARK_PUSH_URL ?? '').trim()
  const bark = await ask('  Bark 推送地址（可选，回车保留当前/跳过）', currentBark)
  const headless = await askYesNo(
    '  使用无头模式运行（服务器推荐 Y，调试想看到窗口选 N）',
    process.env.PLAYWRIGHT_HEADLESS?.trim().toLowerCase() !== 'false',
  )

  const accountsFilePath = process.env.DOUYIN_ACCOUNTS_FILE?.trim() || ACCOUNTS_FILE_NAME
  writeFileSync(accountsFilePath, `${JSON.stringify(accounts, null, 2)}\n`, 'utf8')

  const updates: Record<string, string | undefined> = {
    PLAYWRIGHT_HEADLESS: headless ? 'true' : 'false',
  }
  if (template !== templateDefault) {
    updates.SPARK_MESSAGE_TEMPLATE = template
  }
  if (bark !== currentBark) {
    updates.BARK_PUSH_URL = bark
  }
  // 用户输入的内容为空时不主动删除已有配置，避免误清空。
  const changedKeys = upsertEnvFile(updates)

  console.log(`\n✅ 已保存账号配置：${accountsFilePath}`)
  for (const account of accounts) {
    const name = readAccountName(account)
    const mode = account.targetMode === 'static' ? 'static' : 'auto'
    const detail =
      mode === 'static'
        ? `好友：${safeFormatList(account.targetNames).split(',').join('、')}`
        : `排除：${safeFormatList(account.targetExclude) || '无'}`
    console.log(`   - ${name}（${mode}，${detail}）`)
  }
  if (changedKeys.length > 0) {
    console.log(`✅ 已更新 .env：${changedKeys.join('、')}`)
  }

  const shouldLogin = argv.includes('--no-login')
    ? false
    : await askYesNo('\n是否现在扫码登录这些账号？', true)
  if (shouldLogin) {
    for (const account of accounts) {
      const name = readAccountName(account)
      console.log(`\n—— 扫码登录：${name} ——`)
      const result = spawnSync(process.execPath, ['scripts/login-qr.ts', name], {
        stdio: 'inherit',
      })
      if (result.status !== 0) {
        console.log(
          `⚠ 账号「${name}」扫码登录未完成，稍后可重新运行：bun scripts/login-qr.ts "${name}"`,
        )
      }
    }
  }

  console.log('\n下一步：')
  console.log('   bun run doctor   检查环境和登录态')
  console.log('   bun run config   查看当前生效配置')
  console.log('   bun start        执行一次续火')
}

try {
  await main()
} catch (error) {
  console.error(`\n配置向导中断：${(error as Error).message}`)
  process.exitCode = 1
}
