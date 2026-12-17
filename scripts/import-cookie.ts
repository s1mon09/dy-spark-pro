// 从本地 Cookie-Editor 导出的 JSON 导入登录态，跳过机房 IP 扫码风控。
//
// 用法：
//   bun scripts/import-cookie.ts <Cookie-Editor导出的.json> [账号名]
//   账号名省略时取 .env 第一个账号名，没有则用「默认账号」
//
// 说明：在你日常浏览器登录抖音后，用 Cookie-Editor 插件 Export(JSON) 得到文件，
//       本脚本把字段规范化成本项目格式并写入 data/cookies/<账号名>.json。
import 'dotenv/config'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadAccountsConfig, resolveDefaultAccountName } from '../src/config'

interface RawCookie {
  name?: unknown
  value?: unknown
  domain?: unknown
  path?: unknown
  httpOnly?: unknown
  secure?: unknown
  sameSite?: unknown
  expirationDate?: unknown
}

function resolveAccountName(): string {
  const fromArg = process.argv[3]?.trim()
  if (fromArg) return fromArg
  try {
    const loaded = loadAccountsConfig()
    const names = (loaded?.accounts ?? [])
      .map((a) => (typeof a.name === 'string' ? a.name.trim() : ''))
      .filter(Boolean)
    if (names.length > 0) return names[0]!
  } catch {
    // 配置写错时回退默认名，由 doctor / config 给出详细提示
  }
  return resolveDefaultAccountName()
}

const inputFile = process.argv[2]?.trim()
if (!inputFile) {
  console.error('用法：bun scripts/import-cookie.ts <Cookie-Editor导出的.json> [账号名]')
  process.exit(1)
}
if (!existsSync(inputFile)) {
  console.error(`找不到文件：${inputFile}`)
  process.exit(1)
}

let raw: unknown
try {
  raw = JSON.parse(readFileSync(inputFile, 'utf8'))
} catch (error) {
  console.error(`解析 JSON 失败：${(error as Error).message}`)
  process.exit(1)
}

if (!Array.isArray(raw)) {
  console.error('Cookie 文件应是 JSON 数组（Cookie-Editor 导出的格式）')
  process.exit(1)
}

const normalizeSameSite = (v: unknown): 'no_restriction' | 'lax' | 'strict' | 'unspecified' => {
  if (v === 'no_restriction' || v === 'None') return 'no_restriction'
  if (v === 'strict' || v === 'Strict') return 'strict'
  if (v === 'lax' || v === 'Lax') return 'lax'
  return 'unspecified'
}

const cookies = (raw as RawCookie[]).flatMap((c) => {
  if (
    !c ||
    typeof c.name !== 'string' ||
    !c.name ||
    typeof c.value !== 'string' ||
    c.value === ''
  ) {
    return []
  }
  const domain = typeof c.domain === 'string' ? c.domain : '.douyin.com'
  const expirationDate =
    typeof c.expirationDate === 'number' && c.expirationDate > 0 ? c.expirationDate : undefined
  return [
    {
      domain,
      expirationDate,
      hostOnly: !domain.startsWith('.'),
      httpOnly: Boolean(c.httpOnly),
      name: c.name,
      path: typeof c.path === 'string' ? c.path : '/',
      sameSite: normalizeSameSite(c.sameSite),
      secure: Boolean(c.secure),
      session: expirationDate === undefined,
      storeId: null,
      value: c.value,
    },
  ]
})

if (cookies.length === 0) {
  console.error('未从文件中解析出任何有效 Cookie（需含 name 与 value 字段）')
  process.exit(1)
}

const hasSession = cookies.some((c) => c.name === 'sessionid' && c.value)
const accountName = resolveAccountName()
const outDir = join('data', 'cookies')
const outFile = join(outDir, `${accountName}.json`)
mkdirSync(outDir, { recursive: true })
writeFileSync(outFile, JSON.stringify(cookies, null, 2), { encoding: 'utf8', mode: 0o600 })

console.log(`已导入 ${cookies.length} 条 Cookie：${outFile}`)
console.log(`包含 sessionid：${hasSession ? '是' : '否'}`)
if (!hasSession) {
  console.warn(
    '⚠ 未找到 sessionid，登录态可能无效。请确认导出时已登录抖音，并用 bun scripts/test-cookie.ts 验证。',
  )
}
console.log('\n下一步：')
console.log(`   1. bun scripts/test-cookie.ts "${outFile}"   验证登录态`)
console.log('   2. bun scripts/verify-accounts.ts            验证私信页')
console.log('   3. bun run doctor                           环境与登录态体检')
