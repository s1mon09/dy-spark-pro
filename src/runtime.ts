// 运行时辅助：定位 Bun、判断是否需要虚拟显示、获取局域网地址、执行子命令并收集输出。
import { spawn } from 'node:child_process'
import { networkInterfaces } from 'node:os'

export function bunExecutable(): string {
  return process.execPath || 'bun'
}

export function needsVirtualDisplay(): boolean {
  return process.platform === 'linux' && !process.env.DISPLAY
}

/**
 * Linux 无图形界面时自动用 xvfb-run 包一层，用于需要浏览器窗口的扫码登录。
 */
export function withVirtualDisplay(
  command: string,
  args: string[],
): { command: string; args: string[] } {
  if (needsVirtualDisplay()) {
    return { command: 'xvfb-run', args: ['-a', command, ...args] }
  }
  return { command, args }
}

export function lanPageUrls(port: number): string[] {
  const urls: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}/`)
      }
    }
  }
  return urls
}

export interface CaptureResult {
  code: number | null
  signal: NodeJS.Signals | null
  output: string
  timedOut: boolean
}

/**
 * 执行命令并收集 stdout/stderr，用于 MCP 工具与脚本化调用。
 */
export function runCaptured(
  command: string,
  args: string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CaptureResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
    let timedOut = false
    let settled = false

    const append = (chunk: Buffer | string): void => {
      output += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (output.length > 200000) {
        output = output.slice(-200000)
      }
    }

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    const finish = (result: CaptureResult): void => {
      if (settled) {
        return
      }
      settled = true
      if (timer) {
        clearTimeout(timer)
      }
      resolve(result)
    }

    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill('SIGTERM')
          setTimeout(() => child.kill('SIGKILL'), 3000).unref?.()
        }, options.timeoutMs)
      : undefined

    child.on('error', (error) => {
      finish({
        code: -1,
        signal: null,
        output: `${output}\n${error.message}`.trim(),
        timedOut,
      })
    })

    child.on('close', (code, signal) => {
      finish({ code, signal, output: output.trim(), timedOut })
    })
  })
}
