// 账号状态汇总：登录态、抖音昵称、今日续火进度，供看板、config、doctor 等共用。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import {
  loadAccountsConfig,
  parseJsonFlexible,
  parseNameList,
  readAccountName,
  toSafeFileName,
  type RawAccountConfig,
} from './config'

dayjs.extend(utc)
dayjs.extend(timezone)

export const STATE_DIRECTORY = '.state'
export const ACCOUNT_META_FILE = join('data', 'account-meta.json')

export interface AccountMeta {
  nickname?: string
  updatedAt: string
  lastLoginAt?: string
}

export interface TodayState {
  date: string
  autoDone: boolean
  autoDoneAt?: string
  sent: string[]
}

export interface AccountLoginStatus {
  profileDir: string
  profileExists: boolean
  cookieFile: string
  cookieExists: boolean
  cookieCount: number
  inlineCookieCount: number
  loggedIn: boolean
}

export interface AccountStatus {
  name: string
  raw: RawAccountConfig
  enabled: boolean
  targetMode: 'auto' | 'static'
  targetNames: string[]
  targetExclude: string[]
  login: AccountLoginStatus
  meta: AccountMeta | undefined
  today: TodayState
}

export interface AccountStatusSummary {
  source: string | null
  accounts: AccountStatus[]
  error?: string
}

export function todayDateString(): string {
  return dayjs().tz('Asia/Shanghai').format('YYYY-MM-DD')
}

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

export function readAllAccountMeta(): Record<string, AccountMeta> {
  const text = readTextFile(ACCOUNT_META_FILE)
  if (!text) {
    return {}
  }

  try {
    const parsed = parseJsonFlexible(text, ACCOUNT_META_FILE) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {}
    }

    const result: Record<string, AccountMeta> = {}
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        continue
      }
      const item = value as Record<string, unknown>
      if (typeof item.updatedAt !== 'string') {
        continue
      }
      const meta: AccountMeta = { updatedAt: item.updatedAt }
      if (typeof item.nickname === 'string' && item.nickname.trim()) {
        meta.nickname = item.nickname.trim()
      }
      if (typeof item.lastLoginAt === 'string' && item.lastLoginAt.trim()) {
        meta.lastLoginAt = item.lastLoginAt.trim()
      }
      result[name] = meta
    }

    return result
  } catch {
    return {}
  }
}

export function readAccountMeta(accountName: string): AccountMeta | undefined {
  return readAllAccountMeta()[accountName]
}

/**
 * 记录某个账号的最近登录信息（抖音昵称、登录时间），不会保存 Cookie 内容。
 */
export function saveAccountMeta(
  accountName: string,
  patch: { nickname?: string; lastLoginAt?: string },
): AccountMeta {
  const all = readAllAccountMeta()
  const previous = all[accountName]
  const updatedAt = dayjs().tz('Asia/Shanghai').format('YYYY-MM-DD HH:mm:ss')
  const meta: AccountMeta = { updatedAt }

  const nickname = patch.nickname?.trim() || previous?.nickname
  if (nickname) {
    meta.nickname = nickname
  }

  const lastLoginAt = patch.lastLoginAt?.trim() || previous?.lastLoginAt
  if (lastLoginAt) {
    meta.lastLoginAt = lastLoginAt
  }

  all[accountName] = meta
  try {
    mkdirSync('data', { recursive: true })
    writeFileSync(ACCOUNT_META_FILE, `${JSON.stringify(all, null, 2)}\n`, 'utf8')
  } catch {
    // 记录昵称只是辅助信息，写入失败不影响主流程。
  }

  return meta
}

export function readTodayAccountState(accountName: string, date = todayDateString()): TodayState {
  const safeName = toSafeFileName(accountName)
  const autoPath = join(STATE_DIRECTORY, `auto-done-${date}-${safeName}.json`)
  const sentPath = join(STATE_DIRECTORY, `sent-${date}-${safeName}.json`)
  const autoText = readTextFile(autoPath)

  let sent: string[] = []
  const sentText = readTextFile(sentPath)
  if (sentText) {
    try {
      const parsed = parseJsonFlexible(sentText, sentPath) as unknown
      if (Array.isArray(parsed)) {
        sent = [
          ...new Set(
            parsed
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ]
      }
    } catch {
      // 忽略写了一半的状态文件
    }
  }

  const state: TodayState = { date, autoDone: autoText !== undefined, sent }
  if (autoText !== undefined && autoText.trim()) {
    state.autoDoneAt = autoText.trim()
  }
  return state
}

function envTargetMode(): 'auto' | 'static' | undefined {
  const value = process.env.DOUYIN_TARGET_MODE?.trim().toLowerCase()
  if (value === 'auto' || value === 'static') {
    return value
  }
  return undefined
}

function envNameList(key: string): string[] {
  const text = process.env[key]?.trim()
  if (!text) {
    return []
  }

  try {
    if (text.startsWith('[')) {
      return parseNameList(parseJsonFlexible(text, key), key)
    }
    return parseNameList(text, key)
  } catch {
    return []
  }
}

function safeParseNameList(value: unknown): string[] {
  if (value === undefined || value === null) {
    return []
  }
  try {
    return parseNameList(value, 'value')
  } catch {
    return []
  }
}

function buildLoginStatus(
  raw: RawAccountConfig,
  accountName: string,
  legacy: boolean,
): AccountLoginStatus {
  const profileDir =
    typeof raw.profileDir === 'string' && raw.profileDir.trim()
      ? raw.profileDir.trim()
      : legacy
        ? process.env.DOUYIN_PROFILE_DIR?.trim() || '.profile'
        : `.profile-${accountName}`
  const cookieFile =
    typeof raw.cookieFile === 'string' && raw.cookieFile.trim()
      ? raw.cookieFile.trim()
      : join('data', 'cookies', `${accountName}.json`)
  const profileExists = existsSync(profileDir)
  const cookieExists = existsSync(cookieFile)
  const inlineCookieCount = Array.isArray(raw.cookie) ? raw.cookie.length : 0

  let cookieCount = 0
  if (cookieExists) {
    try {
      const parsed = parseJsonFlexible(readFileSync(cookieFile, 'utf8'), cookieFile) as unknown
      if (Array.isArray(parsed)) {
        cookieCount = parsed.length
      }
    } catch {
      cookieCount = 0
    }
  }

  const loggedIn = profileExists || cookieCount > 0 || inlineCookieCount > 0

  return {
    profileDir,
    profileExists,
    cookieFile,
    cookieExists,
    cookieCount,
    inlineCookieCount,
    loggedIn,
  }
}

function buildAccountStatus(
  raw: RawAccountConfig,
  accountName: string,
  meta: AccountMeta | undefined,
  legacy: boolean,
  date: string,
): AccountStatus {
  const rawMode =
    typeof raw.targetMode === 'string' ? raw.targetMode.trim().toLowerCase() : undefined
  const defaultMode = legacy ? 'static' : 'auto'
  const targetMode: 'auto' | 'static' =
    rawMode === 'auto' || rawMode === 'static' ? rawMode : (envTargetMode() ?? defaultMode)

  const targetNames = legacy
    ? envNameList('DOUYIN_TARGET_NAMES')
    : safeParseNameList(raw.targetNames)
  const targetExclude =
    raw.targetExclude !== undefined && raw.targetExclude !== null
      ? safeParseNameList(raw.targetExclude)
      : envNameList('DOUYIN_TARGET_EXCLUDE')

  return {
    name: accountName,
    raw,
    enabled: raw.enabled !== false,
    targetMode,
    targetNames,
    targetExclude,
    login: buildLoginStatus(raw, accountName, legacy),
    meta,
    today: readTodayAccountState(accountName, date),
  }
}

/**
 * 汇总当前配置中的账号状态；配置解析失败时返回 error 文案，便于看板展示提示。
 */
export function resolveAccountStatuses(): AccountStatusSummary {
  let loaded
  try {
    loaded = loadAccountsConfig()
  } catch (error) {
    return {
      source: null,
      accounts: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }

  const metaMap = readAllAccountMeta()
  const date = todayDateString()
  const legacy = !loaded
  const rawAccounts: RawAccountConfig[] = loaded ? loaded.accounts : [{ name: '默认账号' }]

  return {
    source: loaded?.source ?? null,
    accounts: rawAccounts.map((raw) => {
      const accountName = readAccountName(raw)
      return buildAccountStatus(raw, accountName, metaMap[accountName], legacy, date)
    }),
  }
}
