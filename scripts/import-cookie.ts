// 导入已有 Cookie（支持 Cookie-Editor 导出 JSON、Playwright storageState、name=value 请求头字符串）。
// 适合不方便扫码 / 云服务器无法登录时，把本机浏览器导出的 Cookie 导入到 data/cookies/账号名.json。
// 用法：
//   bun scripts/import-cookie.ts <账号名> <Cookie文件路径>
//   bun scripts/import-cookie.ts <账号名> -            # 从标准输入读取
import 'dotenv/config'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadAccountsConfig, parseJsonFlexible, readAccountName } from '../src/config'

interface ExportedCookie {
  domain: string
  expirationDate?: number
  hostOnly: boolean
  httpOnly: boolean
  name: string
  path: string
  sameSite: 'no_restriction' | 'lax' | 'strict' | 'unspecified'
  secure: boolean
  session: boolean
  storeId: null
  value: string
}

function normalizeSameSite(value: unknown): ExportedCookie['sameSite'] {
  if (typeof value !== 'string') {
    return 'lax'
  }
  const lower = value.trim().toLowerCase()
  if (lower === 'no_restriction' || lower === 'none') {
    return 'no_restriction'
  }
  if (lower === 'strict') {
    return 'strict'
  }
  return 'lax'
}

function normalizeCookieItem(item: unknown): ExportedCookie | undefined {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return undefined
  }
  const raw = item as Record<string, unknown>
  if (typeof raw.name !== 'string' || !raw.name.trim() || typeof raw.value !== 'string') {
    return undefined
  }

  const domain =
    typeof raw.domain === 'string' && raw.domain.trim() ? raw.domain.trim() : '.douyin.com'
  const expirationDate =
    typeof raw.expirationDate === 'number' && Number.isFinite(raw.expirationDate)
      ? raw.expirationDate
      : typeof raw.expires === 'number' && Number.isFinite(raw.expires) && raw.expires > 0
        ? raw.expires
        : undefined
  const cookie: ExportedCookie = {
    domain,
    hostOnly: typeof raw.hostOnly === 'boolean' ? raw.hostOnly : !domain.startsWith('.'),
    httpOnly: raw.httpOnly === true,
    name: raw.name.trim(),
    path: typeof raw.path === 'string' && raw.path.trim() ? raw.path.trim() : '/',
    sameSite: normalizeSameSite(raw.sameSite),
    secure: raw.secure !== false,
    session: expirationDate === undefined || raw.session === true,
    storeId: null,
    value: raw.value,
  }
  if (expirationDate !== undefined && raw.session !== true) {
    cookie.expirationDate = expirationDate
  }
  return cookie
}

function parseCookieHeader(text: string): ExportedCookie[] {
  const cookies: ExportedCookie[] = []
  for (const part of text.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) {
      continue
    }
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (!name || !value) {
      continue
    }
    cookies.push({
      domain: '.douyin.com',
      hostOnly: false,
      httpOnly: name === 'sessionid' || name === 'sessionid_ss' || name === 'sid_tt',
      name,
      path: '/',
      sameSite: 'lax',
      secure: true,
      session: true,
      storeId: null,
      value,
    })
  }
  return cookies
}

function parseCookies(text: string): ExportedCookie[] {
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  if (!trimmed) {
    throw new Error('Cookie 内容为空')
  }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed = parseJsonFlexible(trimmed, 'Cookie 内容') as unknown
    let items: unknown[]
    if (Array.isArray(parsed)) {
      items = parsed
    } else if (typeof parsed === 'object' && parsed !== null) {
      const object = parsed as Record<string, unknown>
      if (Array.isArray(object.cookies)) {
        items = object.cookies
      } else if (typeof object.cookie === 'string') {
        return parseCookieHeader(object.cookie)
      } else {
        items = Object.entries(object)
          .filter(([, value]) => typeof value === 'string')
          .map(([name, value]) => ({ name, value }))
      }
    } else {
      throw new Error('无法识别的 Cookie JSON 格式')
    }

    const cookies = items.map(normalizeCookieItem).filter((item): item is ExportedCookie => !!item)
    if (cookies.length === 0) {
      throw new Error('没有解析到有效 Cookie（需要包含 name 和 value 字段）')
    }
    return cookies
  }

  return parseCookieHeader(trimmed)
}

function readInput(inputPath: string): string {
  if (inputPath === '-') {
    return readFileSync(0, 'utf8')
  }
  if (!existsSync(inputPath)) {
    throw new Error(`找不到 Cookie 文件：${inputPath}`)
  }
  return readFileSync(inputPath, 'utf8')
}

function configuredNames(): string[] {
  try {
    return (loadAccountsConfig()?.accounts ?? []).map(readAccountName)
  } catch {
    return []
  }
}

function main(): void {
  const accountName = process.argv[2]?.trim()
  const inputPath = process.argv[3]?.trim()

  if (!accountName || !inputPath) {
    console.error('用法：bun scripts/import-cookie.ts <账号名> <Cookie文件路径|->')
    console.error('示例：bun scripts/import-cookie.ts 我的账号 cookies.json')
    console.error('      cat cookies.json | bun scripts/import-cookie.ts 我的账号 -')
    process.exitCode = 1
    return
  }

  let cookies: ExportedCookie[]
  try {
    cookies = parseCookies(readInput(inputPath))
  } catch (error) {
    console.error(`❌ 解析 Cookie 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }

  const session = cookies.find((cookie) => cookie.name === 'sessionid' && cookie.value.trim())
  if (!session) {
    console.error('❌ Cookie 中缺少 sessionid，可能不是抖音登录后的 Cookie，已取消导入。')
    console.error(
      '   请在已登录抖音创作者中心的浏览器中重新导出，或改用扫码登录：bun scripts/login-qr.ts 账号名',
    )
    process.exitCode = 1
    return
  }

  const cookieFile = join('data', 'cookies', `${accountName}.json`)
  mkdirSync(join('data', 'cookies'), { recursive: true })
  writeFileSync(cookieFile, JSON.stringify(cookies, null, 2), { encoding: 'utf8', mode: 0o600 })

  console.log(`✅ 已导入 ${cookies.length} 条 Cookie：${cookieFile}`)
  console.log(`   sessionid：${session.value.length} 位（${session.domain}）`)

  const names = configuredNames()
  if (names.length > 0 && !names.includes(accountName)) {
    console.log(`\n提示：账号「${accountName}」还没写进配置（已配置：${names.join('、')}）`)
    console.log(`   可在 accounts.json 中加入 ["${accountName}"] 或运行 bun run setup`)
  }

  console.log('\n下一步：')
  console.log(`   bun run doctor                 检查环境与登录态`)
  console.log(`   bun run verify "${accountName}"   校验登录是否有效`)
  console.log(`   bun start --account "${accountName}"`)
}

main()
