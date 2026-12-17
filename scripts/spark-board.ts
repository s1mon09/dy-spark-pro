// spark-board.ts - 火花天数看板（建议仅内网访问）。数据由 src/main.ts 每天写入 data/spark.db。
// 用法：bun scripts/spark-board.ts
import 'dotenv/config'

const DB_PATH = process.env.SPARK_DB_PATH || 'data/spark.db'
const RUNS_PATH = process.env.SPARK_RUNS_PATH || 'data/runs.jsonl'
const PORT = Number(process.env.SPARK_BOARD_PORT ?? 8095)
const HOST = process.env.SPARK_BOARD_HOST ?? '127.0.0.1'

import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'

interface Row {
  day: string
  account: string
  friend: string
  days: number | null
  raw: string
}

interface FriendSeries {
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

function loadRuns(limit = 10): RunEntry[] {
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
    const byFriend = new Map<string, FriendSeries>()

    for (const row of rows) {
      if (!keep.has(row.day)) {
        continue
      }

      const entry = byFriend.get(row.friend) ?? { friend: row.friend, points: [] }
      entry.points.push({ day: row.day, days: row.days, raw: row.raw })
      byFriend.set(row.friend, entry)
    }

    const series = [...byFriend.values()].sort((left, right) => {
      const leftDays = [...left.points].reverse().find((point) => point.days !== null)?.days ?? -1
      const rightDays = [...right.points].reverse().find((point) => point.days !== null)?.days ?? -1
      return rightDays - leftDays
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
    <polyline points="${path}" fill="none" stroke="#ff5c8a" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
  </svg>`
}

function renderPage(): string {
  const { series, days } = loadSeries()
  const latestDay = days[days.length - 1] ?? '—'
  const active = series.filter((item) => {
    const last = [...item.points].reverse().find((point) => point.days !== null)
    return last !== undefined
  })
  const best = active.reduce<{ friend: string; days: number } | undefined>((acc, item) => {
    const last = [...item.points].reverse().find((point) => point.days !== null)
    if (last?.days == null) {
      return acc
    }
    return !acc || last.days > acc.days ? { friend: item.friend, days: last.days } : acc
  }, undefined)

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
        <td class="name">${escapeHtml(item.friend)}</td>
        <td class="num">${last?.days ?? '—'}</td>
        <td>${badge}</td>
        <td>${sparkline(item.points)}</td>
        <td class="muted">${escapeHtml(last?.raw ?? '')}</td>
      </tr>`
    })
    .join('\n')

  const runs = loadRuns()
  const runRows = [...runs]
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
        <td class="muted">${escapeHtml(run.ts)}</td>
        <td>${status}</td>
        <td class="num" style="font-size:15px">${run.sent}/${run.targets}</td>
        <td>${run.captured}</td>
        <td>${run.durationSec}s</td>
        <td class="muted">${escapeHtml(detail || '—')}</td>
      </tr>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="refresh" content="300" />
<title>火花天数看板</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 28px 20px 60px;
    background: radial-gradient(1200px 600px at 15% -10%, #2a1420 0%, #12121a 45%, #0b0b11 100%);
    color: #e9e9f2; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  .wrap { max-width: 980px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 4px; letter-spacing: .5px; }
  h2 { font-size: 17px; margin: 28px 0 4px; letter-spacing: .5px; }
  .sub { color: #8b8ba7; font-size: 13px; margin-bottom: 22px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 22px; }
  .card { background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.08); border-radius: 14px; padding: 14px 16px; }
  .card .k { font-size: 12px; color: #8b8ba7; margin-bottom: 6px; }
  .card .v { font-size: 22px; font-weight: 600; }
  .card .v small { font-size: 12px; font-weight: 400; color: #8b8ba7; margin-left: 4px; }
  table { width: 100%; border-collapse: collapse; background: rgba(255,255,255,.03); border-radius: 14px; overflow: hidden; }
  th, td { text-align: left; padding: 11px 14px; font-size: 14px; border-bottom: 1px solid rgba(255,255,255,.05); vertical-align: middle; }
  th { font-size: 12px; color: #8b8ba7; font-weight: 500; background: rgba(255,255,255,.03); }
  tr:last-child td { border-bottom: none; }
  .name { font-weight: 500; }
  .num { font-variant-numeric: tabular-nums; font-size: 17px; font-weight: 600; }
  .muted { color: #6f6f88; font-size: 12px; }
  .spark { width: 160px; height: 34px; display: block; }
  .tag { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; }
  .tag.ok { background: rgba(80, 220, 140, .14); color: #58d68d; }
  .tag.bad { background: rgba(255, 92, 138, .16); color: #ff7a9c; }
  .tag.warn { background: rgba(255, 190, 80, .16); color: #ffc861; }
  .empty { padding: 40px; text-align: center; color: #8b8ba7; background: rgba(255,255,255,.03); border-radius: 14px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>🔥 火花天数看板</h1>
  <div class="sub">数据日期 ${escapeHtml(latestDay)} · 每天 00:10 自动抓取 · 每 5 分钟刷新</div>
  <div class="cards">
    <div class="card"><div class="k">有火花的好友</div><div class="v">${active.length}<small>人</small></div></div>
    <div class="card"><div class="k">最长火花</div><div class="v">${best?.days ?? '—'}<small>天</small></div></div>
    <div class="card"><div class="k">最长好友</div><div class="v" style="font-size:17px">${escapeHtml(best?.friend ?? '—')}</div></div>
    <div class="card"><div class="k">统计天数</div><div class="v">${days.length}<small>天</small></div></div>
  </div>
  ${
    series.length === 0
      ? '<div class="empty">还没有数据，等今晚 00:10 的任务跑完就有了。</div>'
      : `<table>
    <thead><tr><th>好友</th><th>火花天数</th><th>较上次</th><th>近 30 天</th><th>原始标记</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`
  }
  <h2>运行记录</h2>
  <div class="sub">最近 ${runs.length} 次执行 · 来自 data/runs.jsonl</div>
  ${
    runs.length === 0
      ? '<div class="empty">还没有运行记录，下一次跑完就会出现。</div>'
      : `<table>
    <thead><tr><th>时间</th><th>状态</th><th>发送</th><th>抓到会话</th><th>耗时</th><th>备注</th></tr></thead>
    <tbody>${runRows}</tbody>
  </table>`
  }
</div>
</body>
</html>`
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  fetch(request) {
    const url = new URL(request.url)

    if (url.pathname === '/api/data') {
      const { series, days } = loadSeries()
      return Response.json({ days, series })
    }

    if (url.pathname !== '/') {
      return new Response('not found', { status: 404 })
    }

    return new Response(renderPage(), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  },
})

console.log(`火花看板已启动：http://${HOST}:${PORT}`)
