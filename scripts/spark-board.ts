// spark-board.ts - 火花看板与完整控制面板。
// 支持查看数据、运行续火/校验/抓取/扫码登录任务、实时日志、编辑账号与全局设置。
// 用法：bun scripts/spark-board.ts
// 安全：默认只监听 127.0.0.1；对外暴露时请设置 SPARK_BOARD_TOKEN 或通过反向代理加认证。
import 'dotenv/config'
import { Database } from 'bun:sqlite'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import {
  ACCOUNTS_FILE_NAME,
  loadAccountsConfig,
  parseNameList,
  readAccountName,
  type RawAccountConfig,
} from '../src/config'
import { resolveAccountStatuses, type AccountStatusSummary } from '../src/account-status'
import { bunExecutable, lanPageUrls, withVirtualDisplay } from '../src/runtime'
import { renderBoardPage, type FriendSeries, type RunEntry } from './board-page'

const DB_PATH = process.env.SPARK_DB_PATH || 'data/spark.db'
const RUNS_PATH = process.env.SPARK_RUNS_PATH || 'data/runs.jsonl'
const PORT = Number(process.env.SPARK_BOARD_PORT ?? 8095)
const HOST = process.env.SPARK_BOARD_HOST ?? '127.0.0.1'
const BOARD_TOKEN = process.env.SPARK_BOARD_TOKEN?.trim() ?? ''

interface Row {
  day: string
  account: string
  friend: string
  days: number | null
  raw: string
}

interface EditableAccount {
  name: string
  targetMode: 'auto' | 'static'
  targetNames: string[]
  targetExclude: string[]
  messageTemplate: string
}

type JobType = 'run' | 'verify' | 'collect' | 'login' | 'loginAll'
type JobStatus = 'running' | 'success' | 'failed' | 'stopped'

interface InternalJob {
  id: number
  type: JobType
  typeLabel: string
  account: string | null
  status: JobStatus
  startedAt: number
  finishedAt: number | undefined
  exitCode: number | null | undefined
  logs: string
  command: string
  loginUrls: string[] | undefined
  stopRequested: boolean
  child: ChildProcess | undefined
}

interface JobInfo {
  id: number
  type: JobType
  typeLabel: string
  account: string | null
  status: JobStatus
  startedAt: number
  finishedAt: number | null
  exitCode: number | null
  logs: string
  command: string
  loginUrls: string[]
}

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'HttpError'
  }
}

let jobCounter = 0
let currentJob: InternalJob | null = null
const MAX_LOG_LENGTH = 60000

function loadRuns(limit = 30): RunEntry[] {
  if (!existsSync(RUNS_PATH)) {
    return []
  }

  try {
    const lines = readFileSync(RUNS_PATH, 'utf8').trim().split('\n').filter(Boolean).slice(-limit)
    const runs: RunEntry[] = []

    for (const line of lines) {
      try {
        const value = JSON.parse(line) as Partial<RunEntry>

        if (typeof value.ts !== 'string' || typeof value.account !== 'string') {
          continue
        }

        runs.push({
          ts: value.ts,
          account: value.account,
          captured: Number(value.captured ?? 0),
          targets: Number(value.targets ?? 0),
          sent: Number(value.sent ?? 0),
          missing: Array.isArray(value.missing) ? value.missing : [],
          failed: Array.isArray(value.failed) ? value.failed : [],
          retried: Array.isArray(value.retried) ? value.retried : [],
          anomalies: Array.isArray(value.anomalies) ? value.anomalies : [],
          durationSec: Number(value.durationSec ?? 0),
        })
      } catch {
        // 跳过写了一半的坏行
      }
    }

    return runs
  } catch {
    return []
  }
}

function loadSeries(): { series: FriendSeries[]; days: string[] } {
  if (!existsSync(DB_PATH)) {
    return { series: [], days: [] }
  }

  const db = new Database(DB_PATH, { readonly: true })

  try {
    const rows = db
      .query<Row, []>(
        `SELECT day, account, friend, days, raw
         FROM spark_history
         ORDER BY day ASC, friend ASC`,
      )
      .all()

    const allDays = [...new Set(rows.map((row) => row.day))].sort()
    const recentDays = allDays.slice(-30)
    const keep = new Set(recentDays)
    const byKey = new Map<string, FriendSeries>()

    for (const row of rows) {
      if (!keep.has(row.day)) {
        continue
      }

      const key = `${row.account}\u0001${row.friend}`
      const entry = byKey.get(key) ?? { account: row.account, friend: row.friend, points: [] }
      entry.points.push({ day: row.day, days: row.days, raw: row.raw })
      byKey.set(key, entry)
    }

    const series = [...byKey.values()].sort((left, right) => {
      const leftDays = [...left.points].reverse().find((point) => point.days !== null)?.days ?? -1
      const rightDays = [...right.points].reverse().find((point) => point.days !== null)?.days ?? -1
      if (rightDays !== leftDays) {
        return rightDays - leftDays
      }
      return `${left.account}${left.friend}`.localeCompare(`${right.account}${right.friend}`)
    })

    return { series, days: recentDays }
  } finally {
    db.close()
  }
}

function normalizeSelected(
  value: string | null,
  statusSummary: AccountStatusSummary,
): string | null {
  if (!value) {
    return null
  }
  const trimmed = value.trim()
  if (!trimmed) {
    return null
  }
  const { series } = loadSeries()
  const allowed = new Set<string>([
    ...statusSummary.accounts.map((account) => account.name),
    ...series.map((item) => item.account),
  ])
  return allowed.has(trimmed) ? trimmed : null
}

function rawNameList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map((item) => item.trim())
  }
  if (typeof value === 'string') {
    return value
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}

function configEditability(summary: AccountStatusSummary): {
  editable: boolean
  reason: string | undefined
} {
  if (summary.error) {
    return { editable: false, reason: '账号配置解析失败，请先修复配置后再编辑' }
  }
  if (summary.source === null || summary.source === ACCOUNTS_FILE_NAME) {
    return { editable: true, reason: undefined }
  }
  return {
    editable: false,
    reason: `当前账号配置来自 ${summary.source}，面板不会直接修改它。请运行 bun run setup 迁移到 accounts.json，或直接编辑对应配置。`,
  }
}

function handleGetConfig(): Response {
  let loaded: ReturnType<typeof loadAccountsConfig> = null
  let loadError: string | undefined
  try {
    loaded = loadAccountsConfig()
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error)
  }
  const editable = loaded === null || loaded.source === ACCOUNTS_FILE_NAME
  const reason = loadError
    ? `账号配置解析失败：${loadError}`
    : editable
      ? undefined
      : `当前账号配置来自 ${loaded?.source ?? '未知来源'}，面板不会直接修改它。请运行 bun run setup 迁移到 accounts.json。`

  const accounts: EditableAccount[] = (loaded?.accounts ?? []).map((raw) => ({
    name: readAccountName(raw),
    targetMode: raw.targetMode === 'static' ? 'static' : 'auto',
    targetNames: rawNameList(raw.targetNames),
    targetExclude: rawNameList(raw.targetExclude),
    messageTemplate: typeof raw.messageTemplate === 'string' ? raw.messageTemplate : '',
  }))

  return Response.json({
    source: loaded?.source ?? null,
    editable: editable && !loadError,
    reason,
    accounts,
  })
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (!text.trim()) {
    return {}
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // fallthrough
  }
  throw new HttpError(400, '请求内容不是合法的 JSON 对象')
}

async function handleSaveAccounts(request: Request): Promise<Response> {
  const body = await readJsonBody(request)
  const loaded = loadAccountsConfig()
  if (loaded !== null && loaded.source !== ACCOUNTS_FILE_NAME) {
    throw new HttpError(
      409,
      `当前账号配置来自 ${loaded.source}，面板不能直接写入。请运行 bun run setup 迁移到 accounts.json，或直接编辑该配置。`,
    )
  }
  if (!Array.isArray(body.accounts)) {
    throw new HttpError(400, 'accounts 必须是数组')
  }

  const existing = loaded?.accounts ?? []
  const byName = new Map<string, RawAccountConfig>()
  for (const raw of existing) {
    byName.set(readAccountName(raw), raw)
  }

  const result: RawAccountConfig[] = []
  const seen = new Set<string>()

  for (const item of body.accounts) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HttpError(400, '账号项必须是对象')
    }
    const obj = item as Record<string, unknown>
    const name = typeof obj.name === 'string' ? obj.name.trim() : ''
    if (!name) {
      throw new HttpError(400, '账号名不能为空')
    }
    if (seen.has(name)) {
      throw new HttpError(400, `账号名重复：${name}`)
    }
    seen.add(name)

    const mode = obj.targetMode === 'auto' || obj.targetMode === 'static' ? obj.targetMode : null
    if (!mode) {
      throw new HttpError(400, `账号「${name}」的续火模式必须是 auto 或 static`)
    }

    const originalName =
      typeof obj.originalName === 'string' && obj.originalName.trim()
        ? obj.originalName.trim()
        : name
    const previous = byName.get(originalName) ?? byName.get(name)
    const raw: RawAccountConfig = previous ? { ...previous } : {}
    raw.name = name
    raw.targetMode = mode

    if (mode === 'static') {
      const targets = parseNameList(obj.targetNames ?? [], `账号「${name}」的 targetNames`)
      if (targets.length === 0) {
        throw new HttpError(400, `账号「${name}」是 static 模式，至少需要填写一个好友名`)
      }
      raw.targetNames = targets
      delete raw.targetExclude
    } else {
      const exclude = parseNameList(obj.targetExclude ?? [], `账号「${name}」的 targetExclude`)
      if (exclude.length > 0) {
        raw.targetExclude = exclude
      } else {
        delete raw.targetExclude
      }
      delete raw.targetNames
    }

    const template = typeof obj.messageTemplate === 'string' ? obj.messageTemplate.trim() : ''
    if (template) {
      raw.messageTemplate = template
    } else {
      delete raw.messageTemplate
    }

    result.push(raw)
  }

  writeFileSync(ACCOUNTS_FILE_NAME, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  return Response.json({ ok: true, count: result.length })
}

function handleGetSettings(): Response {
  return Response.json({
    messageTemplate: process.env.SPARK_MESSAGE_TEMPLATE ?? '',
    playwrightHeadless: process.env.PLAYWRIGHT_HEADLESS !== 'false',
    sparkDailyDigest: process.env.SPARK_DAILY_DIGEST !== 'false',
    barkPushUrlConfigured: Boolean(process.env.BARK_PUSH_URL?.trim()),
    barkNotifyCommandConfigured: Boolean(process.env.BARK_NOTIFY_COMMAND?.trim()),
  })
}

function formatEnvValue(value: string): string {
  const normalized = value.replace(/\r?\n/g, '\\n')
  if (normalized === '') {
    return ''
  }
  if (normalized.includes('#') || normalized !== normalized.trim()) {
    return `"${normalized.replace(/"/g, '\\"')}"`
  }
  return normalized
}

function updateEnvFile(updates: Record<string, string | undefined>): void {
  const envPath = '.env'
  const lines = existsSync(envPath) ? readFileSync(envPath, 'utf8').split(/\r?\n/) : []
  const keys = new Set(Object.keys(updates))
  const kept = lines.filter((line) => {
    const matched = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
    return !(matched && keys.has(matched[1]!))
  })

  while (kept.length > 0 && kept[kept.length - 1] === '') {
    kept.pop()
  }

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) {
      continue
    }
    kept.push(`${key}=${formatEnvValue(value)}`)
  }

  writeFileSync(envPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8')

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value.replace(/\r?\n/g, '\\n')
    }
  }
}

async function handleSaveSettings(request: Request): Promise<Response> {
  const body = await readJsonBody(request)
  const updates: Record<string, string | undefined> = {}

  if (typeof body.messageTemplate === 'string') {
    updates.SPARK_MESSAGE_TEMPLATE = body.messageTemplate.trim()
  }
  if (body.clearBarkPush === true) {
    updates.BARK_PUSH_URL = undefined
  } else if (typeof body.barkPushUrl === 'string' && body.barkPushUrl.trim()) {
    updates.BARK_PUSH_URL = body.barkPushUrl.trim()
  }
  if (typeof body.playwrightHeadless === 'boolean') {
    updates.PLAYWRIGHT_HEADLESS = body.playwrightHeadless ? 'true' : 'false'
  }
  if (typeof body.sparkDailyDigest === 'boolean') {
    updates.SPARK_DAILY_DIGEST = body.sparkDailyDigest ? 'true' : 'false'
  }

  updateEnvFile(updates)
  return Response.json({ ok: true, settings: handleGetSettings() })
}

function findFreePort(start: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let port = start
    const attempt = (): void => {
      if (port > start + 30) {
        reject(new HttpError(500, `从 ${start} 开始没有找到可用端口`))
        return
      }
      const server = createServer()
      server.once('error', () => {
        port += 1
        attempt()
      })
      server.listen(port, '0.0.0.0', () => {
        server.close(() => resolve(port))
      })
    }
    attempt()
  })
}

function appendJobLog(job: InternalJob, chunk: string): void {
  job.logs += chunk
  if (job.logs.length > MAX_LOG_LENGTH) {
    job.logs = job.logs.slice(-MAX_LOG_LENGTH)
  }
}

function serializeJob(job: InternalJob): JobInfo {
  return {
    id: job.id,
    type: job.type,
    typeLabel: job.typeLabel,
    account: job.account,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt ?? null,
    exitCode: job.exitCode ?? null,
    logs: job.logs,
    command: job.command,
    loginUrls: job.loginUrls ?? [],
  }
}

async function startJob(typeRaw: unknown, accountRaw: unknown): Promise<JobInfo> {
  const type = typeof typeRaw === 'string' ? (typeRaw as JobType) : ('run' as JobType)
  if (!['run', 'verify', 'collect', 'login', 'loginAll'].includes(type)) {
    throw new HttpError(400, `未知任务类型：${String(typeRaw)}`)
  }
  const account = typeof accountRaw === 'string' && accountRaw.trim() ? accountRaw.trim() : null

  if (currentJob?.status === 'running') {
    throw new HttpError(409, '已有任务正在运行，请先等待完成或停止')
  }

  const summary = resolveAccountStatuses()
  const configured = summary.accounts.map((item) => item.name)

  if (type === 'login') {
    if (!account) {
      throw new HttpError(400, '扫码登录需要指定账号')
    }
    if (configured.length > 0 && !configured.includes(account)) {
      throw new HttpError(400, `找不到账号：${account}`)
    }
  } else if (type === 'loginAll') {
    if (configured.length === 0) {
      throw new HttpError(400, '没有可登录的账号配置')
    }
  } else if (account && configured.length > 0 && !configured.includes(account)) {
    throw new HttpError(400, `找不到账号：${account}`)
  }

  let command = bunExecutable()
  let commandArgs: string[] = []
  let typeLabel = ''
  let loginUrls: string[] | undefined

  if (type === 'run') {
    commandArgs = ['src/main.ts', ...(account ? ['--account', account] : [])]
    typeLabel = account ? `执行续火 · ${account}` : '执行续火（全部账号）'
  } else if (type === 'verify') {
    commandArgs = ['scripts/verify-accounts.ts', ...(account ? [account] : [])]
    typeLabel = account ? `校验登录态 · ${account}` : '校验全部账号登录态'
  } else if (type === 'collect') {
    commandArgs = ['scripts/collect-spark.ts', ...(account ? [account] : [])]
    typeLabel = account ? `抓取火花 · ${account}` : '抓取全部账号火花'
  } else {
    const port = await findFreePort(Number(process.env.QR_PORT ?? 8099))
    commandArgs = [
      'scripts/login-qr.ts',
      ...(type === 'login' ? [account!] : ['--all']),
      String(port),
    ]
    const wrapped = withVirtualDisplay(command, commandArgs)
    command = wrapped.command
    commandArgs = wrapped.args
    typeLabel = type === 'login' ? `扫码登录 · ${account}` : '依次扫码登录全部账号'
    loginUrls = [...lanPageUrls(port), `http://127.0.0.1:${port}/`]
  }

  const job: InternalJob = {
    id: ++jobCounter,
    type,
    typeLabel,
    account,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: undefined,
    exitCode: undefined,
    logs: '',
    command: [command, ...commandArgs].join(' '),
    loginUrls,
    stopRequested: false,
    child: undefined,
  }

  appendJobLog(job, `[启动] ${job.command}\n`)
  if (loginUrls) {
    appendJobLog(job, `扫码页面：${loginUrls.join(' 或 ')}\n`)
  }

  let child: ChildProcess
  try {
    child = spawn(command, commandArgs, {
      cwd: process.cwd(),
      env: process.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new HttpError(
      500,
      `启动任务失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  job.child = child
  currentJob = job

  let settled = false
  const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: string) => {
    if (settled) {
      return
    }
    settled = true
    job.exitCode = code
    job.finishedAt = Date.now()
    if (job.stopRequested) {
      job.status = 'stopped'
    } else if (spawnError) {
      appendJobLog(job, `\n启动任务失败：${spawnError}\n`)
      job.status = 'failed'
    } else {
      job.status = code === 0 ? 'success' : 'failed'
    }
    appendJobLog(job, `\n[任务结束] exit=${code ?? 'null'}${signal ? ` signal=${signal}` : ''}\n`)
    job.child = undefined
  }

  child.stdout?.on('data', (chunk: Buffer | string) => appendJobLog(job, chunk.toString()))
  child.stderr?.on('data', (chunk: Buffer | string) => appendJobLog(job, chunk.toString()))
  child.on('error', (error) => finish(-1, null, error.message))
  child.on('close', (code, signal) => finish(code, signal))

  return serializeJob(job)
}

function stopJob(): boolean {
  const job = currentJob
  if (!job || job.status !== 'running' || !job.child) {
    return false
  }
  job.stopRequested = true
  appendJobLog(job, '\n[停止] 正在停止任务…\n')
  const child = job.child
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, 'SIGINT')
    } else {
      child.kill()
    }
  } catch {
    try {
      child.kill()
    } catch {
      // ignore
    }
  }
  setTimeout(() => {
    if (currentJob !== job || job.status !== 'running' || !job.child) {
      return
    }
    const current = job.child
    appendJobLog(job, '\n[停止] 进程未退出，强制结束…\n')
    try {
      if (process.platform !== 'win32' && current.pid) {
        process.kill(-current.pid, 'SIGKILL')
      } else {
        current.kill('SIGKILL')
      }
    } catch {
      // ignore
    }
  }, 6000)
  return true
}

function isAuthorized(request: Request, url: URL): boolean {
  if (!BOARD_TOKEN) {
    return true
  }
  const headerToken = request.headers.get('x-spark-token') ?? ''
  if (headerToken === BOARD_TOKEN) {
    return true
  }
  return (url.searchParams.get('token') ?? '') === BOARD_TOKEN
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(request) {
    const url = new URL(request.url)
    if (!isAuthorized(request, url)) {
      if (url.pathname.startsWith('/api/')) {
        return Response.json(
          { error: '未授权：请在请求头 X-Spark-Token 或地址参数 ?token= 中提供 SPARK_BOARD_TOKEN' },
          { status: 401 },
        )
      }
      return new Response(
        '需要访问令牌：请在地址后加上 ?token=你的 SPARK_BOARD_TOKEN 再打开本页面。',
        { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } },
      )
    }

    try {
      if (url.pathname === '/api/jobs/current' && request.method === 'GET') {
        return Response.json({ job: currentJob ? serializeJob(currentJob) : null })
      }

      if (url.pathname === '/api/jobs/start' && request.method === 'POST') {
        const body = await readJsonBody(request)
        const job = await startJob(body.type, body.account)
        return Response.json({ ok: true, job })
      }

      if (url.pathname === '/api/jobs/stop' && request.method === 'POST') {
        const stopped = stopJob()
        return Response.json({
          ok: true,
          stopped,
          job: currentJob ? serializeJob(currentJob) : null,
        })
      }

      if (url.pathname === '/api/config' && request.method === 'GET') {
        return handleGetConfig()
      }

      if (url.pathname === '/api/accounts' && request.method === 'POST') {
        return await handleSaveAccounts(request)
      }

      if (url.pathname === '/api/settings' && request.method === 'GET') {
        return handleGetSettings()
      }

      if (url.pathname === '/api/settings' && request.method === 'POST') {
        return await handleSaveSettings(request)
      }

      if (url.pathname === '/api/data' && request.method === 'GET') {
        const statusSummary = resolveAccountStatuses()
        const selected = normalizeSelected(url.searchParams.get('account'), statusSummary)
        const { series, days } = loadSeries()
        return Response.json({
          account: selected,
          days,
          series: selected ? series.filter((item) => item.account === selected) : series,
          accounts: statusSummary.accounts.map((account) => ({
            name: account.name,
            targetMode: account.targetMode,
            loggedIn: account.login.loggedIn,
            nickname: account.meta?.nickname,
            today: account.today,
          })),
          source: statusSummary.source,
          error: statusSummary.error,
        })
      }

      if (url.pathname === '/' && request.method === 'GET') {
        const statusSummary = resolveAccountStatuses()
        const selected = normalizeSelected(url.searchParams.get('account'), statusSummary)
        const { series: allSeries, days } = loadSeries()
        const runs = loadRuns()
        const accountNames = [
          ...statusSummary.accounts.map((account) => account.name),
          ...allSeries.map((item) => item.account),
          ...runs.map((run) => run.account),
        ].filter((name, index, list) => name && list.indexOf(name) === index)
        const edit = configEditability(statusSummary)

        return new Response(
          renderBoardPage({
            selectedAccount: selected,
            source: statusSummary.source,
            configError: statusSummary.error,
            accounts: statusSummary.accounts,
            accountNames,
            allSeries,
            days,
            runs,
            editableAccounts: edit.editable,
            editableReason: edit.reason,
            runsPath: RUNS_PATH,
          }),
          {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
            },
          },
        )
      }

      return new Response('not found', { status: 404 })
    } catch (error) {
      if (error instanceof HttpError) {
        return Response.json({ error: error.message }, { status: error.status })
      }
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      )
    }
  },
})

const loopback = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1'
if (!loopback) {
  console.warn(`⚠️ 看板正在监听非本机地址 ${HOST}，局域网/公网设备都可能访问控制面板。`)
  if (!BOARD_TOKEN) {
    console.warn(
      '⚠️ 未设置 SPARK_BOARD_TOKEN，任何能访问该端口的人都能控制账号与任务，建议设置访问令牌或仅绑定 127.0.0.1。',
    )
  }
}
if (BOARD_TOKEN) {
  console.log('已启用 SPARK_BOARD_TOKEN 访问令牌（首次打开请使用 /?token=你的令牌）')
}
console.log(`火花看板与完整控制面板已启动：http://${HOST}:${PORT}`)
