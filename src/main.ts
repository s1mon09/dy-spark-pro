import 'dotenv/config'
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Cookie,
  type Locator,
  type Page,
} from 'playwright'
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { Database } from 'bun:sqlite'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { loadAccountsConfig, parseJsonFlexible, parseNameList, toSafeFileName } from './config'
import type { DouyinCookie, SameSite } from './types/douyin-cookie'
import type { Yiyan } from './types/yiyan'

dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.locale('zh-cn')

const DOUYIN_COOKIE_KEY = 'DOUYIN_COOKIE'
const DOUYIN_TARGET_NAMES_KEY = 'DOUYIN_TARGET_NAMES'
const DOUYIN_TARGET_MODE_KEY = 'DOUYIN_TARGET_MODE'
const DOUYIN_TARGET_EXCLUDE_KEY = 'DOUYIN_TARGET_EXCLUDE'
const YIYAN_INCLUDE_SOURCE_KEY = 'YIYAN_INCLUDE_SOURCE'
const SPARK_MESSAGE_TEMPLATE_KEY = 'SPARK_MESSAGE_TEMPLATE'
const FAILURE_SCREENSHOT_DIRECTORY = 'artifacts'

const CHAT_PAGE_READY_TIMEOUT = 180000
const CHAT_PAGE_IDLE_TIMEOUT = 10000
const SEARCH_RESULT_TIMEOUT = 5000
const SEARCH_RETRY_LIMIT = 3
const SEARCH_RETRY_INTERVAL = 2000
const SEARCH_INPUT_RESET_DELAY = 500
const CONVERSATION_OPEN_TIMEOUT = 45000
const MAX_ACCOUNT_ATTEMPTS = 3
const ATTEMPT_TIMEOUT_MS = 8 * 60 * 1000
const CONVERSATION_RETRY_LIMIT = 2
const CONVERSATION_RETRY_INTERVAL = 2000
const SENT_STATE_DIRECTORY = '.state'
const SPARK_HISTORY_DIRECTORY = 'data'
const SPARK_HISTORY_DB = `${SPARK_HISTORY_DIRECTORY}/spark.db`
const SPARK_BIRTHDAYS_KEY = 'SPARK_BIRTHDAYS'
const SPARK_FESTIVALS_KEY = 'SPARK_FESTIVALS'
const SPARK_DAILY_DIGEST_KEY = 'SPARK_DAILY_DIGEST'
const BARK_PUSH_URL_KEY = 'BARK_PUSH_URL'
const BARK_NOTIFY_COMMAND_KEY = 'BARK_NOTIFY_COMMAND'

// 内置的固定日期节日；农历节日每年日期不同，交给 SPARK_FESTIVALS 自行配置。
const BUILTIN_FESTIVALS: Record<string, string> = {
  '01-01': '元旦快乐🎊',
  '02-14': '情人节快乐💐',
  '03-08': '女神节快乐🌷',
  '05-01': '劳动节快乐🎈',
  '05-04': '青年节快乐🌱',
  '06-01': '儿童节快乐🍭',
  '09-10': '教师节快乐📚',
  '10-01': '国庆节快乐🇨🇳',
  '12-24': '平安夜快乐🍎',
  '12-25': '圣诞节快乐🎄',
  '12-31': '跨年夜快乐🎆',
}

const MESSAGE_TEMPLATE_PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z]+)\s*\}\}/g
const MESSAGE_TEMPLATE_PLACEHOLDERS = [
  'account',
  'friend',
  'yiyan',
  'from',
  'date',
  'time',
  'weekday',
  'streak',
  'festival',
  'greeting',
] as const

type MessageTemplatePlaceholder = (typeof MESSAGE_TEMPLATE_PLACEHOLDERS)[number]

interface SparkDayEntry {
  name: string
  days: number | undefined
  raw: string
}

interface MessageTemplateContext {
  account: string
  friend: string
  yiyan: Yiyan | undefined
  streak: number | undefined
}

/** 聊天页渲染降级（列表壳出现但火花/IM 数据不加载），需要重启浏览器才能恢复。 */
class DegradedChatPageError extends Error {}

type TargetMode = 'static' | 'auto'

interface DouyinAccount {
  name: string
  cookies: Cookie[]
  profileDir: string | undefined
  targetNames: string[]
  targetMode: TargetMode
  targetExclude: string[]
  messageTemplate: string | undefined
  enabled: boolean
}

/**
 * 启动本机 Chrome 浏览器并携带 Cookie 访问抖音聊天页。
 */
async function main(): Promise<void> {
  const browserPath = resolveBrowserPath()
  const headless = resolveHeadless()
  const autoClose = resolveAutoClose()
  const includeYiyanSource = resolveYiyanIncludeSource()
  const globalMessageTemplate = resolveSparkMessageTemplate()
  const allAccounts = resolveDouyinAccounts(globalMessageTemplate)
  const accountFilter = resolveCliAccountFilter()
  const disabledAccounts = allAccounts.filter((account) => !account.enabled)
  let accounts = allAccounts.filter((account) => account.enabled)
  if (accountFilter.length > 0) {
    const available = allAccounts.map((account) => account.name)
    const unknown = accountFilter.filter((name) => !available.includes(name))
    if (unknown.length > 0) {
      throw new Error(
        `找不到指定账号：${unknown.join('、')}（当前已配置：${available.join('、')}）`,
      )
    }
    const disabledRequested = accountFilter.filter((name) =>
      disabledAccounts.some((account) => account.name === name),
    )
    if (disabledRequested.length > 0) {
      throw new Error(
        `账号已禁用：${disabledRequested.join('、')}。请在 accounts.json 或看板中启用后再运行`,
      )
    }
    accounts = accounts.filter((account) => accountFilter.includes(account.name))
    console.log(`仅执行指定账号：${accounts.map((account) => account.name).join('、')}`)
  } else if (disabledAccounts.length > 0) {
    console.log(`已禁用的账号将跳过：${disabledAccounts.map((account) => account.name).join('、')}`)
  }
  if (accounts.length === 0) {
    console.log(disabledAccounts.length > 0 ? '所有账号都已禁用，本次不执行' : '没有可执行的账号')
    return
  }
  // 白天兜底重试时，如果当天已经全部发过，就不必再启动浏览器。
  const pendingAccounts: DouyinAccount[] = []
  for (const account of accounts) {
    if (account.targetMode === 'auto') {
      // 自动模式的目标要等会话列表渲染后才知道，用当天完成标记避免重复启动浏览器。
      if (await hasAutoRunCompleted(account.name)) {
        console.log(`[${account.name}] 今天自动续火已完成，跳过`)
        continue
      }
      pendingAccounts.push(account)
      continue
    }

    const sentToday = await loadSentTargets(account.name)
    const remaining = account.targetNames.filter((name) => !sentToday.has(name))
    if (remaining.length === 0) {
      console.log(`[${account.name}] 今天已全部发送，跳过`)
      continue
    }
    pendingAccounts.push(account)
  }
  if (pendingAccounts.length === 0) {
    console.log('今天所有账号都已发送完成，无需启动浏览器')
    return
  }
  const yiyans = await resolveYiyans()
  const globalProfileDir = resolveProfileDir()
  // 抖音风控会识别 navigator.webdriver 并冻结页面主线程；headless_shell 里新版站点
  // 也会整站卡死，因此改用完整版 Chromium 的新 headless 模式并关闭自动化标记。
  const launchOptions = {
    headless,
    ...(browserPath ? { executablePath: browserPath } : { channel: 'chromium' as const }),
    args: [
      '--disable-blink-features=AutomationControlled',
      // 新 headless 下窗口被判定遮挡时 rAF/定时器会被降频，抖音的列表与火花徽标因此不渲染。
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',
      '--window-size=1280,800',
    ],
  }
  const failures: Error[] = []
  let current: { browser?: Browser; context?: BrowserContext } = {}

  const closeCurrent = async (): Promise<void> => {
    // 渲染进程卡死时 close() 也可能一直不返回，超时直接放弃等待。
    await withTimeout(
      (async () => {
        await current.browser?.close().catch(() => {})
        await current.context?.close().catch(() => {})
      })(),
      15000,
      '关闭浏览器超时',
    ).catch(() => {})
    current = {}
  }

  // 每个账号使用自己的浏览器上下文：配置了 profile 目录就复用扫码登录的持久化配置，
  // 否则开一个临时上下文并注入 Cookie。每个账号跑完立即关闭，避免账号之间串号。
  const openForAccount = async (account: DouyinAccount): Promise<void> => {
    const accountProfileDir = account.profileDir ?? globalProfileDir
    if (accountProfileDir) {
      current = {
        context: await chromium.launchPersistentContext(accountProfileDir, launchOptions),
      }
      return
    }
    const browser = await chromium.launch(launchOptions)
    current = { browser, context: await browser.newContext() }
  }

  // 抖音聊天页偶尔会渲染出「会话列表壳」但火花/IM 数据一直不加载，
  // 同进程重开页面也救不回来，只能整只浏览器重启。
  const restartBrowser = async (account: DouyinAccount): Promise<void> => {
    await closeCurrent()

    await promisify(execFile)('pkill', ['-x', 'chrome'], { timeout: 10000 }).catch(() => {})

    // 等旧进程释放 profile 锁，同时给抖音风控留出冷却时间。
    await new Promise((resolve) => setTimeout(resolve, 20000))

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await openForAccount(account)
        return
      } catch (error) {
        console.log(`浏览器重启失败（第 ${attempt} 次）：${toError(error).message.split('\n')[0]}`)
        await new Promise((resolve) => setTimeout(resolve, 5000))
      }
    }

    throw new Error('浏览器重启失败，放弃重启')
  }

  try {
    for (const account of pendingAccounts) {
      await closeCurrent()
      await openForAccount(account)
      for (let attempt = 1; attempt <= MAX_ACCOUNT_ATTEMPTS; attempt += 1) {
        try {
          await withTimeout(
            runDouyinAccount(current.context!, account, yiyans, includeYiyanSource),
            ATTEMPT_TIMEOUT_MS,
            `${account.name} 单轮执行超时`,
          )
          break
        } catch (error) {
          const accountError = toError(error)
          const degraded =
            error instanceof DegradedChatPageError || /单轮执行超时/.test(accountError.message)

          if (degraded && attempt < MAX_ACCOUNT_ATTEMPTS) {
            console.log(
              `[${account.name}] ${accountError.message}，重启浏览器重试（第 ${attempt + 1} 次）`,
            )
            await restartBrowser(account)
            continue
          }
          failures.push(
            new Error(`[${account.name}] ${accountError.message}`, { cause: accountError }),
          )
          console.error(`账号执行失败：${account.name}`, accountError)
          break
        }
      }
    }

    if (!autoClose) {
      const readline = createInterface({
        input,
        output,
      })

      await readline.question('所有账号已执行完成，按回车键关闭浏览器...')
      readline.close()
    }

    if (failures.length > 0) {
      throw new AggregateError(failures, `${failures.length} 个抖音账号执行失败`)
    }
  } finally {
    // 无论任务是否失败，都关闭浏览器以释放 Playwright 持有的进程句柄。
    await closeCurrent()
  }
}

/**
 * 使用独立浏览器上下文执行一个抖音账号，避免不同账号的 Cookie 相互污染。
 *
 * @param context 当前账号专用的浏览器上下文。
 * @param account 当前执行的抖音账号配置。
 * @param yiyans 可供消息模板使用的一言列表。
 * @param includeYiyanSource 默认消息是否包含一言出处。
 * @returns 账号执行完成后的 Promise。
 */
async function runDouyinAccount(
  context: BrowserContext,
  account: DouyinAccount,
  yiyans: Yiyan[],
  includeYiyanSource: boolean,
): Promise<void> {
  let page: Page | undefined
  const startedAt = Date.now()

  try {
    console.log(`开始执行账号：${account.name}`)
    // 抖音登录 Cookie 是 session cookie，浏览器关闭即失效；
    // 扫码登录导出的新鲜 Cookie 需要在每次启动时重新注入，才能恢复创作中心登录态。
    if (account.cookies.length > 0 && process.env.DOUYIN_USE_PROFILE !== '1') {
      await context.addCookies(account.cookies)
      console.log(`[${account.name}] 已注入 ${account.cookies.length} 条 Cookie`)
    }

    page = await context.newPage()
    // commit 在导航提交时就返回；domcontentloaded 在 N1 上经常超过 30 秒，
    // 以前会被误判成 Cookie 失效。真正是否登录仍由搜索框是否出现决定。
    // 2026-12 起 www.douyin.com/chat 对部分账号只返回极简会话列表、搜索失效；
    // 改用创作中心私信页（互动管理→私信管理），好友、火花天数、发送都正常。
    // 先打开创作中心首页完成 SPA 鉴权，深链直接进私信页常被重定向回首页。
    await page.goto('https://creator.douyin.com/', {
      waitUntil: 'commit',
      timeout: 90000,
    })
    await page.waitForTimeout(8000)
    await page.goto('https://creator.douyin.com/creator-micro/data/following/chat', {
      waitUntil: 'commit',
      timeout: 90000,
    })

    // Cookie 注入登录后可能弹出「是否保存登录信息」弹窗，会阻塞聊天页渲染，需先关闭。
    try {
      const saveButton = page
        .getByText('保 存', { exact: true })
        .or(page.getByText('保存', { exact: true }))
        .first()
      await saveButton.waitFor({ state: 'visible', timeout: 8000 })
      await saveButton.click()
      console.log(`[${account.name}] 已关闭保存登录信息弹窗`)
    } catch {
      // 未弹出则继续
    }

    const searchLocator = page.locator('input.semi-input[placeholder="搜索"]').first()
    const conversationLocator = page.locator('.conversationConversationItemwrapper').first()
    // 并行等待搜索框或会话列表，任一先出现就继续；无搜索框的账号不再白等 60 秒。
    const firstReady = await Promise.race([
      searchLocator
        .waitFor({ state: 'visible', timeout: 60000 })
        .then(() => 'search' as const)
        .catch(() => null),
      conversationLocator
        .waitFor({ state: 'visible', timeout: 60000 })
        .then(() => 'list' as const)
        .catch(() => null),
    ])

    // 部分账号的私信页不渲染搜索框（UI 差异），只要会话列表可见就继续走「列表直点」。
    let searchInput: Locator | null = null
    let listReady = false
    if (firstReady === 'search') {
      searchInput = searchLocator
      listReady = true
    } else if (firstReady === 'list') {
      // 列表先出现时再看一眼搜索框，若很快也渲染出来仍优先用搜索。
      const searchAppeared = await searchLocator
        .waitFor({ state: 'visible', timeout: 3000 })
        .then(() => true)
        .catch(() => false)
      if (searchAppeared) {
        searchInput = searchLocator
      } else {
        console.log(`[${account.name}] 无搜索框，改用会话列表直点模式`)
      }
      listReady = true
    }

    if (!listReady) {
      // 记录页面状态，区分登录失效（passport 跳转）、风控挑战页与纯白屏。
      const currentPage = page
      const pageState = await withTimeout(
        currentPage.evaluate(() => ({
          url: location.href,
          title: document.title,
          bodyText: document.body ? document.body.innerText.slice(0, 120) : '',
        })),
        5000,
        '读取页面状态超时',
      ).catch(() => ({ url: currentPage.url(), title: '', bodyText: '' }))
      console.log(
        `[${account.name}] 搜索框与会话列表都未出现，页面状态：${JSON.stringify(pageState)}`,
      )
      // 渲染进程卡死时同进程关页/开页也会一起挂住，直接交给外层重启整只浏览器。
      throw new DegradedChatPageError(
        '聊天页未渲染（搜索框与会话列表均不可见，Cookie 也可能已经失效）',
      )
    }

    await waitForChatListReady(page, account.name)
    await waitForChatListSettled(page, account.name)

    // 会话列表就挂在名字旁边的数字就是火花天数，发送前先抓一份存进看板库。
    const sparkDays = await scrapeSparkDays(account.name, page)
    await recordSparkDays(account.name, sparkDays)

    // 自动模式直接续当天列表里所有带火花标记的会话，好友改昵称也不受影响。
    let targetNames: string[]

    if (account.targetMode === 'auto') {
      targetNames = selectAutoTargets(account.name, sparkDays, account.targetExclude)

      if (targetNames.length === 0 && sparkDays.size === 0) {
        // 抖音偶尔整场都不下发火花徽标，直接退回最近的历史名单，避免当天断火。
        targetNames = await resolveFallbackTargets(account.name, account.targetExclude)

        if (targetNames.length === 0) {
          throw new DegradedChatPageError('会话列表未渲染出火花数据，且没有历史火花名单可兜底')
        }

        console.log(
          `[${account.name}] 火花数据未渲染，改用历史火花名单兜底：${targetNames.join('、')}`,
        )
      }
    } else {
      targetNames = account.targetNames
    }

    // 记录未命中的会话，等其余好友都发完再统一报错，避免一个人改名连累当天所有人。
    const missingNames: string[] = []
    const failedNames: string[] = []
    // 当天已成功发送过的好友，避免失败重试时重复打扰。
    const sentToday = await loadSentTargets(account.name)
    let sentCount = 0
    // 火花数据缺失时，若连续两个会话都打不开，说明列表/搜索处于降级状态，
    // 继续逐个尝试只会耗光整轮时间，应尽快交给外层重启浏览器。
    let consecutiveOpenFailures = 0
    const abortIfListDegraded = () => {
      if (sparkDays.size === 0 && consecutiveOpenFailures >= 2) {
        throw new DegradedChatPageError('会话列表降级（连续打开会话失败，火花数据也未渲染）')
      }
    }
    const needsYiyan =
      account.messageTemplate === undefined ||
      /\{\{\s*(yiyan|from)\s*\}\}/.test(account.messageTemplate)

    for (const targetName of targetNames) {
      if (sentToday.has(targetName)) {
        console.log(`[${account.name}] 今天已发送过，跳过：${targetName}`)
        continue
      }

      console.log(`[${account.name}] 开始打开会话：${targetName}`)

      const editorInput = page
        .locator(
          '.messageEditorimChatEditorContainer [data-slate-editor="true"][contenteditable="true"]',
        )
        .first()

      // 新聊天页从搜索结果点「发消息」经常一直转圈，直接点会话列表更稳。
      let openResult = await openConversationFromList(page, editorInput, account.name, targetName)

      if (openResult === 'not-found') {
        if (searchInput) {
          console.log(`[${account.name}] 列表里没找到会话，改用搜索兜底：${targetName}`)
          openResult = await openConversation(
            page,
            searchInput,
            editorInput,
            account.name,
            targetName,
          )
        } else {
          console.log(`[${account.name}] 列表中没有该会话，且此账号无搜索框：${targetName}`)
        }
      }

      if (openResult === 'not-found') {
        await captureFailureScreenshot(page, `${account.name}-${targetName}-search`)
        console.log(`[${account.name}] 找不到搜索结果，已跳过：${targetName}`)
        missingNames.push(targetName)
        consecutiveOpenFailures += 1
        abortIfListDegraded()
        continue
      }

      if (openResult === 'failed') {
        await captureFailureScreenshot(page, `${account.name}-${targetName}-open`)
        console.log(`[${account.name}] 打开私信失败，已跳过：${targetName}`)
        failedNames.push(targetName)
        consecutiveOpenFailures += 1
        abortIfListDegraded()
        continue
      }

      consecutiveOpenFailures = 0
      await editorInput.click()

      let message: string

      if (account.messageTemplate !== undefined) {
        message = renderMessageTemplate(account.messageTemplate, {
          account: account.name,
          friend: targetName,
          yiyan: needsYiyan ? pickRandomYiyan(yiyans) : undefined,
          streak: sparkDays.get(normalizeSparkName(targetName))?.days,
        })
      } else {
        const yiyan = pickRandomYiyan(yiyans)
        message = includeYiyanSource ? `${yiyan.hitokoto}\n——「${yiyan.from}」` : yiyan.hitokoto
      }

      if (!message.trim()) {
        console.log(`[${account.name}] 消息模板渲染为空，已跳过：${targetName}`)
        failedNames.push(targetName)
        continue
      }

      await page.keyboard.insertText(message)
      await page.keyboard.press('Enter')
      sentToday.add(targetName)
      sentCount += 1
      await saveSentTargets(account.name, sentToday)
      console.log(`[${account.name}] 已发送消息：${targetName}`)
      await page.waitForTimeout(1000)
    }

    await page.waitForTimeout(5000)

    await pushDailyDigest(account, targetNames, sparkDays, sentCount, missingNames, failedNames)

    if (account.targetMode === 'auto' && missingNames.length === 0 && failedNames.length === 0) {
      // 当天没有火花会话时也要落一份已发送记录，否则 09:30 看门狗会误报未完成。
      await saveSentTargets(account.name, sentToday)
      await markAutoRunCompleted(account.name)
    }

    await appendRunRecord({
      ts: dayjs().format('YYYY-MM-DD HH:mm:ss'),
      account: account.name,
      captured: sparkDays.size,
      targets: targetNames.length,
      sent: sentCount,
      missing: missingNames,
      failed: failedNames,
      retried: [],
      anomalies: [],
      durationSec: Math.round((Date.now() - startedAt) / 1000),
    })

    if (missingNames.length > 0 || failedNames.length > 0) {
      const detail = [
        missingNames.length > 0 ? `未找到：${missingNames.join('、')}` : '',
        failedNames.length > 0 ? `打开私信超时：${failedNames.join('、')}` : '',
      ]
        .filter(Boolean)
        .join('；')
      const hint =
        account.targetMode === 'auto'
          ? '自动模式按会话列表的火花标记选人，重复失败请检查登录态或聊天页搜索是否正常。'
          : '好友改昵称是最常见的原因，建议在抖音中为好友设置备注名，' +
            '并把备注名填入账号的 targetNames，这样好友再改昵称也不会影响续火。'
      throw new Error(`以下会话未成功续火，火花可能已经中断：${detail}。${hint}`)
    }

    console.log(
      `账号执行完成：${account.name}（耗时 ${Math.round((Date.now() - startedAt) / 1000)} 秒）`,
    )
  } catch (error) {
    await captureFailureScreenshot(page, account.name)
    throw error
  }
}

/**
 * 等待会话列表真正渲染出数据再开始搜索。
 *
 * 搜索框会先于会话列表渲染，若此时就输入关键词，抖音的搜索索引尚未就绪，
 * 结果面板会一直为空，导致好友被误判成「改名了」。
 *
 * @param page 当前账号的聊天页。
 * @param accountName 账号名称，仅用于日志。
 * @returns 等待结束后的 Promise，超时也不抛错，交给后续搜索重试兜底。
 */
async function waitForChatListReady(page: Page, accountName: string): Promise<void> {
  // 创作中心私信页的 SPA 外壳先挂载（搜索框先出现），会话条目要等 IM 初始化
  // 响应（几百 KB 的 protobuf）解析完才渲染，慢的时候要一两分钟。
  // 之前只等「含 conversation 类的元素可见」会匹配到筛选栏，导致列表还是空的时候就开始抓取。
  const deadline = Date.now() + CHAT_PAGE_READY_TIMEOUT
  let rows = 0
  while (Date.now() < deadline) {
    rows = await page
      .locator('.conversationConversationItemwrapper')
      .count()
      .catch(() => 0)
    if (rows > 0) {
      break
    }
    await page.waitForTimeout(3000)
  }

  if (rows === 0) {
    console.log(`[${accountName}] 会话列表未在预期时间内出现，将依赖搜索重试兜底`)
  } else {
    console.log(`[${accountName}] 会话列表已渲染 ${rows} 个会话`)
  }

  // 会话列表的头像与最近消息还会继续拉取，等网络安静下来搜索命中率更高。
  await page.waitForLoadState('networkidle', { timeout: CHAT_PAGE_IDLE_TIMEOUT }).catch(() => {})
}

/**
 * 新聊天页的会话列表分批渲染，刚出现搜索框时火花徽标还没挂上。
 * 这里等列表项数量连续稳定一段时间再抓取，避免漏掉大部分好友。
 */
async function waitForChatListSettled(page: Page, accountName: string): Promise<void> {
  // 抖音的会话列表在加载后需要一段"无人打扰"的静置时间才会挂上火花徽标；
  // 频繁的 locator 轮询反而会打断这个过程，所以这里只做纯等待。
  await page.waitForTimeout(20000)
  console.log(`[${accountName}] 会话列表已静置 20 秒，开始抓取`)
}

/**
 * 带重试地搜索会话，避免把「数据还没加载好」误判成「好友改了昵称」。
 *
 * 每一轮都重新清空输入框并等待旧结果消失，防止上一个好友的残留结果被当成命中。
 *
 * @param page 当前账号的聊天页。
 * @param searchInput 聊天页左侧的搜索输入框。
 * @param accountName 账号名称，仅用于日志。
 * @param targetName 需要搜索的好友昵称或备注名。
 * @returns 命中的搜索结果项，全部重试都没命中时返回 undefined。
 */
async function searchConversation(
  page: Page,
  searchInput: Locator,
  accountName: string,
  targetName: string,
): Promise<Locator | undefined> {
  const searchResult = page
    .locator('.SearchPanelitembox')
    .filter({
      has: page.getByText(targetName, { exact: true }),
    })
    .first()

  for (let attempt = 1; attempt <= SEARCH_RETRY_LIMIT; attempt += 1) {
    await searchInput.fill('')
    // 等旧的结果面板收起，否则会读到上一个好友残留的列表项。
    await page
      .locator('.SearchPanelitembox')
      .first()
      .waitFor({ state: 'hidden', timeout: SEARCH_RESULT_TIMEOUT })
      .catch(() => {})
    await page.waitForTimeout(SEARCH_INPUT_RESET_DELAY)
    await searchInput.fill(targetName)

    const searchResultVisible = await searchResult
      .waitFor({ state: 'visible', timeout: SEARCH_RESULT_TIMEOUT })
      .then(() => true)
      .catch(() => false)

    if (searchResultVisible) {
      return searchResult
    }

    if (attempt < SEARCH_RETRY_LIMIT) {
      console.log(
        `[${accountName}] 第 ${attempt} 次搜索未命中，${SEARCH_RETRY_INTERVAL} 毫秒后重试：${targetName}`,
      )
      await page.waitForTimeout(SEARCH_RETRY_INTERVAL)
    }
  }

  return undefined
}

/**
 * 点击搜索结果里的「发消息」并确认私信编辑框出现。
 *
 * N1 上的 Chromium 在内存紧张时会把一次点击拖到 5 秒以上，原来固定 5 秒的超时
 * 会直接抛错，连累同一批次后面的好友全部漏发。这里放宽超时并重试一次，
 * 实在打不开就返回失败，由调用方记录后继续下一个人。
 *
 * @param page 当前账号的聊天页。
 * @param searchInput 聊天页左侧的搜索输入框。
 * @param editorInput 私信编辑框。
 * @param accountName 账号名称，仅用于日志。
 * @param targetName 需要打开私信的好友昵称或备注名。
 * @returns 打开结果：成功、搜不到，或点击超时失败。
 */
async function openConversation(
  page: Page,
  searchInput: Locator,
  editorInput: Locator,
  accountName: string,
  targetName: string,
): Promise<'opened' | 'not-found' | 'failed'> {
  let sawSearchResult = false

  for (let attempt = 1; attempt <= CONVERSATION_RETRY_LIMIT; attempt += 1) {
    const searchResult = await searchConversation(page, searchInput, accountName, targetName)

    if (!searchResult) {
      return sawSearchResult ? 'failed' : 'not-found'
    }

    sawSearchResult = true

    try {
      await searchResult
        .getByText(/^(发消息|发私信)$/)
        .click({ timeout: CONVERSATION_OPEN_TIMEOUT })
    } catch (error) {
      console.log(
        `[${accountName}] 第 ${attempt} 次点击「发消息」超时：${targetName}（${toError(error).message.split('\n')[0]}）`,
      )
      await page.keyboard.press('Escape').catch(() => {})
      await page.waitForTimeout(CONVERSATION_RETRY_INTERVAL)
      continue
    }

    const editorVisible = await editorInput
      .waitFor({ state: 'visible', timeout: CONVERSATION_OPEN_TIMEOUT })
      .then(() => true)
      .catch(() => false)

    if (editorVisible) {
      console.log(`[${accountName}] 已打开私信：${targetName}`)
      return 'opened'
    }

    console.log(`[${accountName}] 私信编辑框未出现，准备重试：${targetName}`)
    await page.waitForTimeout(CONVERSATION_RETRY_INTERVAL)
  }

  return 'failed'
}

/**
 * 直接点击左侧会话列表里的好友打开聊天，避免走搜索结果里的「发消息」。
 */
async function openConversationFromList(
  page: Page,
  editorInput: Locator,
  accountName: string,
  targetName: string,
): Promise<'opened' | 'not-found' | 'failed'> {
  const index = await findConversationIndex(page, targetName)

  if (index === -1) {
    return 'not-found'
  }

  try {
    await page
      .locator('.conversationConversationItemwrapper')
      .nth(index)
      .click({ timeout: CONVERSATION_OPEN_TIMEOUT })
  } catch (error) {
    console.log(
      `[${accountName}] 点击会话失败：${targetName}（${toError(error).message.split('\n')[0]}）`,
    )
    return 'failed'
  }

  const editorVisible = await editorInput
    .waitFor({ state: 'visible', timeout: CONVERSATION_OPEN_TIMEOUT })
    .then(() => true)
    .catch(() => false)

  if (!editorVisible) {
    console.log(`[${accountName}] 私信编辑框未出现：${targetName}`)
    return 'failed'
  }

  console.log(`[${accountName}] 已打开会话：${targetName}`)
  return 'opened'
}

/**
 * 在虚拟滚动的会话列表里找到目标好友的序号，找不到返回 -1。
 */
async function findConversationIndex(page: Page, targetName: string): Promise<number> {
  const readIndex = () =>
    page
      .evaluate((name) => {
        const items = Array.from(document.querySelectorAll('.conversationConversationItemwrapper'))

        return items.findIndex(
          (item) =>
            (item.querySelector('.conversationConversationItemtitle')?.textContent ?? '')
              .replace(/\s+/g, ' ')
              .trim() === name,
        )
      }, targetName)
      .catch(() => -1)

  await scrollConversationList(page, 'top')
  await page.waitForTimeout(400)

  for (let round = 0; round < 25; round += 1) {
    const index = await withTimeout(readIndex(), 20000, '读取会话序号超时').catch(() => -1)

    if (index >= 0) {
      return index
    }

    const moved = await scrollConversationList(page, 'down')

    if (!moved) {
      break
    }

    await page.waitForTimeout(800)
  }

  return -1
}

/**
 * 滚动会话列表：top 回到顶部，down 往下翻一屏。返回列表是否发生滚动。
 */
async function scrollConversationList(page: Page, mode: 'top' | 'down'): Promise<boolean> {
  return page
    .evaluate((direction) => {
      let el: HTMLElement | null =
        document.querySelector('.conversationConversationItemwrapper')?.parentElement ?? null

      while (el) {
        const style = getComputedStyle(el)

        if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) {
          break
        }

        el = el.parentElement
      }

      if (!el) {
        return false
      }

      if (direction === 'top') {
        el.scrollTop = 0
        return true
      }

      const before = el.scrollTop
      el.scrollTop = Math.min(el.scrollTop + el.clientHeight, el.scrollHeight)

      return el.scrollTop !== before
    }, mode)
    .catch(() => false)
}

/**
 * 解析命令行 --account：支持 `--account 账号A,账号B`、`-a 账号A`、`--account=账号A`。
 */
function resolveCliAccountFilter(): string[] {
  const args = process.argv.slice(2)
  const names: string[] = []

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''

    if (arg === '--account' || arg === '-a') {
      const next = args[index + 1]
      if (!next || next.startsWith('-')) {
        throw new Error(`${arg} 后面需要指定账号名，例如：--account 泡面`)
      }
      names.push(...parseNameList(next, arg))
      index += 1
      continue
    }

    if (arg.startsWith('--account=')) {
      const parsed = parseNameList(arg.slice('--account='.length), '--account')
      if (parsed.length === 0) {
        throw new Error('--account 后面需要指定账号名，例如：--account 泡面')
      }
      names.push(...parsed)
    }
  }

  return [...new Set(names)]
}

interface RunRecord {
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

/**
 * 追加一条运行记录到 data/runs.jsonl，供看板的运行记录表格展示。
 */
async function appendRunRecord(record: RunRecord): Promise<void> {
  try {
    const file = process.env.SPARK_RUNS_PATH?.trim() || `${SPARK_HISTORY_DIRECTORY}/runs.jsonl`
    await mkdir(SPARK_HISTORY_DIRECTORY, { recursive: true })
    await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
  } catch (error) {
    console.error('写入运行记录失败:', toError(error).message)
  }
}

function sentStatePath(accountName: string): string {
  return `${SENT_STATE_DIRECTORY}/sent-${dayjs().format('YYYY-MM-DD')}-${toSafeFileName(accountName)}.json`
}

/**
 * 读取当天已成功发送的好友名单，用于失败重试时跳过，避免重复发消息。
 */
async function loadSentTargets(accountName: string): Promise<Set<string>> {
  try {
    const raw = await readFile(sentStatePath(accountName), 'utf8')
    const parsed: unknown = JSON.parse(raw)

    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [],
    )
  } catch {
    return new Set()
  }
}

async function saveSentTargets(accountName: string, names: Set<string>): Promise<void> {
  try {
    await mkdir(SENT_STATE_DIRECTORY, { recursive: true })
    await writeFile(sentStatePath(accountName), JSON.stringify([...names]), 'utf8')
  } catch (error) {
    console.error('保存已发送名单失败:', toError(error).message)
  }
}

/**
 * 在页面仍可访问时保存失败现场，且不让截图错误覆盖原始任务异常。
 */
async function captureFailureScreenshot(
  page: Page | undefined,
  accountName: string,
): Promise<void> {
  if (!page || page.isClosed()) {
    return
  }

  try {
    await mkdir(FAILURE_SCREENSHOT_DIRECTORY, { recursive: true })
    const screenshotPath = `${FAILURE_SCREENSHOT_DIRECTORY}/failure-screenshot-${toSafeFileName(accountName)}.png`
    await page.screenshot({
      path: screenshotPath,
      fullPage: true,
    })
    console.log(`已保存失败截图：${screenshotPath}`)
  } catch (error) {
    console.error('保存失败截图失败:', error)
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * 解析 Playwright 可选的浏览器启动路径。
 */
function resolveBrowserPath(): string | undefined {
  const browserPathFromEnv = process.env.PLAYWRIGHT_BROWSER_PATH?.trim()

  if (browserPathFromEnv) {
    return browserPathFromEnv
  }

  return undefined
}

/**
 * 解析持久化浏览器配置目录；设置后复用扫码登录保存的登录态，而不是注入 Cookie。
 */
function resolveProfileDir(): string | undefined {
  const profileDir = process.env.DOUYIN_PROFILE_DIR?.trim()

  return profileDir || undefined
}

/**
 * 解析 Playwright 是否使用无头模式。
 */
function resolveHeadless(): boolean {
  const headless = process.env.PLAYWRIGHT_HEADLESS?.trim().toLowerCase()

  if (!headless) {
    return true
  }

  if (headless === 'true') {
    return true
  }

  if (headless === 'false') {
    return false
  }

  throw new Error('PLAYWRIGHT_HEADLESS 只能配置为 true 或 false')
}

/**
 * 解析脚本结束后是否自动关闭浏览器。
 */
function resolveAutoClose(): boolean {
  const autoClose = process.env.AUTO_CLOSE?.trim().toLowerCase()

  if (!autoClose) {
    return true
  }

  if (autoClose === 'true') {
    return true
  }

  if (autoClose === 'false') {
    return false
  }

  throw new Error('AUTO_CLOSE 只能配置为 true 或 false')
}

/**
 * 解析发送一言时是否携带出处。
 */
function resolveYiyanIncludeSource(): boolean {
  const includeSource = process.env[YIYAN_INCLUDE_SOURCE_KEY]?.trim().toLowerCase()

  if (!includeSource || includeSource === 'true') {
    return true
  }

  if (includeSource === 'false') {
    return false
  }

  throw new Error(`${YIYAN_INCLUDE_SOURCE_KEY} 只能配置为 true 或 false`)
}

/**
 * 解析续火目标模式：static 用固定名单，auto 按会话列表的火花标记自动选人。
 * 未配置时返回 undefined，由调用方决定默认值（新配置默认 auto，旧版单账号默认 static）。
 */
function resolveTargetMode(): TargetMode | undefined {
  const mode = process.env[DOUYIN_TARGET_MODE_KEY]?.trim().toLowerCase()

  if (!mode) {
    return undefined
  }

  if (mode === 'static' || mode === 'auto') {
    return mode
  }

  throw new Error(`${DOUYIN_TARGET_MODE_KEY} 只能配置为 static 或 auto`)
}

/**
 * 解析自动模式下不续火的名单，未配置时为空数组。
 */
function resolveTargetExclude(): string[] {
  const text = process.env[DOUYIN_TARGET_EXCLUDE_KEY]?.trim()

  if (!text) {
    return []
  }

  if (text.startsWith('[')) {
    return parseNameList(parseJson(text, DOUYIN_TARGET_EXCLUDE_KEY), DOUYIN_TARGET_EXCLUDE_KEY)
  }

  return parseNameList(text, DOUYIN_TARGET_EXCLUDE_KEY)
}

/**
 * 解析自定义火花消息模板，未配置时返回 undefined 以沿用默认的一言格式。
 */
function resolveSparkMessageTemplate(): string | undefined {
  const template = process.env[SPARK_MESSAGE_TEMPLATE_KEY]?.trim()

  if (!template) {
    return undefined
  }

  return normalizeMessageTemplate(template, SPARK_MESSAGE_TEMPLATE_KEY)
}

/**
 * 校验并标准化消息模板。
 */
function normalizeMessageTemplate(template: string, sourceName: string): string {
  // 启动时就校验占位符，避免把写错的 {{xxx}} 原样发给好友。
  const unknownPlaceholders = [
    ...new Set(
      [...template.matchAll(MESSAGE_TEMPLATE_PLACEHOLDER_PATTERN)]
        .map((match) => match[1])
        .filter(
          (name) => !MESSAGE_TEMPLATE_PLACEHOLDERS.includes(name as MessageTemplatePlaceholder),
        ),
    ),
  ]

  if (unknownPlaceholders.length > 0) {
    throw new Error(
      `${sourceName} 中存在未识别的占位符：${unknownPlaceholders
        .map((name) => `{{${name}}}`)
        .join(
          '、',
        )}。支持的占位符：${MESSAGE_TEMPLATE_PLACEHOLDERS.map((name) => `{{${name}}}`).join(' ')}`,
    )
  }

  // .env 中难以书写多行值，因此支持用字面 \n 表示换行。
  return template.replace(/\\n/g, '\n')
}

/**
 * 将消息模板渲染为实际发送的文本。
 */
export function renderMessageTemplate(template: string, context: MessageTemplateContext): string {
  // 定时任务跑在 UTC 时区的 runner 上，日期占位符统一按上海时区计算。
  const now = dayjs().tz('Asia/Shanghai')
  const placeholderValues: Record<MessageTemplatePlaceholder, string> = {
    account: context.account,
    friend: context.friend,
    yiyan: context.yiyan?.hitokoto ?? '',
    from: context.yiyan?.from ?? '',
    date: now.format('YYYY-MM-DD'),
    time: now.format('HH:mm'),
    weekday: now.format('dddd'),
    streak: context.streak === undefined ? '' : String(context.streak),
    festival: resolveFestivalGreeting(context.friend),
    greeting: resolveTimeGreeting(now.hour()),
  }

  // 占位符当天没有内容时（抓不到火花天数、今天不是节日），整行去掉，
  // 免得发出「今天是我们第  天」这种残缺句子。
  const keptLines = template.split('\n').filter((line) => {
    const names = [...line.matchAll(MESSAGE_TEMPLATE_PLACEHOLDER_PATTERN)].map((match) => match[1])
    return names.every(
      (name) => (placeholderValues[name as MessageTemplatePlaceholder] ?? '') !== '',
    )
  })

  return keptLines
    .join('\n')
    .replace(/\n{2,}/g, '\n')
    .replace(/^\n+|\n+$/g, '')
    .replace(MESSAGE_TEMPLATE_PLACEHOLDER_PATTERN, (_match, name: string) => {
      return placeholderValues[name as MessageTemplatePlaceholder] ?? ''
    })
}

function normalizeSparkName(value: string): string {
  return value.replace(/\s+/g, '')
}

/**
 * 自动模式：会话列表里所有带火花标记的会话都是续火目标。
 * 排除名单按去掉空白后的名字匹配，避免名字里多一个空格就排除失效。
 */
function selectAutoTargets(
  accountName: string,
  sparkDays: Map<string, SparkDayEntry>,
  excludeNames: string[],
): string[] {
  const excluded = new Set(excludeNames.map(normalizeSparkName))
  const targets: string[] = []

  for (const [key, entry] of sparkDays) {
    if (!excluded.has(key)) {
      targets.push(entry.name)
    }
  }

  console.log(`[${accountName}] 自动续火目标 ${targets.length} 个：${targets.join('、')}`)
  return targets
}

function autoDoneStatePath(accountName: string): string {
  return `${SENT_STATE_DIRECTORY}/auto-done-${dayjs().format('YYYY-MM-DD')}-${toSafeFileName(accountName)}.json`
}

/**
 * 自动模式当天是否已经完整跑过一轮，避免 08:10/20:10 的兜底重试重复启动浏览器。
 */
async function hasAutoRunCompleted(accountName: string): Promise<boolean> {
  try {
    await readFile(autoDoneStatePath(accountName), 'utf8')
    return true
  } catch {
    return false
  }
}

async function markAutoRunCompleted(accountName: string): Promise<void> {
  try {
    await mkdir(SENT_STATE_DIRECTORY, { recursive: true })
    await writeFile(autoDoneStatePath(accountName), dayjs().format('YYYY-MM-DD HH:mm:ss'), 'utf8')
  } catch (error) {
    console.error('写入自动续火完成标记失败:', toError(error).message)
  }
}

function resolveTimeGreeting(hour: number): string {
  if (hour < 5) {
    return '夜深了'
  }

  if (hour < 9) {
    return '早上好'
  }

  if (hour < 12) {
    return '上午好'
  }

  if (hour < 14) {
    return '中午好'
  }

  if (hour < 18) {
    return '下午好'
  }

  return '晚上好'
}

/**
 * 解析当天该对某个好友说的节日话术：生日优先，其次固定日期节日。
 */
function resolveFestivalGreeting(friend: string): string {
  const today = dayjs().tz('Asia/Shanghai').format('MM-DD')
  const birthdays = resolveJsonStringMap(SPARK_BIRTHDAYS_KEY)

  if (birthdays[friend] === today) {
    return `今天是你的生日🎂 生日快乐！`
  }

  return { ...BUILTIN_FESTIVALS, ...resolveJsonStringMap(SPARK_FESTIVALS_KEY) }[today] ?? ''
}

/**
 * 读取形如 {"key":"value"} 的环境变量配置，非法内容只告警不中断任务。
 */
function resolveJsonStringMap(key: string): Record<string, string> {
  const text = process.env[key]?.trim()

  if (!text) {
    return {}
  }

  try {
    const value = JSON.parse(text) as unknown

    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return {}
    }

    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    )
  } catch {
    console.error(`${key} 不是有效的 JSON 对象，已忽略`)
    return {}
  }
}

/**
 * 从会话列表抓取每个好友的火花天数。
 *
 * 抖音把火花天数直接显示在好友昵称右边（如「皓麦 102」），
 * 只有连续火花中断后才会显示「重燃中 1/3」，这种没有具体天数，只存原文。
 */
export async function scrapeSparkDays(
  accountName: string,
  page: Page,
): Promise<Map<string, SparkDayEntry>> {
  const sparkDays = new Map<string, SparkDayEntry>()
  const readRows = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('.conversationConversationItemwrapper')).map((item) => ({
        name: (item.querySelector('.conversationConversationItemtitle')?.textContent ?? '')
          .replace(/\s+/g, ' ')
          .trim(),
        // 火花天数在 commonStreakstreakContainer 里；同一位置的 TagNextToTitleleft
        // 还会混入「刚刚」「12:45」这类时间标签，不能按外层类名抓。
        badge: (item.querySelector('[class*="streakstreakcontainer" i]')?.textContent ?? '').trim(),
      })),
    )

  const collect = (rows: Array<{ name: string; badge: string }>) => {
    for (const row of rows) {
      if (!row.name || !row.badge) {
        continue
      }

      sparkDays.set(normalizeSparkName(row.name), {
        name: row.name,
        days: /^\d+$/.test(row.badge) ? Number(row.badge) : undefined,
        raw: row.badge,
      })
    }
  }

  try {
    // 会话列表是虚拟滚动的，火花徽标只有滚到可视区才会渲染，必须逐屏收集。
    await scrollConversationList(page, 'top')
    await page.waitForTimeout(500)

    for (let round = 0; round < 25; round += 1) {
      collect(await withTimeout(readRows(), 30000, '读取火花列表超时').catch(() => []))
      const moved = await scrollConversationList(page, 'down')
      await page.waitForTimeout(900)

      if (!moved) {
        break
      }
    }

    // 滚到底后再读一次，接住最后一次懒加载出来的会话。
    collect(await withTimeout(readRows(), 30000, '读取火花列表超时').catch(() => []))

    // 火花徽标比会话条目晚一步挂载，第一轮为空时静置后再试一次。
    if (sparkDays.size === 0) {
      await page.waitForTimeout(20000)
      await scrollConversationList(page, 'top')
      await page.waitForTimeout(500)
      collect(await withTimeout(readRows(), 30000, '读取火花列表超时').catch(() => []))
    }

    console.log(`[${accountName}] 抓到 ${sparkDays.size} 个会话的火花天数`)
  } catch (error) {
    console.error(`[${accountName}] 抓取火花天数失败:`, toError(error).message)
  }

  return sparkDays
}

/**
 * 给可能卡死的 Playwright 调用加超时；计时器不会阻止进程退出。
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}（${Math.round(ms / 1000)} 秒）`)), ms)
    timer.unref?.()

    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 火花徽标是抖音按会话随机下发的，偶尔整场都不渲染。
 * 这种情况下退回最近 7 天出现过的火花好友，避免当天续火中断。
 */
async function resolveFallbackTargets(accountName: string, exclude: string[]): Promise<string[]> {
  try {
    const db = new Database(SPARK_HISTORY_DB, { readonly: true })

    try {
      const rows = db
        .query(
          `SELECT friend, MAX(day) AS lastDay FROM spark_history
           WHERE account = ?1
           GROUP BY friend`,
        )
        .all(accountName) as Array<{ friend: string; lastDay: string }>

      const cutoff = dayjs().tz('Asia/Shanghai').subtract(7, 'day').format('YYYY-MM-DD')
      const excluded = new Set(exclude.map(normalizeSparkName))

      return rows
        .filter((row) => row.lastDay >= cutoff && !excluded.has(normalizeSparkName(row.friend)))
        .map((row) => row.friend)
    } finally {
      db.close()
    }
  } catch (error) {
    console.error(`[${accountName}] 读取历史火花名单失败:`, toError(error).message)
    return []
  }
}

/**
 * 把当天抓到的火花天数写入 sqlite，供局域网看板画趋势。
 */
export async function recordSparkDays(
  accountName: string,
  sparkDays: Map<string, SparkDayEntry>,
): Promise<void> {
  if (sparkDays.size === 0) {
    return
  }

  try {
    await mkdir(SPARK_HISTORY_DIRECTORY, { recursive: true })
    const db = new Database(SPARK_HISTORY_DB, { create: true })

    try {
      db.run(`CREATE TABLE IF NOT EXISTS spark_history (
        day TEXT NOT NULL,
        account TEXT NOT NULL,
        friend TEXT NOT NULL,
        days INTEGER,
        raw TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (day, account, friend)
      )`)

      const now = dayjs().tz('Asia/Shanghai')
      const statement = db.prepare(
        `INSERT INTO spark_history (day, account, friend, days, raw, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(day, account, friend) DO UPDATE SET
           days = excluded.days,
           raw = excluded.raw,
           created_at = excluded.created_at`,
      )
      const insertAll = db.transaction((entries: SparkDayEntry[]) => {
        for (const entry of entries) {
          statement.run(
            now.format('YYYY-MM-DD'),
            accountName,
            entry.name,
            entry.days ?? null,
            entry.raw,
            now.format('YYYY-MM-DD HH:mm:ss'),
          )
        }
      })

      insertAll([...sparkDays.values()])
    } finally {
      db.close()
    }

    console.log(`[${accountName}] 火花天数已写入 ${SPARK_HISTORY_DB}`)
  } catch (error) {
    console.error('写入火花天数失败:', toError(error).message)
  }
}

/**
 * 任务结束后推一条带内容的日报到手机，替掉只有「成功/失败」的状态通知。
 */
async function pushDailyDigest(
  account: DouyinAccount,
  targetNames: string[],
  sparkDays: Map<string, SparkDayEntry>,
  sentCount: number,
  missingNames: string[],
  failedNames: string[],
): Promise<void> {
  if (process.env[SPARK_DAILY_DIGEST_KEY]?.trim().toLowerCase() === 'false') {
    return
  }

  const now = dayjs().tz('Asia/Shanghai')
  const total = targetNames.length
  const lines = [
    total === 0 ? '续火：会话列表里没有带火花标记的会话' : `续火：${sentCount}/${total} 成功`,
  ]

  const sparkLine = targetNames
    .map((name) => ({ name, entry: sparkDays.get(normalizeSparkName(name)) }))
    .filter((item) => item.entry?.days !== undefined)
    .map((item) => `${item.name} ${item.entry?.days}天`)
    .join('｜')

  if (sparkLine) {
    lines.push(`火花：${sparkLine}`)
  }

  if (missingNames.length > 0) {
    lines.push(`未找到：${missingNames.join('、')}`)
  }

  if (failedNames.length > 0) {
    lines.push(`打开失败：${failedNames.join('、')}`)
  }

  const mark = total === 0 ? 'ℹ️' : sentCount === total ? '✅' : '⚠️'
  const title = `抖音续火 ${mark} ${now.format('MM-DD')} ${sentCount}/${total}`

  try {
    const pushed = await pushDigest(title, lines.join('\n'))
    if (pushed) {
      console.log(`[${account.name}] 已推送每日汇总`)
    }
  } catch (error) {
    console.error('推送每日汇总失败:', toError(error).message)
  }
}

/**
 * 推送每日汇总。支持两种方式（均未配置时静默跳过）：
 * - BARK_PUSH_URL：Bark 服务地址，如 https://api.day.app/你的推送Key
 * - BARK_NOTIFY_COMMAND：自定义脚本路径，参数为「标题 正文 级别」
 */
async function pushDigest(title: string, body: string): Promise<boolean> {
  const barkUrl = process.env[BARK_PUSH_URL_KEY]?.trim()
  if (barkUrl) {
    const response = await fetch(barkUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ title, body, group: '抖音续火' }),
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) {
      throw new Error(`Bark 返回 HTTP ${response.status}`)
    }
    return true
  }

  const command = process.env[BARK_NOTIFY_COMMAND_KEY]?.trim()
  if (command) {
    await promisify(execFile)(command, [title, body, 'active'], { timeout: 15000 })
    return true
  }

  return false
}

/**
 * 解析多账号配置。未配置新变量时，回退到旧的单账号变量。
 */
function resolveDouyinAccounts(globalMessageTemplate: string | undefined): DouyinAccount[] {
  const configuredTargetMode = resolveTargetMode()
  const legacyTargetMode = configuredTargetMode ?? 'static'
  const targetExclude = resolveTargetExclude()
  const loaded = loadAccountsConfig()

  if (!loaded) {
    const name = '默认账号'
    const profileDir = resolveAccountProfileDir(undefined, name)
    const legacyCookieText = process.env[DOUYIN_COOKIE_KEY]?.trim()
    const cookies = legacyCookieText
      ? resolveCookieArray(parseJson(legacyCookieText, DOUYIN_COOKIE_KEY), DOUYIN_COOKIE_KEY)
      : resolveAccountCookiesFromFile(`data/cookies/${name}.json`, name, profileDir !== undefined)
    return [
      {
        name,
        cookies,
        profileDir,
        targetNames: legacyTargetMode === 'auto' ? [] : resolveLegacyDouyinTargetNames(),
        targetMode: legacyTargetMode,
        targetExclude,
        messageTemplate: globalMessageTemplate,
        enabled: true,
      },
    ]
  }

  const accountNames = new Set<string>()

  return loaded.accounts.map((accountValue, index) => {
    const sourceName = `${loaded.source}[${index}]`
    const name = resolveAccountName(accountValue.name, sourceName)

    if (accountNames.has(name)) {
      throw new Error(`${loaded.source} 中存在重复账号名称：${name}`)
    }
    accountNames.add(name)

    const profileDir = resolveAccountProfileDir(accountValue.profileDir, name)
    const cookieFile =
      typeof accountValue.cookieFile === 'string' && accountValue.cookieFile.trim()
        ? accountValue.cookieFile.trim()
        : `data/cookies/${name}.json`
    // 新配置（DOUYIN_ACCOUNTS / accounts.json）未指定模式时默认 auto，开箱即用。
    const accountTargetMode = resolveAccountTargetMode(
      accountValue.targetMode,
      configuredTargetMode ?? 'auto',
      `${sourceName}.targetMode`,
    )
    const accountTargetExclude =
      accountValue.targetExclude !== undefined && accountValue.targetExclude !== null
        ? resolveStringArray(accountValue.targetExclude, `${sourceName}.targetExclude`)
        : targetExclude
    const enabled = resolveAccountEnabled(accountValue.enabled, `${sourceName}.enabled`)

    return {
      name,
      // 已禁用账号不会执行续火，因此不需要强制要求登录 Cookie 存在。
      cookies: enabled
        ? accountValue.cookie !== undefined && accountValue.cookie !== null
          ? resolveCookieArray(accountValue.cookie, `${sourceName}.cookie`)
          : resolveAccountCookiesFromFile(cookieFile, name, profileDir !== undefined)
        : [],
      profileDir,
      targetNames:
        accountTargetMode === 'auto'
          ? resolveOptionalTargetNameArray(accountValue.targetNames, `${sourceName}.targetNames`)
          : resolveTargetNameArray(accountValue.targetNames, `${sourceName}.targetNames`),
      targetMode: accountTargetMode,
      targetExclude: accountTargetExclude,
      messageTemplate: resolveAccountMessageTemplate(
        accountValue.messageTemplate,
        `${sourceName}.messageTemplate`,
        globalMessageTemplate,
      ),
      enabled,
    }
  })
}

/**
 * 解析账号是否启用；未配置时默认启用，关闭后自动续火会跳过该账号。
 */
function resolveAccountEnabled(value: unknown, sourceName: string): boolean {
  if (value === undefined || value === null) {
    return true
  }
  if (typeof value === 'boolean') {
    return value
  }
  if (value === 'true' || value === '1') {
    return true
  }
  if (value === 'false' || value === '0') {
    return false
  }
  throw new Error(`${sourceName} 必须是 true 或 false`)
}

/**
 * 解析单个账号的续火目标模式，未配置时沿用全局设置。
 */
function resolveAccountTargetMode(
  value: unknown,
  globalMode: TargetMode,
  sourceName: string,
): TargetMode {
  if (value === undefined || value === null) {
    return globalMode
  }

  if (value === 'auto' || value === 'static') {
    return value
  }

  throw new Error(`${sourceName} 只能配置为 auto 或 static`)
}

/**
 * 解析字符串数组配置（如 targetExclude）。
 */
function resolveStringArray(value: unknown, sourceName: string): string[] {
  return parseNameList(value, sourceName)
}

/**
 * 解析账号使用的持久化浏览器目录：优先使用配置值，其次自动识别扫码登录生成的 .profile-<账号名>。
 */
function resolveAccountProfileDir(value: unknown, accountName: string): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }

  const candidate = `.profile-${accountName}`
  return existsSync(candidate) ? candidate : undefined
}

/**
 * 从扫码登录导出的 Cookie 文件读取登录态；账号只有 profile 目录时允许没有 Cookie 文件。
 */
function resolveAccountCookiesFromFile(
  cookieFile: string,
  accountName: string,
  allowEmpty: boolean,
): Cookie[] {
  if (existsSync(cookieFile)) {
    const text = readFileSync(cookieFile, 'utf8')
    return resolveCookieArray(parseJson(text, cookieFile), cookieFile)
  }

  if (allowEmpty) {
    return []
  }

  throw new Error(
    `找不到账号「${accountName}」的 Cookie 文件：${cookieFile}。` +
      `请先运行 bun scripts/login-qr.ts "${accountName}" 扫码登录，或在 .env 中配置 cookie`,
  )
}

function resolveAccountName(value: unknown, sourceName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${sourceName}.name 必须是非空字符串`)
  }

  return value.trim()
}

function resolveAccountMessageTemplate(
  value: unknown,
  sourceName: string,
  globalMessageTemplate: string | undefined,
): string | undefined {
  if (value === undefined || value === null) {
    return globalMessageTemplate
  }

  if (typeof value !== 'string') {
    throw new Error(`${sourceName} 必须是字符串`)
  }

  const template = value.trim()
  return template ? normalizeMessageTemplate(template, sourceName) : globalMessageTemplate
}

/**
 * 解析旧版单账号会话名称配置。
 */
function resolveLegacyDouyinTargetNames(): string[] {
  const targetNamesText = process.env[DOUYIN_TARGET_NAMES_KEY]?.trim()

  if (!targetNamesText) {
    throw new Error(
      `请设置环境变量 ${DOUYIN_TARGET_NAMES_KEY}，或在 .env 中配置 ${DOUYIN_TARGET_NAMES_KEY}`,
    )
  }

  if (targetNamesText.startsWith('[')) {
    return resolveTargetNameArray(
      parseJson(targetNamesText, DOUYIN_TARGET_NAMES_KEY),
      DOUYIN_TARGET_NAMES_KEY,
    )
  }

  return resolveTargetNameArray(targetNamesText, DOUYIN_TARGET_NAMES_KEY)
}

function resolveCookieArray(value: unknown, sourceName: string): Cookie[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${sourceName} 必须是非空 Cookie 数组`)
  }

  return (value as DouyinCookie[]).map(toPlaywrightCookie)
}

function resolveTargetNameArray(value: unknown, sourceName: string): string[] {
  const targetNames = parseNameList(value, sourceName)

  if (targetNames.length === 0) {
    throw new Error(`${sourceName} 必须是非空字符串数组，或逗号分隔的字符串`)
  }

  return targetNames
}

/**
 * 自动模式下 targetNames 可以省略；显式配置时仍按固定名单格式校验。
 */
function resolveOptionalTargetNameArray(value: unknown, sourceName: string): string[] {
  if (value === undefined || value === null) {
    return []
  }

  if (typeof value === 'string' && !value.trim()) {
    return []
  }

  if (Array.isArray(value) && value.length === 0) {
    return []
  }

  return resolveTargetNameArray(value, sourceName)
}

function parseJson(value: string, sourceName: string): unknown {
  return parseJsonFlexible(value, sourceName)
}

/**
 * 解析一言数据列表。
 */
async function resolveYiyans(): Promise<Yiyan[]> {
  const yiyanText = await readFile('assets/yiyan.json', 'utf8')
  const yiyans = JSON.parse(yiyanText) as Yiyan[]

  if (!Array.isArray(yiyans) || yiyans.length === 0) {
    throw new Error('assets/yiyan.json 必须是非空数组')
  }

  return yiyans
}

/**
 * 从一言数据中随机挑选一条。
 */
function pickRandomYiyan(yiyans: Yiyan[]): Yiyan {
  return yiyans[Math.floor(Math.random() * yiyans.length)]
}

/**
 * 将抖音 Cookie 数据转换为 Playwright Cookie 数据。
 */
function toPlaywrightCookie(cookie: DouyinCookie): Cookie {
  const playwrightCookie: Cookie = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.session ? -1 : (cookie.expirationDate ?? -1),
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: toPlaywrightSameSite(cookie.sameSite),
  }

  return playwrightCookie
}

/**
 * 将抖音 Cookie 的 SameSite 值转换为 Playwright Cookie 值。
 */
function toPlaywrightSameSite(sameSite: SameSite | null): Cookie['sameSite'] {
  if (sameSite === 'no_restriction') {
    return 'None'
  }

  return 'Lax'
}

// 作为脚本运行时才真正开跑；被其他脚本 import 时只暴露函数，方便本地验证模板渲染。
if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`运行失败：${message}`)
    process.exitCode = 1
  })
}
