// spark-board.ts - 火花看板与完整控制面板。
// 支持查看数据、运行续火/校验/抓取/扫码登录任务、实时日志、编辑账号与全局设置。
// 用法：bun scripts/spark-board.ts
// 安全：默认只监听 127.0.0.1；对外暴露时请设置 SPARK_BOARD_TOKEN 或通过反向代理加认证。
import 'dotenv/config'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { Database } from 'bun:sqlite'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import {
  ACCOUNTS_FILE_NAME,
  loadAccountsConfig,
  parseNameList,
  readAccountName,
  type RawAccountConfig,
} from '../src/config'
import { resolveAccountStatuses, type AccountStatusSummary } from '../src/account-status'
import { bunExecutable, lanPageUrls, withVirtualDisplay } from '../src/runtime'
import { renderBoardPage, type ArtifactInfo, type FriendSeries, type RunEntry } from './board-page'

dayjs.extend(utc)
dayjs.extend(timezone)

const DB_PATH = process.env.SPARK_DB_PATH || 'data/spark.db'
const RUNS_PATH = process.env.SPARK_RUNS_PATH || 'data/runs.jsonl'
const ARTIFACT_DIRECTORY = 'artifacts'
const SCHEDULE_PATH = process.env.SPARK_SCHEDULE_PATH || 'data/schedule.json'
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
  enabled: boolean
  targetMode: 'auto' | 'static'
  targetNames: string[]
  targetExclude: string[]
  messageTemplate: string
}

interface ScheduleConfig {
  enabled: boolean
  time: string
  account: string | null
  lastRunDate: string | undefined
  lastRunAt: string | undefined
  lastResult: string | undefined
}

interface ScheduleInfo extends ScheduleConfig {
  nextRunAt: string | null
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
    enabled: raw.enabled !== false,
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

function saveAccountsList(accountsInput: unknown[]): RawAccountConfig[] {
  const loaded = loadAccountsConfig()
  if (loaded !== null && loaded.source !== ACCOUNTS_FILE_NAME) {
    throw new HttpError(
      409,
      `当前账号配置来自 ${loaded.source}，面板不能直接写入。请运行 bun run setup 迁移到 accounts.json，或直接编辑该配置。`,
    )
  }

  const existing = loaded?.accounts ?? []
  const byName = new Map<string, RawAccountConfig>()
  for (const raw of existing) {
    byName.set(readAccountName(raw), raw)
  }

  const result: RawAccountConfig[] = []
  const seen = new Set<string>()

  for (const item of accountsInput) {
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

    if (typeof obj.enabled === 'boolean') {
      if (obj.enabled) {
        delete raw.enabled
      } else {
        raw.enabled = false
      }
    }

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
  return result
}

async function handleSaveAccounts(request: Request): Promise<Response> {
  const body = await readJsonBody(request)
  if (!Array.isArray(body.accounts)) {
    throw new HttpError(400, 'accounts 必须是数组')
  }
  const result = saveAccountsList(body.accounts)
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

function applySettingsPayload(body: Record<string, unknown>): Record<string, string | undefined> {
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

  return updates
}

async function handleSaveSettings(request: Request): Promise<Response> {
  const body = await readJsonBody(request)
  updateEnvFile(applySettingsPayload(body))
  return Response.json({ ok: true, settings: handleGetSettings() })
}

function buildBackupPayload(): Record<string, unknown> {
  const loaded = loadAccountsConfig()
  const accounts: EditableAccount[] = (loaded?.accounts ?? []).map((raw) => ({
    name: readAccountName(raw),
    enabled: raw.enabled !== false,
    targetMode: raw.targetMode === 'static' ? 'static' : 'auto',
    targetNames: rawNameList(raw.targetNames),
    targetExclude: rawNameList(raw.targetExclude),
    messageTemplate: typeof raw.messageTemplate === 'string' ? raw.messageTemplate : '',
  }))

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    accounts,
    settings: {
      messageTemplate: process.env.SPARK_MESSAGE_TEMPLATE ?? '',
      playwrightHeadless: process.env.PLAYWRIGHT_HEADLESS !== 'false',
      sparkDailyDigest: process.env.SPARK_DAILY_DIGEST !== 'false',
    },
  }
}

function handleExportBackup(): Response {
  return new Response(JSON.stringify(buildBackupPayload(), null, 2), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="dy-spark-backup.json"',
      'cache-control': 'no-store',
    },
  })
}

async function handleImportBackup(request: Request): Promise<Response> {
  const body = await readJsonBody(request)
  if (!Array.isArray(body.accounts)) {
    throw new HttpError(400, '备份文件缺少 accounts 数组')
  }
  const result = saveAccountsList(body.accounts)

  if (
    typeof body.settings === 'object' &&
    body.settings !== null &&
    !Array.isArray(body.settings)
  ) {
    const settings = body.settings as Record<string, unknown>
    const updates: Record<string, string | undefined> = {}
    if (typeof settings.messageTemplate === 'string') {
      updates.SPARK_MESSAGE_TEMPLATE = settings.messageTemplate.trim()
    }
    if (typeof settings.playwrightHeadless === 'boolean') {
      updates.PLAYWRIGHT_HEADLESS = settings.playwrightHeadless ? 'true' : 'false'
    }
    if (typeof settings.sparkDailyDigest === 'boolean') {
      updates.SPARK_DAILY_DIGEST = settings.sparkDailyDigest ? 'true' : 'false'
    }
    if (Object.keys(updates).length > 0) {
      updateEnvFile(updates)
    }
  }

  return Response.json({ ok: true, count: result.length })
}

function loadArtifacts(limit = 12): ArtifactInfo[] {
  if (!existsSync(ARTIFACT_DIRECTORY)) {
    return []
  }
  try {
    return readdirSync(ARTIFACT_DIRECTORY, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(png|jpe?g|webp)$/i.test(entry.name))
      .map((entry) => {
        const info = statSync(join(ARTIFACT_DIRECTORY, entry.name))
        return { name: entry.name, size: info.size, mtime: info.mtimeMs }
      })
      .sort((left, right) => right.mtime - left.mtime)
      .slice(0, limit)
  } catch {
    return []
  }
}

function artifactContentType(name: string): string {
  if (/\.jpe?g$/i.test(name)) {
    return 'image/jpeg'
  }
  if (/\.webp$/i.test(name)) {
    return 'image/webp'
  }
  return 'image/png'
}

function serveArtifact(rawName: string): Response {
  let name: string
  try {
    name = decodeURIComponent(rawName)
  } catch {
    return new Response('not found', { status: 404 })
  }
  if (
    !name ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    !/\.(png|jpe?g|webp)$/i.test(name)
  ) {
    return new Response('not found', { status: 404 })
  }
  const filePath = join(ARTIFACT_DIRECTORY, name)
  if (!existsSync(filePath)) {
    return new Response('not found', { status: 404 })
  }
  return new Response(readFileSync(filePath), {
    headers: {
      'content-type': artifactContentType(name),
      'cache-control': 'no-store',
    },
  })
}

function defaultSchedule(): ScheduleConfig {
  return {
    enabled: false,
    time: '00:10',
    account: null,
    lastRunDate: undefined,
    lastRunAt: undefined,
    lastResult: undefined,
  }
}

function loadSchedule(): ScheduleConfig {
  const base = defaultSchedule()
  if (!existsSync(SCHEDULE_PATH)) {
    return base
  }
  try {
    const parsed = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8')) as Record<string, unknown>
    const time =
      typeof parsed.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(parsed.time)
        ? parsed.time
        : base.time
    return {
      enabled: parsed.enabled === true,
      time,
      account:
        typeof parsed.account === 'string' && parsed.account.trim() ? parsed.account.trim() : null,
      lastRunDate: typeof parsed.lastRunDate === 'string' ? parsed.lastRunDate : undefined,
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : undefined,
      lastResult: typeof parsed.lastResult === 'string' ? parsed.lastResult : undefined,
    }
  } catch {
    return base
  }
}

function saveSchedule(schedule: ScheduleConfig): void {
  mkdirSync(dirname(SCHEDULE_PATH), { recursive: true })
  writeFileSync(SCHEDULE_PATH, `${JSON.stringify(schedule, null, 2)}\n`, 'utf8')
}

function beijingNow(): { date: string; time: string } {
  const now = dayjs().tz('Asia/Shanghai')
  return { date: now.format('YYYY-MM-DD'), time: now.format('HH:mm') }
}

function calculateNextRun(time: string, enabled: boolean): string | null {
  if (!enabled) {
    return null
  }
  const [hourText, minuteText] = time.split(':')
  const hour = Number(hourText ?? 0)
  const minute = Number(minuteText ?? 0)
  const now = dayjs().tz('Asia/Shanghai')
  let next = now.startOf('day').add(hour, 'hour').add(minute, 'minute')
  if (!next.isAfter(now)) {
    next = next.add(1, 'day')
  }
  return next.toISOString()
}

function serializeSchedule(schedule: ScheduleConfig): ScheduleInfo {
  return {
    ...schedule,
    nextRunAt: calculateNextRun(schedule.time, schedule.enabled),
  }
}

function handleGetSchedule(): Response {
  return Response.json(serializeSchedule(loadSchedule()))
}

async function handleSaveSchedule(request: Request): Promise<Response> {
  const body = await readJsonBody(request)
  const current = loadSchedule()
  const time = typeof body.time === 'string' ? body.time.trim() : current.time
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new HttpError(400, '定时时间格式必须是 HH:MM（24 小时制）')
  }
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : current.enabled
  let account: string | null = current.account
  if (body.account === null || body.account === '') {
    account = null
  } else if (typeof body.account === 'string') {
    const name = body.account.trim()
    const target = resolveAccountStatuses().accounts.find((item) => item.name === name)
    if (!target) {
      throw new HttpError(400, `找不到账号：${name}`)
    }
    if (!target.enabled) {
      throw new HttpError(400, `账号「${name}」已禁用，请先启用或选择全部已启用账号`)
    }
    account = name
  }

  const next: ScheduleConfig = { ...current, enabled, time, account }
  saveSchedule(next)
  return Response.json({ ok: true, schedule: serializeSchedule(next) })
}

let scheduleBusy = false

async function checkSchedule(): Promise<void> {
  if (scheduleBusy) {
    return
  }
  const schedule = loadSchedule()
  if (!schedule.enabled) {
    return
  }
  const now = beijingNow()
  if (now.time !== schedule.time || schedule.lastRunDate === now.date) {
    return
  }
  if (currentJob?.status === 'running') {
    return
  }
  scheduleBusy = true
  try {
    schedule.lastRunDate = now.date
    schedule.lastRunAt = new Date().toISOString()
    schedule.lastResult = 'running'
    saveSchedule(schedule)
    await startJob('run', schedule.account)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    schedule.lastResult = `failed: ${message}`.slice(0, 200)
    saveSchedule(schedule)
    console.error(`[定时任务] 启动失败：${message}`)
  } finally {
    scheduleBusy = false
  }
}

function updateScheduleResult(status: string): void {
  try {
    const schedule = loadSchedule()
    if (!schedule.lastRunAt) {
      return
    }
    schedule.lastResult = status
    saveSchedule(schedule)
  } catch {
    // 忽略定时状态写入失败，不影响主任务
  }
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

  const targetAccount = account ? summary.accounts.find((item) => item.name === account) : undefined
  if (type === 'run') {
    if (targetAccount && !targetAccount.enabled) {
      throw new HttpError(400, `账号「${account}」已禁用，请先启用后再续火`)
    }
    if (
      !account &&
      summary.accounts.length > 0 &&
      summary.accounts.every((item) => !item.enabled)
    ) {
      throw new HttpError(400, '所有账号都已禁用，请先启用至少一个账号')
    }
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
    if (job.type === 'run') {
      updateScheduleResult(job.status)
    }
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

      if (url.pathname === '/api/backup' && request.method === 'GET') {
        return handleExportBackup()
      }

      if (url.pathname === '/api/backup/import' && request.method === 'POST') {
        return await handleImportBackup(request)
      }

      if (url.pathname === '/api/schedule' && request.method === 'GET') {
        return handleGetSchedule()
      }

      if (url.pathname === '/api/schedule' && request.method === 'POST') {
        return await handleSaveSchedule(request)
      }

      if (url.pathname === '/api/artifacts' && request.method === 'GET') {
        return Response.json({ artifacts: loadArtifacts() })
      }

      if (url.pathname.startsWith('/api/artifacts/') && request.method === 'GET') {
        return serveArtifact(url.pathname.slice('/api/artifacts/'.length))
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
            enabled: account.enabled,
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
            artifacts: loadArtifacts(),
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
setInterval(() => {
  void checkSchedule()
}, 15000)
void checkSchedule()
