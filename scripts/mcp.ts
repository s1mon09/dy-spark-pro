// MCP（Model Context Protocol）stdio 服务：让 AI 工具在本地控制 dy-spark-pro。
// 抖音浏览器和登录态都在本机运行，AI 工具无需从云端 IP 访问抖音，从而避开风控问题。
// 启动：bun scripts/mcp.ts（或 bun run mcp）
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { resolveAccountStatuses } from '../src/account-status'
import { bunExecutable, lanPageUrls, runCaptured, withVirtualDisplay } from '../src/runtime'

type JsonObject = Record<string, unknown>

interface ToolDefinition {
  name: string
  description: string
  inputSchema: JsonObject
}

const TOOLS: ToolDefinition[] = [
  {
    name: 'status',
    description:
      '查看本机 dy-spark-pro 的配置来源、各账号登录状态、抖音昵称和今日续火进度。只读，不会触发任何任务。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'doctor',
    description: '运行环境体检，检查 Bun、依赖、Chromium、配置与每个账号登录态，返回检查结果文本。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'whoami',
    description: '打开浏览器查看某个账号当前登录的抖音昵称，用于核对是否登录了正确账号。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '账号名；省略时使用配置里的第一个账号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'verify',
    description: '校验账号登录态是否有效（会真实打开创作者中心私信页，耗时约 1-2 分钟）。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '只校验指定账号；省略时校验全部账号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'collect',
    description: '只抓取火花天数写入 data/spark.db，不会发送任何消息。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '只抓取指定账号；省略时抓取全部账号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run',
    description:
      '执行一次真实续火（会向好友发送消息，已发送过的好友当天会自动跳过）。请先向用户确认再调用。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '只跑指定账号；省略时跑全部账号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'login_start',
    description:
      '在本地启动某个账号的扫码登录并返回二维码页面地址。浏览器运行在本机，用户用手机打开链接扫码即可；AI 工具无需也无法替代扫码。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '要登录的账号名' },
      },
      required: ['account'],
      additionalProperties: false,
    },
  },
]

function textResult(text: string, isError = false): JsonObject {
  return { content: [{ type: 'text', text }], isError }
}

function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function findFreePort(start: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let port = start

    const attempt = (): void => {
      if (port > start + 30) {
        reject(new Error(`从 ${start} 开始没有找到可用端口`))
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

async function buildStatus(): Promise<JsonObject> {
  const summary = resolveAccountStatuses()
  return {
    configSource: summary.source,
    configError: summary.error ?? null,
    accounts: summary.accounts.map((account) => ({
      name: account.name,
      enabled: account.enabled,
      targetMode: account.targetMode,
      targetNames: account.targetMode === 'static' ? account.targetNames : undefined,
      targetExclude: account.targetExclude,
      nickname: account.meta?.nickname ?? null,
      nicknameUpdatedAt: account.meta?.updatedAt ?? null,
      loggedIn: account.login.loggedIn,
      login: {
        profileDir: account.login.profileDir,
        profileExists: account.login.profileExists,
        cookieFile: account.login.cookieFile,
        cookieExists: account.login.cookieExists,
        cookieCount: account.login.cookieCount,
        inlineCookieCount: account.login.inlineCookieCount,
      },
      today: {
        date: account.today.date,
        autoDone: account.today.autoDone,
        autoDoneAt: account.today.autoDoneAt ?? null,
        sentCount: account.today.sent.length,
        sent: account.today.sent,
      },
    })),
  }
}

async function callTool(name: string, args: JsonObject): Promise<JsonObject> {
  const account = stringArg(args, 'account')

  if (name === 'status') {
    return textResult(JSON.stringify(await buildStatus(), null, 2))
  }

  if (name === 'doctor') {
    const result = await runCaptured(bunExecutable(), ['scripts/doctor.ts'], {
      timeoutMs: 120000,
    })
    return textResult(
      `${result.output}\n\n[exit=${result.code ?? 'null'}${result.timedOut ? ', timedOut' : ''}]`,
      result.code !== 0,
    )
  }

  if (name === 'whoami') {
    const result = await runCaptured(
      bunExecutable(),
      ['scripts/whoami.ts', ...(account ? [account] : [])],
      { timeoutMs: 180000 },
    )
    return textResult(
      `${result.output}\n\n[exit=${result.code ?? 'null'}${result.timedOut ? ', timedOut' : ''}]`,
      result.code !== 0,
    )
  }

  if (name === 'verify') {
    const result = await runCaptured(
      bunExecutable(),
      ['scripts/verify-accounts.ts', ...(account ? [account] : [])],
      { timeoutMs: 10 * 60 * 1000 },
    )
    return textResult(
      `${result.output}\n\n[exit=${result.code ?? 'null'}${result.timedOut ? ', timedOut' : ''}]`,
      result.code !== 0,
    )
  }

  if (name === 'collect') {
    const result = await runCaptured(
      bunExecutable(),
      ['scripts/collect-spark.ts', ...(account ? [account] : [])],
      { timeoutMs: 8 * 60 * 1000 },
    )
    return textResult(
      `${result.output}\n\n[exit=${result.code ?? 'null'}${result.timedOut ? ', timedOut' : ''}]`,
      result.code !== 0,
    )
  }

  if (name === 'run') {
    const result = await runCaptured(
      bunExecutable(),
      ['src/main.ts', ...(account ? ['--account', account] : [])],
      { timeoutMs: 15 * 60 * 1000 },
    )
    return textResult(
      `${result.output}\n\n[exit=${result.code ?? 'null'}${result.timedOut ? ', timedOut' : ''}]`,
      result.code !== 0,
    )
  }

  if (name === 'login_start') {
    if (!account) {
      return textResult('缺少必要参数：account（要登录的账号名）', true)
    }
    const port = await findFreePort(Number(process.env.QR_PORT ?? 8099))
    mkdirSync('data/logs', { recursive: true })
    const logFile = join('data', 'logs', `login-${port}.log`)
    const fd = openSync(logFile, 'a')
    const { command, args: commandArgs } = withVirtualDisplay(bunExecutable(), [
      'scripts/login-qr.ts',
      account,
      String(port),
    ])
    const child = spawn(command, commandArgs, {
      cwd: process.cwd(),
      env: process.env,
      detached: true,
      stdio: ['ignore', fd, fd],
    })
    child.unref()
    closeSync(fd)

    const urls = [...lanPageUrls(port), `http://127.0.0.1:${port}/`]
    return textResult(
      [
        `已启动本地扫码登录进程（PID ${child.pid ?? '?'}，账号：${account}）`,
        '请用手机抖音 App 扫描以下页面中的二维码，并在手机确认登录：',
        ...urls.map((url) => `  ${url}`),
        '',
        `日志文件：${logFile}`,
        '扫码完成后可调用 status 查看登录昵称与状态，或调用 verify 校验私信页。',
      ].join('\n'),
    )
  }

  return textResult(`未知工具：${name}`, true)
}

function send(message: JsonObject): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function handleMessage(message: JsonObject): Promise<void> {
  const id = message.id
  const method = typeof message.method === 'string' ? message.method : ''
  const params =
    typeof message.params === 'object' && message.params !== null
      ? (message.params as JsonObject)
      : {}

  if (id === undefined) {
    // 通知消息（例如 notifications/initialized）不需要响应
    return
  }

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion:
            typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'dy-spark-pro', version: '1.0.0' },
        },
      })
      return
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : ''
      const args =
        typeof params.arguments === 'object' && params.arguments !== null
          ? (params.arguments as JsonObject)
          : {}
      const result = await callTool(toolName, args)
      send({ jsonrpc: '2.0', id, result })
      return
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    })
  }
}

let queue: Promise<void> = Promise.resolve()

function enqueue(message: JsonObject): void {
  queue = queue
    .then(() => handleMessage(message))
    .catch((error: unknown) => {
      console.error(
        '[dy-spark-pro] MCP 消息处理失败：' +
          (error instanceof Error ? error.message : String(error)),
      )
    })
}

function handleLine(line: string): void {
  const trimmed = line.trim()
  if (!trimmed) {
    return
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (typeof parsed === 'object' && parsed !== null) {
      enqueue(parsed as JsonObject)
    }
  } catch {
    // 忽略非 JSON 行，避免污染协议输出
  }
}

process.stdin.setEncoding('utf8')
let inputBuffer = ''
process.stdin.on('data', (chunk: string) => {
  inputBuffer += chunk
  let newlineIndex = inputBuffer.indexOf('\n')
  while (newlineIndex >= 0) {
    handleLine(inputBuffer.slice(0, newlineIndex))
    inputBuffer = inputBuffer.slice(newlineIndex + 1)
    newlineIndex = inputBuffer.indexOf('\n')
  }
})

process.stdin.on('end', () => {
  if (inputBuffer) {
    handleLine(inputBuffer)
    inputBuffer = ''
  }
})

console.error(
  '[dy-spark-pro] MCP 服务已启动（stdio），可用工具：' + TOOLS.map((tool) => tool.name).join(', '),
)
