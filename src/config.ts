// 共享配置加载：让 .env 里的 DOUYIN_ACCOUNTS 和独立的 accounts.json 都能用更宽松、更不容易写错的格式。
import { existsSync, readFileSync } from 'node:fs'

export const ACCOUNTS_FILE_NAME = 'accounts.json'

export type RawAccountConfig = Record<string, unknown>

export interface LoadedAccountsConfig {
  /** 配置来源，如 DOUYIN_ACCOUNTS、accounts.json 或自定义路径，用于错误提示。 */
  source: string
  accounts: RawAccountConfig[]
}

/**
 * 单遍扫描：去掉 JSON 中的 // 与 /* *\/ 注释，并移除 } / ] 前多余的逗号。
 *
 * 原来先做「去注释」全串扫描、再做「去尾逗号」全串扫描，共两遍且逐字符拼接字符串。
 * 这里合并为一次遍历、用数组缓冲结果；逗号及其后空白先暂存，只有确认下一个有效
 * 字符是 } / ] 才丢弃逗号，从而与原来的两遍处理结果完全一致。扫描跳过字符串内部，
 * 避免误删 URL 里的 // 或消息模板中的内容。
 */
export function stripJsonComments(input: string): string {
  const result: string[] = []
  let index = 0
  let inString = false
  let pendingComma = false
  let pendingText = ''

  const flushComma = () => {
    if (pendingComma) {
      result.push(',', pendingText)
      pendingComma = false
      pendingText = ''
    }
  }

  while (index < input.length) {
    const char = input[index] ?? ''
    const next = input[index + 1]

    if (inString) {
      result.push(char)
      if (char === '\\' && next !== undefined) {
        result.push(next)
        index += 2
        continue
      }
      if (char === '"') {
        inString = false
      }
      index += 1
      continue
    }

    if (char === '"') {
      flushComma()
      inString = true
      result.push(char)
      index += 1
      continue
    }

    if (char === '/' && next === '/') {
      index += 2
      while (index < input.length && input[index] !== '\n') {
        index += 1
      }
      continue
    }

    if (char === '/' && next === '*') {
      index += 2
      while (index < input.length && !(input[index] === '*' && input[index + 1] === '/')) {
        if (input[index] === '\n') {
          if (pendingComma) {
            pendingText += '\n'
          } else {
            result.push('\n')
          }
        }
        index += 1
      }
      index += 2
      continue
    }

    if (pendingComma) {
      if (/\s/.test(char)) {
        pendingText += char
        index += 1
        continue
      }
      if (char === '}' || char === ']') {
        // 尾逗号：丢弃逗号本身，但保留其后的空白（与原两遍处理一致）。
        result.push(pendingText)
        pendingComma = false
        pendingText = ''
        result.push(char)
        index += 1
        continue
      }
      flushComma()
    }

    if (char === ',') {
      pendingComma = true
      pendingText = ''
      index += 1
      continue
    }

    result.push(char)
    index += 1
  }

  flushComma()
  return result.join('')
}

/**
 * 把「逗号/换行分隔的字符串」或「字符串数组」统一切分为去空白、去空项的名单。
 * parseNameList 与账号名简写共用这一处，避免两套切分规则日后走偏。
 */
function splitNameList(value: string | string[]): string[] {
  const items = typeof value === 'string' ? value.split(/[,，\n\r]+/) : value
  return items.map((item) => item.trim()).filter(Boolean)
}

/**
 * 解析已清理（去 BOM/注释/尾逗号）的 JSON 文本，统一中文排查提示。
 */
function parseCleanedJson(cleaned: string, sourceName: string): unknown {
  try {
    return JSON.parse(cleaned) as unknown
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      `${sourceName} 不是有效的 JSON：${message}\n` +
        '常见原因：使用了中文引号/逗号、字符串缺少双引号，或把多行 JSON 写进了 .env。\n' +
        `建议：复杂配置改写到 ${ACCOUNTS_FILE_NAME}（支持注释和结尾逗号），.env 里只保留简单项。`,
    )
  }
}

/**
 * 宽松解析 JSON：兼容 BOM、注释和结尾逗号；失败时给出中文排查提示。
 */
export function parseJsonFlexible(value: string, sourceName: string): unknown {
  return parseCleanedJson(stripJsonComments(value.replace(/^\uFEFF/, '')).trim(), sourceName)
}

/**
 * 解析好友名单：既支持 JSON 字符串数组，也支持用逗号/换行分隔的字符串，减少 .env 转义负担。
 */
export function parseNameList(value: unknown, sourceName: string): string[] {
  if (typeof value === 'string') {
    return splitNameList(value)
  }

  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${sourceName} 必须是字符串数组，或逗号分隔的字符串`)
  }

  return splitNameList(value as string[])
}

function isPlainObject(value: unknown): value is RawAccountConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function splitAccountNames(text: string): string[] {
  return splitNameList(text)
}

/**
 * 把用户写的账号配置统一成对象数组：
 * - ["账号A","账号B"] 或 "账号A,账号B"：简写，默认 auto 模式
 * - {"name":"账号A"}：单个账号可以省略外层数组
 * - [{"name":"账号A",...}]：完整写法
 */
function normalizeAccountList(value: unknown, sourceName: string): RawAccountConfig[] {
  let list: unknown[]

  if (Array.isArray(value)) {
    list = value
  } else if (isPlainObject(value)) {
    list = [value]
  } else if (typeof value === 'string') {
    list = splitAccountNames(value)
  } else {
    throw new Error(
      `${sourceName} 必须是非空账号数组，例如 [{"name":"我的账号","targetMode":"auto"}]`,
    )
  }

  if (list.length === 0) {
    throw new Error(
      `${sourceName} 必须是非空账号数组，例如 [{"name":"我的账号","targetMode":"auto"}]`,
    )
  }

  return list.map((item, index) => {
    if (typeof item === 'string') {
      const name = item.trim()
      if (!name) {
        throw new Error(`${sourceName}[${index}] 账号名不能为空`)
      }
      // 简写只写账号名时默认自动模式，开箱即用。
      return { name, targetMode: 'auto' }
    }

    if (!isPlainObject(item)) {
      throw new Error(`${sourceName}[${index}] 必须是账号对象或账号名字符串`)
    }

    return item
  })
}

/**
 * 解析 .env 中 DOUYIN_ACCOUNTS 的文本：
 * - 以 [ 或 { 开头：按宽松 JSON 解析（支持注释、结尾逗号、单对象）
 * - 其他：按逗号/换行分隔的账号名列表解析，默认 auto 模式
 */
export function parseAccountsEnvText(
  text: string,
  sourceName = 'DOUYIN_ACCOUNTS',
): RawAccountConfig[] {
  // 清理一次，结果同时用于判断开头和两种解析分支，避免重复扫描。
  const cleaned = stripJsonComments(text.replace(/^\uFEFF/, '')).trim()

  if (cleaned.startsWith('[') || cleaned.startsWith('{')) {
    return normalizeAccountList(parseCleanedJson(cleaned, sourceName), sourceName)
  }

  return normalizeAccountList(splitAccountNames(cleaned), sourceName)
}

/**
 * 读取账号配置，优先级：DOUYIN_ACCOUNTS → DOUYIN_ACCOUNTS_FILE → 项目根目录 accounts.json。
 * 都没有时返回 null，由调用方回退到旧版单账号配置。
 */
export function loadAccountsConfig(): LoadedAccountsConfig | null {
  const envText = process.env.DOUYIN_ACCOUNTS?.trim()
  if (envText) {
    return {
      source: 'DOUYIN_ACCOUNTS',
      accounts: parseAccountsEnvText(envText),
    }
  }

  const explicitFile = process.env.DOUYIN_ACCOUNTS_FILE?.trim()
  const filePath = explicitFile || (existsSync(ACCOUNTS_FILE_NAME) ? ACCOUNTS_FILE_NAME : '')

  if (!filePath) {
    return null
  }

  if (!existsSync(filePath)) {
    throw new Error(
      `找不到账号配置文件：${filePath}。请检查 DOUYIN_ACCOUNTS_FILE，或运行 bun run setup 生成 ${ACCOUNTS_FILE_NAME}`,
    )
  }

  const text = readFileSync(filePath, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim()
  if (!text) {
    throw new Error(`账号配置文件为空：${filePath}`)
  }

  return {
    source: filePath,
    accounts: normalizeAccountList(parseJsonFlexible(text, filePath), filePath),
  }
}

/**
 * 未指定账号名时，取配置里的第一个账号名；没有配置时回退到「默认账号」。
 */
export function resolveDefaultAccountName(): string {
  try {
    const loaded = loadAccountsConfig()
    const first = loaded?.accounts.find(
      (account) => typeof account.name === 'string' && account.name.trim(),
    )
    if (first && typeof first.name === 'string') {
      return first.name.trim()
    }
  } catch {
    // 配置有误时由 doctor / show-config 给出详细提示，这里只保证脚本还能启动。
  }

  return '默认账号'
}

/**
 * 从账号配置对象中读取账号名，用于脚本展示。
 */
export function readAccountName(account: RawAccountConfig): string {
  return typeof account.name === 'string' && account.name.trim() ? account.name.trim() : '?'
}
