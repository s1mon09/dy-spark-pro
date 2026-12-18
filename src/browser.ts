/**
 * 统一浏览器启动配置层。
 *
 * 背景：浏览器启动参数（channel / headless / 反自动化 args / 窗口尺寸）此前散落在
 * main.ts 与 7 个脚本里，且有的用全套防卡死参数、有的只有简版。换设备、换系统、
 * 从有图形界面迁到服务器时行为不一致。这里集中管理，让所有入口共享同一套策略。
 *
 * 相关环境变量：
 *  - PLAYWRIGHT_BROWSER：chromium（默认）/ chrome / msedge，选择 Playwright 通道
 *  - PLAYWRIGHT_BROWSER_PATH：自定义 Chromium 可执行文件（优先于通道）
 *  - PLAYWRIGHT_HEADLESS：true / false / auto（auto=有图形界面则有头，否则无头）
 *  - PLAYWRIGHT_WINDOW_SIZE：窗口尺寸，形如 1280,800（默认 1280,800）
 */
import { type LaunchOptions } from 'playwright'

export type BrowserChannel = 'chromium' | 'chrome' | 'msedge'
export type HeadlessMode = boolean | 'auto'

/** 反自动化检测 + 防止后台标签页被降频导致抖音列表/火花不渲染的完整参数集。 */
export const BROWSER_ARGS: readonly string[] = [
  '--disable-blink-features=AutomationControlled',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-background-timer-throttling',
]

const DEFAULT_WINDOW_SIZE = '1280,800'

/** 解析浏览器通道；未知值回退 chromium（保持行为宽松，不因拼错而阻断运行）。 */
export function resolveBrowserChannel(value: string | undefined): BrowserChannel {
  const channel = value?.trim().toLowerCase()
  if (channel === 'chrome' || channel === 'msedge') return channel
  return 'chromium'
}

/**
 * 解析无头模式。
 *  - 未设置：默认无头（与项目历史默认一致，服务器可直接跑）
 *  - true/false：显式指定
 *  - auto：有 DISPLAY（且非 Android/无界面平台）时有头，否则无头
 */
export function resolveHeadlessMode(
  value: string | undefined,
  env: { DISPLAY?: string | undefined; platform?: string | undefined } = {},
): boolean {
  const mode = value?.trim().toLowerCase()
  if (mode === 'false') return false
  if (mode === 'auto') {
    const platform = env.platform ?? globalThis.process?.platform ?? ''
    const hasDisplay = Boolean(env.DISPLAY)
    return !(platform === 'linux' ? hasDisplay : true)
  }
  // 未设置、true 或任何未知值都按无头处理，避免旧行为被破坏。
  return true
}

/** 解析窗口尺寸；返回 Playwright 可直接使用的 --window-size 参数。 */
export function resolveWindowSizeArg(value: string | undefined): string {
  const size = value?.trim() || DEFAULT_WINDOW_SIZE
  return `--window-size=${size}`
}

export interface BrowserLaunchConfigInput {
  browser?: string | undefined
  browserPath?: string | undefined
  headless?: string | undefined
  windowSize?: string | undefined
  display?: string | undefined
  platform?: string | undefined
  /** 登录扫码场景强制有头（二维码需在窗口中渲染），优先级高于 headless 配置。 */
  forceHeaded?: boolean | undefined
}

export interface BrowserLaunchConfig {
  headless: boolean
  channel: BrowserChannel
  executablePath?: string | undefined
  args: string[]
}

/**
 * 生成统一的浏览器启动配置。
 * 自定义 browserPath 优先于 channel（Playwright 不允许两者同时指定）。
 */
export function buildBrowserLaunchConfig(
  input: BrowserLaunchConfigInput = {},
): BrowserLaunchConfig {
  const channel = resolveBrowserChannel(input.browser)
  const executablePath = input.browserPath?.trim() || undefined
  const headless = input.forceHeaded
    ? false
    : resolveHeadlessMode(input.headless, { DISPLAY: input.display, platform: input.platform })

  return {
    headless,
    channel,
    ...(executablePath ? { executablePath } : {}),
    args: [...BROWSER_ARGS, resolveWindowSizeArg(input.windowSize)],
  }
}

/** 从进程环境变量构建配置，供各入口脚本直接调用。 */
export function browserConfigFromEnv(
  overrides: Partial<BrowserLaunchConfigInput> = {},
): BrowserLaunchConfig {
  const env = globalThis.process?.env ?? {}
  return buildBrowserLaunchConfig({
    browser: env.PLAYWRIGHT_BROWSER,
    browserPath: env.PLAYWRIGHT_BROWSER_PATH,
    headless: env.PLAYWRIGHT_HEADLESS,
    windowSize: env.PLAYWRIGHT_WINDOW_SIZE,
    display: env.DISPLAY,
    platform: env.platform ?? globalThis.process?.platform ?? '',
    ...overrides,
  })
}

/** 生成可直接传给 chromium.launch / launchPersistentContext 的选项。 */
export function toLaunchOptions(config: BrowserLaunchConfig): LaunchOptions {
  return {
    headless: config.headless,
    ...(config.executablePath
      ? { executablePath: config.executablePath }
      : { channel: config.channel }),
    args: config.args,
  }
}

/**
 * 从进程环境变量直接生成启动选项：等价于 toLaunchOptions(browserConfigFromEnv())。
 * 各入口脚本统一走这里，避免两函数调用样板散落多处、日后漏改其中一处。
 */
export function launchOptionsFromEnv(
  overrides: Partial<BrowserLaunchConfigInput> = {},
): LaunchOptions {
  return toLaunchOptions(browserConfigFromEnv(overrides))
}
