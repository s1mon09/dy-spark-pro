// 火花看板与账号管理面板的页面渲染（纯数据 -> HTML，不含服务端状态）。
import type { AccountStatus } from '../src/account-status'

export interface FriendSeries {
  account: string
  friend: string
  points: Array<{ day: string; days: number | null; raw: string }>
}

export interface RunEntry {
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

export interface ArtifactInfo {
  name: string
  size: number
  mtime: number
}

export interface BoardPageData {
  selectedAccount: string | null
  source: string | null
  configError: string | undefined
  accounts: AccountStatus[]
  accountNames: string[]
  allSeries: FriendSeries[]
  days: string[]
  runs: RunEntry[]
  artifacts: ArtifactInfo[]
  editableAccounts: boolean
  editableReason: string | undefined
  runsPath: string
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

function formatArtifactTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function renderAccountCard(account: AccountStatus, selectedAccount: string | null): string {
  const active = selectedAccount === account.name
  const enabled = account.enabled
  const nickname = account.meta?.nickname
  const targetDetail =
    account.targetMode === 'static'
      ? `好友：${account.targetNames.length > 0 ? account.targetNames.join('、') : '未配置'}`
      : `排除：${account.targetExclude.length > 0 ? account.targetExclude.join('、') : '无'}`
  const nameAttr = escapeHtml(account.name)

  return `<div class="acct${active ? ' active' : ''}${enabled ? '' : ' disabled'}">
    <div class="acct-top">
      <a class="acct-name" href="?account=${encodeURIComponent(account.name)}">${nameAttr}</a>
      <div class="acct-tags">${enabled ? '' : '<span class="tag warn">已禁用</span>'}<span class="tag ${account.login.loggedIn ? 'ok' : 'bad'}">${account.login.loggedIn ? '已登录' : '未登录'}</span></div>
    </div>
    ${nickname ? `<div class="acct-nick">抖音昵称：${escapeHtml(nickname)}</div>` : ''}
    <div class="acct-row"><span>续火模式</span><b>${account.targetMode === 'auto' ? '自动识别火花好友' : '固定好友名单'}</b></div>
    <div class="acct-row"><span>今日进度</span><b>${escapeHtml(formatTodayStatus(account))}</b></div>
    <div class="acct-row"><span>登录文件</span><b title="${escapeHtml(loginTitle(account))}">${escapeHtml(loginSummary(account))}</b></div>
    <div class="acct-detail">${escapeHtml(targetDetail)}</div>
    <div class="acct-actions">
      <button type="button" class="mini primary" data-action="run" data-job-account="${nameAttr}"${enabled ? '' : ' disabled'} title="${enabled ? '立即执行该账号续火' : '账号已禁用'}">续火</button>
      <button type="button" class="mini" data-action="verify" data-job-account="${nameAttr}">校验</button>
      <button type="button" class="mini" data-action="collect" data-job-account="${nameAttr}">抓取</button>
      <button type="button" class="mini" data-action="login" data-job-account="${nameAttr}">扫码登录</button>
      <button type="button" class="mini" data-toggle-account="${nameAttr}">${enabled ? '禁用' : '启用'}</button>
      <button type="button" class="mini" data-edit-account="${nameAttr}">编辑</button>
      <button type="button" class="mini danger" data-delete-account="${nameAttr}">删除</button>
    </div>
  </div>`
}

export function renderBoardPage(data: BoardPageData): string {
  const { selectedAccount, source, configError, accounts, days, runs, runsPath } = data
  const allSeries = data.allSeries

  const series = selectedAccount
    ? allSeries.filter((item) => item.account === selectedAccount)
    : allSeries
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

  const selectedStatus = selectedAccount
    ? accounts.find((account) => account.name === selectedAccount)
    : undefined
  const focusStatus = selectedStatus
    ? formatTodayStatus(selectedStatus)
    : `${accounts.filter((account) => account.today.autoDone || account.today.sent.length > 0).length}/${accounts.length} 个今天有进度`

  const tabs = [
    `<a class="pill-btn${selectedAccount ? '' : ' active'}" href="/">全部账号</a>`,
    ...data.accountNames.map(
      (name) =>
        `<a class="pill-btn${selectedAccount === name ? ' active' : ''}" href="?account=${encodeURIComponent(name)}">${escapeHtml(name)}</a>`,
    ),
  ].join('\n      ')

  const accountCards = accounts
    .map((account) => renderAccountCard(account, selectedAccount))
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

  const visibleRuns = selectedAccount ? runs.filter((run) => run.account === selectedAccount) : runs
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

  const sourceLabel = source ? `配置来源：${source}` : '配置来源：旧版单账号'
  const configAlert = configError
    ? `<div class="alert"><b>账号配置解析失败：</b>${escapeHtml(configError)}<br>请运行 <code>bun run config</code> 查看详情，或运行 <code>bun run setup</code> 重新生成配置。</div>`
    : ''
  const editAlert =
    !configError && data.editableAccounts === false && data.editableReason
      ? `<div class="alert info">${escapeHtml(data.editableReason)}</div>`
      : ''

  const emptyFriends = selectedAccount
    ? '<div class="empty">该账号还没有火花数据，等下一次续火跑完就会出现。</div>'
    : '<div class="empty">还没有数据，等今晚的任务跑完就有了；也可以点击上方「全部抓取」。</div>'
  const emptyRuns = selectedAccount
    ? '<div class="empty">该账号还没有运行记录。</div>'
    : '<div class="empty">还没有运行记录，点击上方「立即续火」后会出现在这里。</div>'

  const artifacts = data.artifacts
  const artifactCards = artifacts
    .map((artifact) => {
      const url = `/api/artifacts/${encodeURIComponent(artifact.name)}`
      return `<a class="artifact" href="${url}" data-artifact-link="${url}" target="_blank" rel="noopener" title="点击查看大图">
      <img data-artifact-src="${url}" alt="${escapeHtml(artifact.name)}" loading="lazy" />
      <div class="artifact-meta"><div class="artifact-name">${escapeHtml(artifact.name)}</div><div>${formatArtifactTime(artifact.mtime)} · ${Math.max(1, Math.round(artifact.size / 1024))} KB</div></div>
    </a>`
    })
    .join('\n')
  const scheduleAccountOptions = [
    '<option value="">全部已启用账号</option>',
    ...accounts.map(
      (account) =>
        `<option value="${escapeHtml(account.name)}"${account.enabled ? '' : ' disabled'}>${escapeHtml(account.name)}${account.enabled ? '' : '（已禁用）'}</option>`,
    ),
  ].join('')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>dy-spark-pro · 火花看板与控制面板</title>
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
    margin: 0; padding: 28px 18px 80px; color: var(--text);
    background:
      radial-gradient(1000px 520px at 12% -12%, rgba(255, 111, 150, .16) 0%, rgba(18, 18, 26, 0) 55%),
      radial-gradient(800px 500px at 100% 0%, rgba(94, 130, 255, .1) 0%, rgba(18, 18, 26, 0) 50%),
      linear-gradient(180deg, #14141d 0%, #0c0c12 100%);
    background-attachment: fixed;
    font-family: -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  a { color: inherit; text-decoration: none; }
  button, input, select, textarea { font-family: inherit; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  .top { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
  .brand { font-size: 12px; letter-spacing: 1.5px; color: var(--rose); font-weight: 600; margin-bottom: 6px; }
  h1 { font-size: 24px; margin: 0 0 6px; letter-spacing: .3px; }
  .sub { color: var(--muted); font-size: 13px; line-height: 1.6; }
  .top-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .btn {
    display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--card); color: #d6d6e8; font-size: 13px;
    cursor: pointer; transition: .15s; white-space: nowrap;
  }
  .btn:hover { border-color: rgba(255, 111, 150, .45); color: #fff; }
  .btn.primary { background: var(--rose); border-color: var(--rose); color: #1c0c13; font-weight: 600; }
  .btn.primary:hover { filter: brightness(1.06); }
  .btn.danger { border-color: rgba(255, 92, 138, .35); color: #ff8aab; }
  .btn.hidden { display: none; }
  h2 { font-size: 17px; margin: 30px 0 4px; letter-spacing: .4px; }
  .sec-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .sec-sub { color: var(--muted); font-size: 12px; margin-bottom: 12px; }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; margin: 14px 0 16px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 6px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 14px 16px; }
  .card .k { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .card .v { font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .card .v small { font-size: 12px; font-weight: 400; color: var(--muted); margin-left: 4px; }
  .alert { margin-top: 16px; padding: 14px 16px; border-radius: 14px; border: 1px solid rgba(255, 92, 138, .3); background: rgba(255, 92, 138, .1); color: #ffc3d3; font-size: 13px; line-height: 1.8; }
  .alert.info { border-color: rgba(120, 160, 255, .25); background: rgba(90, 130, 255, .08); color: #c5d2ff; }
  code { padding: 1px 6px; border-radius: 6px; background: rgba(0, 0, 0, .35); color: #ffd0dd; font-size: 12px; }
  .filters { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 14px; }
  .pill-btn { padding: 6px 14px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: #bdbdd4; font-size: 13px; transition: .15s; }
  .pill-btn:hover { border-color: rgba(255, 111, 150, .45); color: #fff; }
  .pill-btn.active { background: var(--rose); border-color: var(--rose); color: #1c0c13; font-weight: 600; }
  .accts { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
  .acct { padding: 15px 16px; border-radius: 16px; border: 1px solid var(--border); background: var(--card); transition: .18s; }
  .acct:hover { border-color: rgba(255, 111, 150, .4); background: var(--card-hover); }
  .acct.active { border-color: rgba(255, 111, 150, .65); background: var(--rose-soft); box-shadow: 0 8px 30px rgba(255, 111, 150, .08); }
  .acct.disabled { opacity: .68; }
  .acct.disabled:hover { opacity: .9; }
  .acct-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 7px; }
  .acct-tags { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; justify-content: flex-end; }
  .acct-name { font-size: 15px; font-weight: 600; }
  .acct-name:hover { color: #ffd0dd; }
  .acct-nick { font-size: 12px; color: #ffd0dd; margin-bottom: 8px; }
  .acct-row { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; line-height: 1.9; color: var(--muted); }
  .acct-row b { font-weight: 500; color: #d9d9ea; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 68%; }
  .acct-detail { margin-top: 10px; padding-top: 10px; border-top: 1px dashed rgba(255, 255, 255, .08); font-size: 12px; color: var(--muted); line-height: 1.6; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  .acct-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
  .mini { padding: 4px 9px; border-radius: 8px; border: 1px solid var(--border); background: rgba(255, 255, 255, .04); color: #c7c7dd; font-size: 12px; cursor: pointer; }
  .mini:hover { border-color: rgba(255, 111, 150, .45); color: #fff; }
  .mini.primary { background: rgba(255, 111, 150, .16); border-color: rgba(255, 111, 150, .35); color: #ffd0dd; }
  .mini.danger { color: #ff8aab; }
  .mini:disabled { opacity: .4; cursor: not-allowed; }
  .artifacts-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 12px; }
  .artifact { display: block; border: 1px solid var(--border); border-radius: 14px; overflow: hidden; background: var(--card); transition: .18s; }
  .artifact:hover { border-color: rgba(255, 111, 150, .45); background: var(--card-hover); }
  .artifact img { width: 100%; height: 150px; object-fit: cover; display: block; background: #000; }
  .artifact-meta { padding: 8px 10px; font-size: 11px; color: var(--muted); line-height: 1.6; }
  .artifact-name { color: #d9d9ea; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
  .job-panel { margin: 18px 0 4px; border: 1px solid var(--border); background: rgba(10, 10, 16, .7); border-radius: 16px; padding: 14px 16px; }
  .job-panel.hidden { display: none; }
  .job-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .job-title { font-size: 14px; font-weight: 600; }
  .job-meta { color: var(--muted); font-size: 12px; }
  .job-links { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 10px; font-size: 13px; color: #c5d2ff; }
  .job-links a { color: #ffd0dd; text-decoration: underline; word-break: break-all; }
  .job-log { margin: 12px 0 0; padding: 12px 14px; max-height: 260px; overflow: auto; background: rgba(0, 0, 0, .35); border-radius: 12px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; line-height: 1.65; color: #c9c9df; white-space: pre-wrap; word-break: break-word; }
  .modal-backdrop { position: fixed; inset: 0; z-index: 40; display: flex; align-items: center; justify-content: center; padding: 18px; background: rgba(4, 4, 10, .68); backdrop-filter: blur(4px); }
  .modal-backdrop.hidden { display: none; }
  .modal { width: 100%; max-width: 520px; max-height: 88vh; overflow: auto; background: #171722; border: 1px solid var(--border); border-radius: 18px; padding: 20px; box-shadow: 0 24px 80px rgba(0, 0, 0, .55); }
  .modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
  .modal-head h3 { margin: 0; font-size: 17px; }
  .icon-btn { border: none; background: transparent; color: var(--muted); font-size: 22px; line-height: 1; cursor: pointer; padding: 2px 6px; }
  .icon-btn:hover { color: #fff; }
  .modal label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 12px; }
  .modal input[type="text"], .modal input[type="password"], .modal input[type="time"], .modal select, .modal textarea {
    display: block; width: 100%; margin-top: 6px; padding: 9px 11px; border-radius: 10px;
    border: 1px solid var(--border); background: rgba(0, 0, 0, .3); color: var(--text); font-size: 13px; outline: none;
  }
  .modal textarea { resize: vertical; min-height: 64px; }
  .modal input:focus, .modal select:focus, .modal textarea:focus { border-color: rgba(255, 111, 150, .55); }
  .modal .check-row { display: flex; align-items: center; gap: 8px; color: #d6d6e8; font-size: 13px; margin-bottom: 10px; }
  .modal .check-row input { margin: 0; }
  .modal .hint-text { font-size: 12px; color: var(--muted); line-height: 1.6; margin: 0 0 12px; }
  .modal .hidden { display: none; }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
  .toast { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%); z-index: 60; padding: 11px 16px; border-radius: 12px; background: #242433; border: 1px solid var(--border); color: #f0f0f7; font-size: 13px; box-shadow: 0 12px 40px rgba(0, 0, 0, .45); max-width: 90vw; }
  .toast.hidden { display: none; }
  .toast.error { border-color: rgba(255, 92, 138, .5); color: #ffc3d3; }
  @media (max-width: 640px) {
    body { padding: 20px 12px 56px; }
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
      <div class="sub">数据日期 ${escapeHtml(latestDay)} · 本地浏览器执行任务，登录态与 Cookie 只保存在本机</div>
    </div>
    <div class="top-actions">
      <a class="btn" href="${selectedAccount ? `?account=${encodeURIComponent(selectedAccount)}` : '/'}">↻ 刷新</a>
      <button type="button" class="btn" id="exportBackup">⬇ 导出配置</button>
      <button type="button" class="btn" id="importBackup">⬆ 导入配置</button>
      <input type="file" id="importFile" accept=".json,application/json" style="display:none" />
      <button type="button" class="btn" id="openSchedule">⏰ 定时任务</button>
      <button type="button" class="btn" id="openSettings">⚙ 全局设置</button>
      <button type="button" class="btn primary" id="addAccount">＋ 新增账号</button>
    </div>
  </div>

  ${configAlert}
  ${editAlert}

  <section id="jobPanel" class="job-panel hidden">
    <div class="job-head">
      <div><span class="job-title" id="jobTitle">任务</span> <span class="tag warn" id="jobStatus">运行中…</span></div>
      <div><span class="job-meta" id="jobMeta"></span> <button type="button" class="btn danger" id="stopJob">停止任务</button> <button type="button" class="btn" id="hideJob">收起</button></div>
    </div>
    <div class="job-links" id="jobLoginLinks"></div>
    <pre class="job-log" id="jobLog"></pre>
  </section>

  <div class="cards">
    <div class="card"><div class="k">${selectedAccount ? '今日续火' : '今日有进度'}</div><div class="v" style="font-size:${selectedAccount ? '17px' : '22px'}">${escapeHtml(focusStatus)}</div></div>
    <div class="card"><div class="k">有火花的好友</div><div class="v">${activeCount}<small>人</small></div></div>
    <div class="card"><div class="k">最长火花</div><div class="v">${best?.days ?? '—'}<small>天</small></div></div>
    <div class="card"><div class="k">最长好友</div><div class="v" style="font-size:17px">${escapeHtml(best?.friend ?? '—')}</div></div>
    <div class="card"><div class="k">统计天数</div><div class="v">${days.length}<small>天</small></div></div>
  </div>

  <div class="sec-head" style="margin-top:30px"><h2 style="margin:0">账号</h2></div>
  <div class="sec-sub" style="margin-top:4px">${escapeHtml(sourceLabel)} · 点击账号卡片上的名字可只看该账号数据</div>
  <div class="toolbar">
    <button type="button" class="btn primary" data-action="run">▶ 全部续火</button>
    <button type="button" class="btn" data-action="verify">校验全部</button>
    <button type="button" class="btn" data-action="collect">抓取全部</button>
    <button type="button" class="btn" data-action="loginAll">依次扫码登录</button>
  </div>
  <div class="filters">
      ${tabs}
  </div>
  ${
    accounts.length === 0
      ? '<div class="empty">没有读取到账号配置。点击右上角「新增账号」保存为 accounts.json，或运行 bun run setup。</div>'
      : `<div class="accts">${accountCards}</div>`
  }

  <div class="sec-head" style="margin-top:30px"><h2 style="margin:0">${selectedAccount ? `好友火花 · ${escapeHtml(selectedAccount)}` : '好友火花'}</h2></div>
  <div class="sec-sub" style="margin-top:4px">按账号与好友分别统计 · 共 ${series.length} 条记录</div>
  ${
    series.length === 0
      ? emptyFriends
      : `<div class="table-wrap"><table>
    <thead><tr><th>账号</th><th>好友</th><th>火花天数</th><th>较上次</th><th>近 30 天</th><th>原始标记</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`
  }

  <div class="sec-head" style="margin-top:30px"><h2 style="margin:0">运行记录</h2></div>
  <div class="sec-sub" style="margin-top:4px">最近 ${visibleRuns.length} 次执行 · 来自 ${escapeHtml(runsPath)}</div>
  ${
    visibleRuns.length === 0
      ? emptyRuns
      : `<div class="table-wrap"><table>
    <thead><tr><th>时间</th><th>账号</th><th>状态</th><th>发送</th><th>抓到会话</th><th>耗时</th><th>备注</th></tr></thead>
    <tbody>${runRows}</tbody>
  </table></div>`
  }

  <div class="sec-head" style="margin-top:30px"><h2 style="margin:0">失败截图</h2></div>
  <div class="sec-sub" style="margin-top:4px">任务失败时自动保存的现场截图，保存在 artifacts/ · 点击查看大图</div>
  ${
    artifacts.length === 0
      ? '<div class="empty">还没有失败截图。任务失败后会自动保存在这里，方便排查登录失效或页面异常。</div>'
      : `<div class="artifacts-grid">${artifactCards}</div>`
  }
</div>

<div class="modal-backdrop hidden" id="accountModal">
  <div class="modal">
    <div class="modal-head"><h3 id="accountModalTitle">编辑账号</h3><button type="button" class="icon-btn" data-close>×</button></div>
    <form id="accountForm">
      <input type="hidden" id="acctOriginalName" />
      <p class="hint-text">保存到 accounts.json。修改账号名后需要重新扫码登录，否则旧登录文件不会自动跟随改名。</p>
      <label>账号名<input type="text" id="acctName" required placeholder="与扫码登录时的账号名一致" /></label>
      <label>续火模式
        <select id="acctMode">
          <option value="auto">auto · 自动识别火花好友</option>
          <option value="static">static · 固定好友名单</option>
        </select>
      </label>
      <div id="staticFields"><label>固定好友名单（多个用逗号分隔）<input type="text" id="acctTargetNames" placeholder="好友1,好友2" /></label></div>
      <div id="autoFields"><label>排除好友（多个用逗号分隔，可留空）<input type="text" id="acctTargetExclude" placeholder="不想续的人" /></label></div>
      <div class="check-row"><input type="checkbox" id="acctEnabled" checked /><span>启用该账号（关闭后自动续火会跳过，仍可手动校验/扫码登录）</span></div>
      <label>该账号专属消息模板（留空使用全局模板）<textarea id="acctTemplate" rows="2" placeholder="{{friend}}，今天也要续火花🔥"></textarea></label>
      <div class="modal-actions">
        <button type="button" class="btn" data-close>取消</button>
        <button type="submit" class="btn primary">保存账号</button>
      </div>
    </form>
  </div>
</div>

<div class="modal-backdrop hidden" id="settingsModal">
  <div class="modal">
    <div class="modal-head"><h3>全局设置</h3><button type="button" class="icon-btn" data-close>×</button></div>
    <form id="settingsForm">
      <p class="hint-text">保存到 .env，立即生效于下一次任务。</p>
      <label>默认消息模板（留空使用内置一言格式）<textarea id="setTemplate" rows="3"></textarea></label>
      <label>Bark 推送地址<input type="text" id="setBark" autocomplete="off" /></label>
      <p class="hint-text" id="setBarkState"></p>
      <div class="check-row hidden" id="setClearBarkRow"><input type="checkbox" id="setClearBark" /><span>清除已配置的 Bark 推送地址</span></div>
      <div class="check-row"><input type="checkbox" id="setHeadless" /><span>无头模式运行（服务器推荐开启，调试可关闭）</span></div>
      <div class="check-row"><input type="checkbox" id="setDigest" /><span>启用每日汇总推送</span></div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close>取消</button>
        <button type="submit" class="btn primary">保存设置</button>
      </div>
    </form>
  </div>
</div>

<div class="modal-backdrop hidden" id="scheduleModal">
  <div class="modal">
    <div class="modal-head"><h3>定时续火</h3><button type="button" class="icon-btn" data-close>×</button></div>
    <form id="scheduleForm">
      <p class="hint-text">由当前看板进程按北京时间每天执行一次。开启后请保持 <code>bun run board</code> 常驻运行；如果已经使用系统 systemd 定时器，请勿重复开启。到点自动执行全部（或指定）已启用账号的续火，当天已发送过的好友会自动跳过。</p>
      <div class="check-row"><input type="checkbox" id="schedEnabled" /><span>启用看板定时续火</span></div>
      <label>每天执行时间（北京时间）<input type="time" id="schedTime" required /></label>
      <label>执行账号<select id="schedAccount">${scheduleAccountOptions}</select></label>
      <p class="hint-text" id="schedState"></p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close>取消</button>
        <button type="submit" class="btn primary">保存定时设置</button>
      </div>
    </form>
  </div>
</div>

<div class="toast hidden" id="toast"></div>

<script>
(function () {
  var $ = function (id) { return document.getElementById(id) }
  var token = new URLSearchParams(location.search).get('token') || localStorage.getItem('spark_board_token') || ''
  if (token) { try { localStorage.setItem('spark_board_token', token) } catch (e) {} }

  if (token) {
    var links = document.querySelectorAll('a[href^="/"], a[href^="?"]')
    links.forEach(function (a) {
      try {
        var raw = a.getAttribute('href')
        if (!raw) return
        var url = new URL(raw, location.origin)
        url.searchParams.set('token', token)
        a.setAttribute('href', url.pathname + url.search)
      } catch (e) {}
    })
  }
  document.querySelectorAll('[data-artifact-src]').forEach(function (img) {
    var base = img.getAttribute('data-artifact-src')
    if (!base) return
    img.setAttribute('src', token ? base + '?token=' + encodeURIComponent(token) : base)
  })

  var toastTimer = null
  function toast(message, isError) {
    var el = $('toast')
    el.textContent = message
    el.className = 'toast' + (isError ? ' error' : '')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(function () { el.className = 'toast hidden' }, 4200)
  }

  async function api(url, options) {
    var opts = Object.assign({ headers: {} }, options || {})
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {})
    if (token) opts.headers['X-Spark-Token'] = token
    var res = await fetch(url, opts)
    var data = null
    try { data = await res.json() } catch (e) {}
    if (!res.ok) throw new Error((data && data.error) || ('请求失败：' + res.status))
    return data
  }

  document.querySelectorAll('[data-close]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var modal = btn.closest('.modal-backdrop')
      if (modal) modal.classList.add('hidden')
    })
  })
  ;['accountModal', 'settingsModal', 'scheduleModal'].forEach(function (id) {
    $(id).addEventListener('click', function (e) {
      if (e.target === $(id)) $(id).classList.add('hidden')
    })
  })

  var accountsCache = null
  async function getAccountsConfig() {
    if (!accountsCache) accountsCache = await api('/api/config')
    return accountsCache
  }

  function toggleAccountFields() {
    var isStatic = $('acctMode').value === 'static'
    $('staticFields').classList.toggle('hidden', !isStatic)
    $('autoFields').classList.toggle('hidden', isStatic)
  }
  $('acctMode').addEventListener('change', toggleAccountFields)

  $('addAccount').addEventListener('click', async function () {
    try {
      var cfg = await getAccountsConfig()
      if (!cfg.editable) { toast(cfg.reason || '当前账号配置不可在面板中编辑', true); return }
      $('accountModalTitle').textContent = '新增账号'
      $('acctOriginalName').value = ''
      $('acctName').value = ''
      $('acctMode').value = 'auto'
      $('acctTargetNames').value = ''
      $('acctTargetExclude').value = ''
      $('acctTemplate').value = ''
      $('acctEnabled').checked = true
      toggleAccountFields()
      $('accountModal').classList.remove('hidden')
    } catch (err) { toast(err.message, true) }
  })

  document.querySelectorAll('[data-edit-account]').forEach(function (btn) {
    btn.addEventListener('click', async function () {
      var name = btn.getAttribute('data-edit-account')
      try {
        var cfg = await getAccountsConfig()
        if (!cfg.editable) { toast(cfg.reason || '当前账号配置不可在面板中编辑', true); return }
        var acct = (cfg.accounts || []).find(function (a) { return a.name === name })
        if (!acct) { toast('找不到该账号配置', true); return }
        $('accountModalTitle').textContent = '编辑账号'
        $('acctOriginalName').value = acct.name
        $('acctName').value = acct.name
        $('acctMode').value = acct.targetMode === 'static' ? 'static' : 'auto'
        $('acctTargetNames').value = (acct.targetNames || []).join(',')
        $('acctTargetExclude').value = (acct.targetExclude || []).join(',')
        $('acctTemplate').value = acct.messageTemplate || ''
        $('acctEnabled').checked = acct.enabled !== false
        toggleAccountFields()
        $('accountModal').classList.remove('hidden')
      } catch (err) { toast(err.message, true) }
    })
  })

  $('accountForm').addEventListener('submit', async function (e) {
    e.preventDefault()
    var name = $('acctName').value.trim()
    if (!name) { toast('账号名不能为空', true); return }
    var mode = $('acctMode').value === 'static' ? 'static' : 'auto'
    var targetNames = $('acctTargetNames').value.split(/[,，]/).map(function (s) { return s.trim() }).filter(Boolean)
    if (mode === 'static' && targetNames.length === 0) { toast('固定名单模式至少填写一个好友名称', true); return }
    var targetExclude = $('acctTargetExclude').value.split(/[,，]/).map(function (s) { return s.trim() }).filter(Boolean)
    var originalName = $('acctOriginalName').value.trim()
    try {
      var cfg = await getAccountsConfig()
      var existing = cfg.accounts || []
      if (existing.some(function (a) { return a.name === name && a.name !== originalName })) {
        toast('已存在同名账号', true); return
      }
      var list = existing.filter(function (a) { return a.name !== (originalName || name) })
      list.push({
        originalName: originalName || undefined,
        name: name,
        targetMode: mode,
        targetNames: mode === 'static' ? targetNames : [],
        targetExclude: mode === 'auto' ? targetExclude : [],
        messageTemplate: $('acctTemplate').value.trim(),
        enabled: $('acctEnabled').checked
      })
      await api('/api/accounts', { method: 'POST', body: JSON.stringify({ accounts: list }) })
      toast('账号配置已保存，正在刷新…')
      setTimeout(function () { location.reload() }, 600)
    } catch (err) { toast(err.message, true) }
  })

  document.querySelectorAll('[data-delete-account]').forEach(function (btn) {
    btn.addEventListener('click', async function () {
      var name = btn.getAttribute('data-delete-account')
      if (!confirm('确定删除账号「' + name + '」？不会删除它的登录凭据文件。')) return
      try {
        var cfg = await getAccountsConfig()
        var list = (cfg.accounts || []).filter(function (a) { return a.name !== name }).map(function (a) {
          return { name: a.name, targetMode: a.targetMode, targetNames: a.targetNames || [], targetExclude: a.targetExclude || [], messageTemplate: a.messageTemplate || '', enabled: a.enabled !== false }
        })
        await api('/api/accounts', { method: 'POST', body: JSON.stringify({ accounts: list }) })
        toast('已删除，正在刷新…')
        setTimeout(function () { location.reload() }, 600)
      } catch (err) { toast(err.message, true) }
    })
  })

  document.querySelectorAll('[data-toggle-account]').forEach(function (btn) {
    btn.addEventListener('click', async function () {
      var name = btn.getAttribute('data-toggle-account')
      try {
        var cfg = await getAccountsConfig()
        if (!cfg.editable) { toast(cfg.reason || '当前账号配置不可在面板中编辑', true); return }
        var list = (cfg.accounts || []).map(function (a) {
          return {
            name: a.name,
            targetMode: a.targetMode,
            targetNames: a.targetNames || [],
            targetExclude: a.targetExclude || [],
            messageTemplate: a.messageTemplate || '',
            enabled: a.name === name ? !(a.enabled !== false) : a.enabled !== false
          }
        })
        await api('/api/accounts', { method: 'POST', body: JSON.stringify({ accounts: list }) })
        toast('已更新账号启用状态，正在刷新…')
        setTimeout(function () { location.reload() }, 500)
      } catch (err) { toast(err.message, true) }
    })
  })

  async function startJob(type, account) {
    try {
      await api('/api/jobs/start', { method: 'POST', body: JSON.stringify({ type: type, account: account || undefined }) })
      lastJobId = null
      lastJobStatus = null
      await refreshJob()
    } catch (err) { toast(err.message, true) }
  }

  document.querySelectorAll('[data-action]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var type = btn.getAttribute('data-action')
      var account = btn.getAttribute('data-job-account') || undefined
      if (type === 'run') {
        var msg = account
          ? ('确定现在给账号「' + account + '」执行续火？会实际发送消息（当天已发送的好友会自动跳过）。')
          : '确定现在给全部账号执行续火？会实际发送消息（当天已发送的好友会自动跳过）。'
        if (!confirm(msg)) return
      }
      startJob(type, account)
    })
  })

  var lastJobId = null
  var lastJobStatus = null
  var reloadScheduled = false
  var typeLabels = { run: '执行续火', verify: '校验登录态', collect: '抓取火花', login: '扫码登录', loginAll: '依次扫码登录' }

  async function refreshJob() {
    try {
      var data = await api('/api/jobs/current')
      var job = data.job
      if (!job) return
      $('jobPanel').classList.remove('hidden')
      $('jobTitle').textContent = (job.typeLabel || typeLabels[job.type] || job.type) + (job.account ? ' · ' + job.account : '')
      var statusText = { running: '运行中…', success: '已完成', failed: '失败', stopped: '已停止' }[job.status] || job.status
      var badge = $('jobStatus')
      badge.textContent = statusText
      badge.className = 'tag ' + (job.status === 'running' ? 'warn' : job.status === 'success' ? 'ok' : 'bad')
      var elapsed = job.finishedAt ? (' · 耗时 ' + Math.max(1, Math.round((job.finishedAt - job.startedAt) / 1000)) + 's') : ''
      $('jobMeta').textContent = (job.command || '') + elapsed
      var logEl = $('jobLog')
      logEl.textContent = job.logs || '（暂无输出）'
      if (job.status === 'running') logEl.scrollTop = logEl.scrollHeight
      $('stopJob').classList.toggle('hidden', job.status !== 'running')
      var linksEl = $('jobLoginLinks')
      linksEl.innerHTML = ''
      if (job.loginUrls && job.loginUrls.length > 0 && job.status === 'running') {
        var hint = document.createElement('span')
        hint.textContent = '请用手机打开扫码页面：'
        linksEl.appendChild(hint)
        job.loginUrls.forEach(function (url) {
          var a = document.createElement('a')
          a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = url
          linksEl.appendChild(a)
        })
      }
      if (job.status !== 'running' && lastJobId === job.id && lastJobStatus === 'running' && !reloadScheduled) {
        reloadScheduled = true
        setTimeout(function () { location.reload() }, 1200)
      }
      lastJobId = job.id
      lastJobStatus = job.status
    } catch (err) { /* 忽略轮询错误 */ }
  }
  setInterval(refreshJob, 1200)
  refreshJob()

  $('stopJob').addEventListener('click', async function () {
    try { await api('/api/jobs/stop', { method: 'POST', body: '{}' }); toast('已请求停止任务') }
    catch (err) { toast(err.message, true) }
  })
  $('hideJob').addEventListener('click', function () { $('jobPanel').classList.add('hidden') })

  $('openSettings').addEventListener('click', async function () {
    try {
      var s = await api('/api/settings')
      $('setTemplate').value = s.messageTemplate || ''
      $('setBark').value = ''
      $('setBark').placeholder = s.barkPushUrlConfigured ? '已配置（留空保持不变）' : '可选，例如 https://api.day.app/你的key'
      $('setClearBark').checked = false
      $('setClearBarkRow').classList.toggle('hidden', !s.barkPushUrlConfigured)
      $('setHeadless').checked = !!s.playwrightHeadless
      $('setDigest').checked = !!s.sparkDailyDigest
      $('setBarkState').textContent = s.barkPushUrlConfigured
        ? '当前已配置 Bark 推送'
        : (s.barkNotifyCommandConfigured ? '当前已配置自定义通知脚本（BARK_NOTIFY_COMMAND）' : '当前未配置推送')
      $('settingsModal').classList.remove('hidden')
    } catch (err) { toast(err.message, true) }
  })

  $('settingsForm').addEventListener('submit', async function (e) {
    e.preventDefault()
    var payload = {
      messageTemplate: $('setTemplate').value,
      playwrightHeadless: $('setHeadless').checked,
      sparkDailyDigest: $('setDigest').checked
    }
    if ($('setClearBark').checked) payload.clearBarkPush = true
    else if ($('setBark').value.trim()) payload.barkPushUrl = $('setBark').value.trim()
    try {
      await api('/api/settings', { method: 'POST', body: JSON.stringify(payload) })
      $('settingsModal').classList.add('hidden')
      toast('全局设置已保存，正在刷新…')
      setTimeout(function () { location.reload() }, 700)
    } catch (err) { toast(err.message, true) }
  })

  $('exportBackup').addEventListener('click', async function () {
    try {
      var headers = {}
      if (token) headers['X-Spark-Token'] = token
      var res = await fetch('/api/backup', { headers: headers })
      var text = await res.text()
      if (!res.ok) {
        var message = '导出失败：' + res.status
        try { var parsed = JSON.parse(text); if (parsed && parsed.error) message = parsed.error } catch (e) {}
        throw new Error(message)
      }
      var blob = new Blob([text], { type: 'application/json' })
      var url = URL.createObjectURL(blob)
      var a = document.createElement('a')
      var d = new Date()
      var pad = function (n) { return String(n).padStart(2, '0') }
      a.href = url
      a.download = 'dy-spark-backup-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json'
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      toast('已导出配置备份（不含 Cookie 与 Bark 密钥）')
    } catch (err) { toast(err.message, true) }
  })

  $('importBackup').addEventListener('click', function () { $('importFile').click() })

  $('importFile').addEventListener('change', async function () {
    var input = $('importFile')
    var file = input.files && input.files[0]
    if (!file) return
    try {
      var text = await file.text()
      var parsed = JSON.parse(text)
      var accounts = Array.isArray(parsed) ? parsed : (parsed && parsed.accounts)
      if (!Array.isArray(accounts)) throw new Error('备份文件里没有找到 accounts 数组')
      if (!confirm('将用备份文件覆盖当前账号与基础设置（同账号的 Cookie / 登录文件会保留），确定继续？')) return
      var body = { accounts: accounts }
      if (parsed && parsed.settings && typeof parsed.settings === 'object') body.settings = parsed.settings
      await api('/api/backup/import', { method: 'POST', body: JSON.stringify(body) })
      toast('配置已导入，正在刷新…')
      setTimeout(function () { location.reload() }, 600)
    } catch (err) {
      toast(err.message, true)
    } finally {
      input.value = ''
    }
  })

  $('openSchedule').addEventListener('click', async function () {
    try {
      var s = await api('/api/schedule')
      $('schedEnabled').checked = !!s.enabled
      $('schedTime').value = s.time || '00:10'
      $('schedAccount').value = s.account || ''
      var stateText = s.enabled && s.nextRunAt
        ? ('下次运行：' + new Date(s.nextRunAt).toLocaleString())
        : '当前未启用定时任务'
      if (s.lastRunAt) {
        stateText += ' · 上次触发：' + new Date(s.lastRunAt).toLocaleString() + (s.lastResult ? '（' + s.lastResult + '）' : '')
      }
      $('schedState').textContent = stateText
      $('scheduleModal').classList.remove('hidden')
    } catch (err) { toast(err.message, true) }
  })

  $('scheduleForm').addEventListener('submit', async function (e) {
    e.preventDefault()
    try {
      var body = {
        enabled: $('schedEnabled').checked,
        time: $('schedTime').value,
        account: $('schedAccount').value || null
      }
      await api('/api/schedule', { method: 'POST', body: JSON.stringify(body) })
      $('scheduleModal').classList.add('hidden')
      toast('定时任务设置已保存')
    } catch (err) { toast(err.message, true) }
  })
})()
</script>
</body>
</html>`
}
