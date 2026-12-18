// spark-board.ts - 火花看板与账号管理面板（建议仅内网访问）。
// 数据由 src/main.ts 每天写入 data/spark.db、data/runs.jsonl 与 .state/。
// 用法：bun scripts/spark-board.ts
import 'dotenv/config'
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import {
  resolveAccountStatuses,
  type AccountStatus,
  type AccountStatusSummary,
} from '../src/account-status'

const DB_PATH = process.env.SPARK_DB_PATH || 'data/spark.db'
const RUNS_PATH = process.env.SPARK_RUNS_PATH || 'data/runs.jsonl'
const PORT = Number(process.env.SPARK_BOARD_PORT ?? 8095)
const HOST = process.env.SPARK_BOARD_HOST ?? '127.0.0.1'

interface Row {
  day: string
  account: string
  friend: string
  days: number | null
  raw: string
}

interface FriendSeries {
  account: string
  friend: string
  points: Array<{ day: string; days: number | null; raw: string }>
}

interface RunEntry {
  ts: string
  account: string
  captured: number
  targets: number
  sent: number
  missing: string[]
  failed: string[]
  retried: string[]
  anomalies: string[]
  durationSec: number
}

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

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function sparkline(points: Array<{ days: number | null }>): string {
  const values = points.map((point) => point.days)
  const known = values.filter((value): value is number => value !== null)

  if (known.length < 2) {
    return '<span class="muted">数据不足</span>'
  }

  const min = Math.min(...known)
  const max = Math.max(...known)
  const span = max - min || 1
  const width = 160
  const height = 34
  const step = width / (values.length - 1)

  const coords = values
    .map((value, index) => {
      const x = index * step
      const y = value === null ? height : height - ((value - min) / span) * (height - 4) - 2
      return { x, y, value }
    })
    .filter((point) => point.value !== null)

  const path = coords.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ')

  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" class="spark">
    <polyline points="${path}" fill="none" stroke="#ff6f96" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
  </svg>`
}

function formatTodayStatus(account: AccountStatus): string {
  const sentCount = account.today.sent.length
  const time = account.today.autoDoneAt ? account.today.autoDoneAt.slice(11, 16) : ''
  if (account.targetMode === 'auto') {
    if (account.today.autoDone) {
      return `已完成${time ? ` ${time}` : ''}${sentCount > 0 ? ` · 已发 ${sentCount} 人` : ''}`
    }
    return sentCount > 0 ? `进行中 · 已发 ${sentCount} 人` : '今日未执行'
  }

  const total = account.targetNames.length
  if (total > 0 && sentCount >= total) {
    return `已完成 · ${sentCount}/${total} 人`
  }
  return sentCount > 0 ? `进行中 · ${sentCount}/${total > 0 ? total : '?'} 人` : '今日未执行'
}

function loginSummary(account: AccountStatus): string {
  const parts: string[] = []
  if (account.login.profileExists) {
    parts.push('profile')
  }
  const cookieCount = account.login.cookieCount || account.login.inlineCookieCount
  if (cookieCount > 0) {
    parts.push(`Cookie ${cookieCount} 条`)
  }
  return parts.length > 0 ? parts.join(' + ') : '未检测到登录文件'
}

function loginTitle(account: AccountStatus): string {
  return `profile: ${account.login.profileDir}${account.login.profileExists ? '（存在）' : '（不存在）'}\ncookie: ${account.login.cookieFile}${account.login.cookieExists ? `（${account.login.cookieCount} 条）` : '（不存在）'}`
}

function renderAccountCard(account: AccountStatus, selectedAccount: string | null): string {
  const active = selectedAccount === account.name
  const nickname = account.meta?.nickname
  const targetDetail =
    account.targetMode === 'static'
      ? `好友：${account.targetNames.length > 0 ? account.targetNames.join('、') : '未配置'}`
      : `排除：${account.targetExclude.length > 0 ? account.targetExclude.join('、') : '无'}`

  return `<a class="acct${active ? ' active' : ''}" href="?account=${encodeURIComponent(account.name)}">
    <div class="acct-top">
      <div class="acct-name">${escapeHtml(account.name)}</div>
      <span class="tag ${account.login.loggedIn ? 'ok' : 'bad'}">${account.login.loggedIn ? '已登录' : '未登录'}</span>
    </div>
    ${nickname ? `<div class="acct-nick">抖音昵称：${escapeHtml(nickname)}</div>` : ''}
    <div class="acct-row"><span>续火模式</span><b>${account.targetMode === 'auto' ? '自动识别火花好友' : '固定好友名单'}</b></div>
    <div class="acct-row"><span>今日进度</span><b>${escapeHtml(formatTodayStatus(account))}</b></div>
    <div class="acct-row"><span>登录文件</span><b title="${escapeHtml(loginTitle(account))}">${escapeHtml(loginSummary(account))}</b></div>
    <div class="acct-detail">${escapeHtml(targetDetail)}</div>
  </a>`
}

function renderPage(selectedAccount: string | null, statusSummary: AccountStatusSummary): string {
  const { series: allSeries, days } = loadSeries()
  const allowedAccounts = new Set<string>(statusSummary.accounts.map((account) => account.name))
  for (const item of allSeries) {
    allowedAccounts.add(item.account)
  }
  const selected = selectedAccount && allowedAccounts.has(selectedAccount) ? selectedAccount : null

  const series = selected ? allSeries.filter((item) => item.account === selected) : allSeries
  const latestDay = days[days.length - 1] ?? '—'
  const activeCount = series.filter((item) => {
    const last = [...item.points].reverse().find((point) => point.days !== null)
    return last !== undefined
  }).length
  const best = series.reduce<{ friend: string; days: number } | undefined>((acc, item) => {
    const last = [...item.points].reverse().find((point) => point.days !== null)
    if (last?.days == null) {
      return acc
    }
    return !acc || last.days > acc.days ? { friend: item.friend, days: last.days } : acc
  }, undefined)

  const accountNames = [
    ...statusSummary.accounts.map((account) => account.name),
    ...allSeries.map((item) => item.account),
    ...loadRuns().map((run) => run.account),
  ].filter((name, index, list) => name && list.indexOf(name) === index)
  const selectedStatus = selected
    ? statusSummary.accounts.find((account) => account.name === selected)
    : undefined
  const focusStatus = selectedStatus
    ? formatTodayStatus(selectedStatus)
    : `${statusSummary.accounts.filter((account) => account.today.autoDone || account.today.sent.length > 0).length}/${statusSummary.accounts.length} 个今天有进度`

  const tabs = [
    `<a class="pill-btn${selected ? '' : ' active'}" href="/">全部账号</a>`,
    ...accountNames.map(
      (name) =>
        `<a class="pill-btn${selected === name ? ' active' : ''}" href="?account=${encodeURIComponent(name)}">${escapeHtml(name)}</a>`,
    ),
  ].join('\n      ')

  const accountCards = statusSummary.accounts
    .map((account) => renderAccountCard(account, selected))
    .join('\n')

  const rows = series
    .map((item) => {
      const last = [...item.points].reverse().find((point) => point.days !== null)
      const previous = [...item.points]
        .reverse()
        .filter((point) => point.days !== null)
        .at(1)
      const delta =
        last?.days != null && previous?.days != null ? last.days - previous.days : undefined
      const badge =
        last?.days == null
          ? '<span class="tag warn">重燃中</span>'
          : delta === 0
            ? '<span class="tag ok">持平</span>'
            : delta === undefined
              ? ''
              : delta > 0
                ? `<span class="tag ok">+${delta}</span>`
                : `<span class="tag bad">${delta}</span>`

      return `<tr>
        <td><span class="chip">${escapeHtml(item.account)}</span></td>
        <td class="name">${escapeHtml(item.friend)}</td>
        <td class="num">${last?.days ?? '—'}</td>
        <td>${badge}</td>
        <td>${sparkline(item.points)}</td>
        <td class="muted">${escapeHtml(last?.raw ?? '')}</td>
      </tr>`
    })
    .join('\n')

  const runs = loadRuns()
  const visibleRuns = selected ? runs.filter((run) => run.account === selected) : runs
  const runRows = [...visibleRuns]
    .reverse()
    .map((run) => {
      const problems = [...run.missing, ...run.failed]
      const status =
        problems.length > 0
          ? '<span class="tag bad">有漏发</span>'
          : run.anomalies.length > 0
            ? '<span class="tag warn">有异常</span>'
            : '<span class="tag ok">正常</span>'
      const detail = [
        problems.length > 0 ? `漏发：${problems.join('、')}` : '',
        run.retried.length > 0 ? `补跑：${run.retried.join('、')}` : '',
        run.anomalies.length > 0 ? `异常：${run.anomalies.join('；')}` : '',
      ]
        .filter(Boolean)
        .join(' · ')

      return `<tr>
        <td class="muted nowrap">${escapeHtml(run.ts)}</td>
        <td><span class="chip">${escapeHtml(run.account)}</span></td>
        <td>${status}</td>
        <td class="num" style="font-size:15px">${run.sent}/${run.targets}</td>
        <td>${run.captured}</td>
        <td>${run.durationSec}s</td>
        <td class="muted">${escapeHtml(detail || '—')}</td>
      </tr>`
    })
    .join('\n')

  const sourceLabel = statusSummary.source
    ? `配置来源：${statusSummary.source}`
    : '配置来源：旧版单账号'
  const configAlert = statusSummary.error
    ? `<div class="alert"><b>账号配置解析失败：</b>${escapeHtml(statusSummary.error)}<br>请运行 <code>bun run config</code> 查看详情，或运行 <code>bun run setup</code> 重新生成配置。</div>`
    : ''

  const emptyFriends = selected
    ? '<div class="empty">该账号还没有火花数据，等下一次续火跑完就会出现。</div>'
    : '<div class="empty">还没有数据，等今晚的任务跑完就有了；也可以先运行 bun run collect 抓取一次。</div>'
  const emptyRuns = selected
    ? '<div class="empty">该账号还没有运行记录。</div>'
    : '<div class="empty">还没有运行记录，下一次跑完就会出现。</div>'

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="refresh" content="120" />
<title>dy-spark-pro · 火花看板</title>
<style>
  :root {
    color-scheme: dark;
    --rose: #ff6f96;
    --rose-soft: rgba(255, 111, 150, .13);
    --card: rgba(255, 255, 255, .045);
    --card-hover: rgba(255, 255, 255, .065);
    --border: rgba(255, 255, 255, .085);
    --text: #ededf5;
    --muted: #8d8da8;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 28px 18px 64px; color: var(--text);
    background:
      radial-gradient(1000px 520px at 12% -12%, rgba(255, 111, 150, .16) 0%, rgba(18, 18, 26, 0) 55%),
      radial-gradient(800px 500px at 100% 0%, rgba(94, 130, 255, .1) 0%, rgba(18, 18, 26, 0) 50%),
      linear-gradient(180deg, #14141d 0%, #0c0c12 100%);
    background-attachment: fixed;
    font-family: -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  a { color: inherit; text-decoration: none; }
  .wrap { max-width: 1080px; margin: 0 auto; }
  .top { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 22px; }
  .brand { font-size: 12px; letter-spacing: 1.5px; color: var(--rose); font-weight: 600; margin-bottom: 6px; }
  h1 { font-size: 24px; margin: 0 0 6px; letter-spacing: .3px; }
  .sub { color: var(--muted); font-size: 13px; line-height: 1.6; }
  .refresh { padding: 8px 14px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: #c7c7dd; font-size: 13px; }
  .refresh:hover { border-color: rgba(255, 111, 150, .45); color: #fff; }
  h2 { font-size: 17px; margin: 30px 0 4px; letter-spacing: .4px; }
  .sec-sub { color: var(--muted); font-size: 12px; margin-bottom: 12px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 6px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 14px 16px; }
  .card .k { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .card .v { font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .card .v small { font-size: 12px; font-weight: 400; color: var(--muted); margin-left: 4px; }
  .alert { margin-top: 16px; padding: 14px 16px; border-radius: 14px; border: 1px solid rgba(255, 92, 138, .3); background: rgba(255, 92, 138, .1); color: #ffc3d3; font-size: 13px; line-height: 1.8; }
  code { padding: 1px 6px; border-radius: 6px; background: rgba(0, 0, 0, .35); color: #ffd0dd; font-size: 12px; }
  .filters { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0 16px; }
  .pill-btn { padding: 6px 14px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: #bdbdd4; font-size: 13px; transition: .15s; }
  .pill-btn:hover { border-color: rgba(255, 111, 150, .45); color: #fff; }
  .pill-btn.active { background: var(--rose); border-color: var(--rose); color: #1c0c13; font-weight: 600; }
  .accts { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 12px; }
  .acct { display: block; padding: 15px 16px; border-radius: 16px; border: 1px solid var(--border); background: var(--card); transition: .18s; }
  .acct:hover { transform: translateY(-2px); border-color: rgba(255, 111, 150, .4); background: var(--card-hover); }
  .acct.active { border-color: rgba(255, 111, 150, .65); background: var(--rose-soft); box-shadow: 0 8px 30px rgba(255, 111, 150, .08); }
  .acct-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 7px; }
  .acct-name { font-size: 15px; font-weight: 600; }
  .acct-nick { font-size: 12px; color: #ffd0dd; margin-bottom: 8px; }
  .acct-row { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; line-height: 1.9; color: var(--muted); }
  .acct-row b { font-weight: 500; color: #d9d9ea; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 68%; }
  .acct-detail { margin-top: 10px; padding-top: 10px; border-top: 1px dashed rgba(255, 255, 255, .08); font-size: 12px; color: var(--muted); line-height: 1.6; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  .table-wrap { overflow-x: auto; border-radius: 16px; border: 1px solid var(--border); background: rgba(255, 255, 255, .03); }
  table { width: 100%; border-collapse: collapse; min-width: 660px; }
  th, td { text-align: left; padding: 11px 14px; font-size: 14px; border-bottom: 1px solid rgba(255, 255, 255, .05); vertical-align: middle; }
  th { font-size: 12px; color: var(--muted); font-weight: 500; background: rgba(255, 255, 255, .03); white-space: nowrap; }
  tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: rgba(255, 255, 255, .022); }
  .name { font-weight: 500; }
  .num { font-variant-numeric: tabular-nums; font-size: 17px; font-weight: 600; }
  .muted { color: var(--muted); font-size: 12px; }
  .nowrap { white-space: nowrap; }
  .chip { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; background: rgba(255, 255, 255, .07); color: #c9c9df; white-space: nowrap; }
  .spark { width: 160px; height: 34px; display: block; }
  .tag { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; white-space: nowrap; }
  .tag.ok { background: rgba(80, 220, 140, .14); color: #58d68d; }
  .tag.bad { background: rgba(255, 92, 138, .16); color: #ff7a9c; }
  .tag.warn { background: rgba(255, 190, 80, .16); color: #ffc861; }
  .empty { padding: 36px 20px; text-align: center; color: var(--muted); background: rgba(255, 255, 255, .025); border: 1px dashed var(--border); border-radius: 16px; font-size: 13px; }
  @media (max-width: 640px) {
    body { padding: 20px 12px 48px; }
    h1 { font-size: 21px; }
    .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .accts { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <div class="brand">🔥 DY-SPARK-PRO</div>
      <h1>火花看板与账号管理</h1>
      <div class="sub">数据日期 ${escapeHtml(latestDay)} · 每日自动抓取 · 页面每 2 分钟自动刷新</div>
    </div>
    <a class="refresh" href="${selected ? `?account=${encodeURIComponent(selected)}` : '/'}">↻ 刷新数据</a>
  </div>

  ${configAlert}

  <div class="cards">
    <div class="card"><div class="k">${selected ? '今日续火' : '今日有进度'}</div><div class="v" style="font-size:${selected ? '17px' : '22px'}">${escapeHtml(focusStatus)}</div></div>
    <div class="card"><div class="k">有火花的好友</div><div class="v">${activeCount}<small>人</small></div></div>
    <div class="card"><div class="k">最长火花</div><div class="v">${best?.days ?? '—'}<small>天</small></div></div>
    <div class="card"><div class="k">最长好友</div><div class="v" style="font-size:17px">${escapeHtml(best?.friend ?? '—')}</div></div>
    <div class="card"><div class="k">统计天数</div><div class="v">${days.length}<small>天</small></div></div>
  </div>

  <h2>账号</h2>
  <div class="sec-sub">${escapeHtml(sourceLabel)} · 点击账号卡片可只看该账号的数据</div>
  <div class="filters">
      ${tabs}
  </div>
  ${
    statusSummary.accounts.length === 0
      ? '<div class="empty">没有读取到账号配置，请先运行 bun run setup 或检查 accounts.json。</div>'
      : `<div class="accts">${accountCards}</div>`
  }

  <h2>${selected ? `好友火花 · ${escapeHtml(selected)}` : '好友火花'}</h2>
  <div class="sec-sub">按账号与好友分别统计 · 共 ${series.length} 条记录</div>
  ${
    series.length === 0
      ? emptyFriends
      : `<div class="table-wrap"><table>
    <thead><tr><th>账号</th><th>好友</th><th>火花天数</th><th>较上次</th><th>近 30 天</th><th>原始标记</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`
  }

  <h2>运行记录</h2>
  <div class="sec-sub">最近 ${visibleRuns.length} 次执行 · 来自 ${escapeHtml(RUNS_PATH)}</div>
  ${
    visibleRuns.length === 0
      ? emptyRuns
      : `<div class="table-wrap"><table>
    <thead><tr><th>时间</th><th>账号</th><th>状态</th><th>发送</th><th>抓到会话</th><th>耗时</th><th>备注</th></tr></thead>
    <tbody>${runRows}</tbody>
  </table></div>`
  }
</div>
</body>
</html>`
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

Bun.serve({
  hostname: HOST,
  port: PORT,
  fetch(request) {
    const url = new URL(request.url)
    const statusSummary = resolveAccountStatuses()

    if (url.pathname === '/api/data') {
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

    if (url.pathname !== '/') {
      return new Response('not found', { status: 404 })
    }

    const selected = normalizeSelected(url.searchParams.get('account'), statusSummary)
    return new Response(renderPage(selected, statusSummary), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  },
})

console.log(`火花看板与账号管理已启动：http://${HOST}:${PORT}`)
