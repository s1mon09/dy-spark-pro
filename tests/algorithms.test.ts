import { afterEach, describe, expect, test } from 'bun:test'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'

import {
  loadAccountsConfig,
  parseAccountsEnvText,
  parseJsonFlexible,
  parseNameList,
  stripJsonComments,
} from '../src/config'
import {
  normalizeCookieEditorCookies,
  normalizePlaywrightCookies,
  normalizeSameSite,
  toAddCookiesInput,
} from '../src/cookie-format'
import {
  buildBrowserLaunchConfig,
  launchOptionsFromEnv,
  resolveBrowserChannel,
  resolveHeadlessMode,
  toLaunchOptions,
} from '../src/browser'
import {
  RISK_IFRAME_SOURCE,
  RISK_TEXT_SOURCE,
  RISK_WIDGET_SOURCE,
  describeRiskSignals,
  shouldCaptureQr,
} from '../src/login-risk'
import { withTimeout, withTimeoutFallback } from '../src/async'
import {
  hasStableTail,
  isEditorCleared,
  normalizeMessageTemplate,
  normalizeSparkName,
  renderMessageTemplate,
  resolveFestivalGreeting,
  resolveTimeGreeting,
  selectAutoTargets,
  type SparkDayEntry,
} from '../src/main'

dayjs.extend(utc)
dayjs.extend(timezone)

// ---------- config.ts：宽松 JSON 解析 ----------

describe('stripJsonComments', () => {
  test('去掉行注释与块注释', () => {
    expect(stripJsonComments('[1, // 这是注释\n 2]')).toBe('[1, \n 2]')
    expect(stripJsonComments('{"a":1 /* 块注释 */}')).toBe('{"a":1 }')
  })

  test('移除数组与对象里的尾逗号', () => {
    expect(stripJsonComments('[1, 2, 3,]')).toBe('[1, 2, 3]')
    expect(stripJsonComments('{"a":1,"b":2,}')).toBe('{"a":1,"b":2}')
  })

  test('不误删字符串内部的 // 与逗号', () => {
    const input = '{"url":"https://x.com/a,b","tpl":"A,B//C"}'
    expect(stripJsonComments(input)).toBe(input)
  })

  test('块注释中的换行被保留', () => {
    expect(stripJsonComments('/*a\nb*/1')).toBe('\n1')
  })

  test('注释后紧跟尾逗号仍被移除', () => {
    expect(stripJsonComments('[1, /*c*/ ]')).toBe('[1  ]')
  })
})

describe('parseJsonFlexible', () => {
  test('兼容 BOM、注释与尾逗号', () => {
    const value = parseJsonFlexible('\uFEFF{ // 头\n "a": [1,2,],\n}', 'test')
    expect(value).toEqual({ a: [1, 2] })
  })

  test('非法 JSON 抛出带来源名的中文错误', () => {
    expect(() => parseJsonFlexible('{a:1}', 'MY_SOURCE')).toThrow(/MY_SOURCE/)
  })
})

describe('parseNameList', () => {
  test('逗号、中文逗号、换行混合分隔并去空', () => {
    expect(parseNameList(' 张三,李四， 王五 \n 赵六 ', 'names')).toEqual([
      '张三',
      '李四',
      '王五',
      '赵六',
    ])
  })

  test('字符串数组同样去空白去空项', () => {
    expect(parseNameList([' a ', '', 'b'], 'names')).toEqual(['a', 'b'])
  })

  test('非字符串元素抛错', () => {
    expect(() => parseNameList(['a', 1], 'names')).toThrow()
  })
})

describe('parseAccountsEnvText', () => {
  test('逗号分隔的名字列表默认 auto 模式', () => {
    expect(parseAccountsEnvText('账号A,账号B')).toEqual([
      { name: '账号A', targetMode: 'auto' },
      { name: '账号B', targetMode: 'auto' },
    ])
  })

  test('JSON 数组带注释与尾逗号', () => {
    const text = '[ // 配置\n {"name":"甲","targetMode":"static","targetNames":"好友1,好友2",},\n]'
    expect(parseAccountsEnvText(text)).toEqual([
      { name: '甲', targetMode: 'static', targetNames: '好友1,好友2' },
    ])
  })

  test('单个账号对象可省略外层数组', () => {
    expect(parseAccountsEnvText('{"name":"独苗"}')).toEqual([{ name: '独苗' }])
  })
})

describe('loadAccountsConfig 优先级', () => {
  const saved = {
    envAccounts: process.env.DOUYIN_ACCOUNTS,
    envFile: process.env.DOUYIN_ACCOUNTS_FILE,
  }

  afterEach(() => {
    if (saved.envAccounts === undefined) delete process.env.DOUYIN_ACCOUNTS
    else process.env.DOUYIN_ACCOUNTS = saved.envAccounts
    if (saved.envFile === undefined) delete process.env.DOUYIN_ACCOUNTS_FILE
    else process.env.DOUYIN_ACCOUNTS_FILE = saved.envFile
  })

  test('DOUYIN_ACCOUNTS 环境变量优先', () => {
    process.env.DOUYIN_ACCOUNTS = '环境账号'
    process.env.DOUYIN_ACCOUNTS_FILE = ''
    const loaded = loadAccountsConfig()
    expect(loaded?.source).toBe('DOUYIN_ACCOUNTS')
    expect(loaded?.accounts[0]?.name).toBe('环境账号')
  })
})

// ---------- main.ts：火花选人 ----------

const entry = (name: string, days?: number): SparkDayEntry => ({
  name,
  days,
  raw: days === undefined ? '重燃中 1/3' : String(days),
})

describe('normalizeSparkName', () => {
  test('去掉所有空白', () => {
    expect(normalizeSparkName('张 三')).toBe('张三')
    expect(normalizeSparkName('A\t B　C')).toBe('ABC')
  })

  test('全角 ASCII 折成半角', () => {
    expect(normalizeSparkName('ＡＢＣ１２３')).toBe('ABC123')
  })
})

describe('selectAutoTargets', () => {
  test('按火花标记选人并按规范化名字排除', () => {
    const map = new Map<string, SparkDayEntry>([
      ['张三', entry('张三', 10)],
      ['李四', entry('李四', 5)],
      ['王五', entry('王五', 3)],
    ])
    const targets = selectAutoTargets('acc', map, ['李 四'])
    expect(targets).toEqual(['张三', '王五'])
  })

  test('排除名单为空时全部选中', () => {
    const map = new Map<string, SparkDayEntry>([['张三', entry('张三', 10)]])
    expect(selectAutoTargets('acc', map, [])).toEqual(['张三'])
  })
})

// ---------- main.ts：消息模板 ----------

describe('normalizeMessageTemplate', () => {
  test('把字面 \\n 转成真实换行', () => {
    expect(normalizeMessageTemplate('第一行\\n第二行', 't')).toBe('第一行\n第二行')
  })

  test('未知占位符抛错', () => {
    expect(() => normalizeMessageTemplate('{{friend}} {{unknown}}', 'TPL')).toThrow(/unknown/)
  })
})

describe('renderMessageTemplate', () => {
  test('替换占位符并剔除内容为空的整行', () => {
    const template = '{{friend}}，火花第 {{streak}} 天\n{{yiyan}}\n{{from}}'
    const result = renderMessageTemplate(template, {
      account: 'acc',
      friend: '张三',
      yiyan: undefined,
      streak: 12,
    })
    expect(result).toBe('张三，火花第 12 天')
    expect(result).not.toContain('{{')
  })

  test('收拾连续空行与首尾空白', () => {
    const template = '\n{{friend}}\n\n\n{{yiyan}}\n'
    const result = renderMessageTemplate(template, {
      account: 'acc',
      friend: '李四',
      yiyan: { hitokoto: '一言内容', from: '出处' } as never,
      streak: undefined,
    })
    expect(result).toBe('李四\n一言内容')
  })
})

// ---------- main.ts：问候与节日 ----------

describe('resolveTimeGreeting', () => {
  test('按时段返回问候', () => {
    expect(resolveTimeGreeting(3)).toBe('夜深了')
    expect(resolveTimeGreeting(7)).toBe('早上好')
    expect(resolveTimeGreeting(11)).toBe('上午好')
    expect(resolveTimeGreeting(13)).toBe('中午好')
    expect(resolveTimeGreeting(17)).toBe('下午好')
    expect(resolveTimeGreeting(22)).toBe('晚上好')
  })
})

describe('resolveFestivalGreeting', () => {
  const today = dayjs().tz('Asia/Shanghai').format('MM-DD')
  const savedBirthdays = process.env.SPARK_BIRTHDAYS
  const savedFestivals = process.env.SPARK_FESTIVALS

  afterEach(() => {
    if (savedBirthdays === undefined) delete process.env.SPARK_BIRTHDAYS
    else process.env.SPARK_BIRTHDAYS = savedBirthdays
    if (savedFestivals === undefined) delete process.env.SPARK_FESTIVALS
    else process.env.SPARK_FESTIVALS = savedFestivals
  })

  test('生日优先', () => {
    process.env.SPARK_BIRTHDAYS = JSON.stringify({ 小明: today })
    process.env.SPARK_FESTIVALS = JSON.stringify({ [today]: '节日话术' })
    expect(resolveFestivalGreeting('小明')).toContain('生日')
  })

  test('自定义节日命中', () => {
    process.env.SPARK_BIRTHDAYS = '{}'
    process.env.SPARK_FESTIVALS = JSON.stringify({ [today]: '今日特别问候' })
    expect(resolveFestivalGreeting('小华')).toBe('今日特别问候')
  })

  test('缓存键随环境文本变化而失效', () => {
    process.env.SPARK_BIRTHDAYS = '{}'
    process.env.SPARK_FESTIVALS = JSON.stringify({ [today]: '第一版' })
    expect(resolveFestivalGreeting('任何人')).toBe('第一版')
    process.env.SPARK_FESTIVALS = JSON.stringify({ [today]: '第二版' })
    expect(resolveFestivalGreeting('任何人')).toBe('第二版')
  })
})

// ---------- main.ts：发送消息结果校验 ----------

describe('isEditorCleared 发送结果校验', () => {
  test('空字符串视为已发送', () => {
    expect(isEditorCleared('')).toBe(true)
  })

  test('纯空白/换行视为已发送', () => {
    expect(isEditorCleared('  \n\t ')).toBe(true)
  })

  test('零宽字符残留视为已发送', () => {
    expect(isEditorCleared('\u200B\u200C\uFEFF')).toBe(true)
  })

  test('仍有正文视为未发送', () => {
    expect(isEditorCleared('续火花呀')).toBe(false)
  })

  test('正文夹带空白仍未发送', () => {
    expect(isEditorCleared('  续火花  ')).toBe(false)
  })
})

// ---------- main.ts：采样稳定性（静置检测 / 虚拟滚动提前停止） ----------

describe('hasStableTail 采样稳定性判定', () => {
  test('尾部连续达到所需次数即稳定', () => {
    expect(hasStableTail([0, 3, 3, 3], 3)).toBe(true)
    expect(hasStableTail([1, 2, 3], 3)).toBe(false)
  })

  test('样本不足时不判稳', () => {
    expect(hasStableTail([5, 5], 3)).toBe(false)
    expect(hasStableTail([5, 5], 0)).toBe(false)
  })

  test('minValue 排除未就绪的 0 值', () => {
    expect(hasStableTail([0, 0, 0], 3, 1)).toBe(false)
    expect(hasStableTail([0, 2, 2, 2], 3, 1)).toBe(true)
  })

  test('required<=0 恒为 false', () => {
    expect(hasStableTail([1, 1, 1], 0)).toBe(false)
    expect(hasStableTail([1, 1, 1], -1)).toBe(false)
  })

  test('空数组不判稳', () => {
    expect(hasStableTail([], 1)).toBe(false)
  })
})

// ---------- cookie-format.ts：Cookie 规范化（扫码导出 / 本地导入共用） ----------

describe('normalizeSameSite', () => {
  test('Cookie-Editor 小写值与 Playwright Title-Case 值统一', () => {
    expect(normalizeSameSite('no_restriction')).toBe('no_restriction')
    expect(normalizeSameSite('None')).toBe('no_restriction')
    expect(normalizeSameSite('lax')).toBe('lax')
    expect(normalizeSameSite('Lax')).toBe('lax')
    expect(normalizeSameSite('strict')).toBe('strict')
    expect(normalizeSameSite('Strict')).toBe('strict')
  })

  test('未知值回退 unspecified', () => {
    expect(normalizeSameSite('weird')).toBe('unspecified')
    expect(normalizeSameSite(undefined)).toBe('unspecified')
    expect(normalizeSameSite(123)).toBe('unspecified')
  })
})

describe('normalizeCookieEditorCookies 本地导入规范化', () => {
  test('过滤 null / 缺 name / 空 value', () => {
    const raw = [
      null,
      { name: '', value: 'x' },
      { name: 'noValue', value: '' },
      { value: 'x' },
      { name: 'ok', value: 'v' },
    ]
    const out = normalizeCookieEditorCookies(raw)
    expect(out.length).toBe(1)
    expect(out[0]?.name).toBe('ok')
  })

  test('默认值：domain/path/sameSite/session', () => {
    const out = normalizeCookieEditorCookies([{ name: 'a', value: 'b' }])
    expect(out[0]).toMatchObject({
      domain: '.douyin.com',
      path: '/',
      hostOnly: false,
      sameSite: 'unspecified',
      session: true,
      storeId: null,
    })
    expect(out[0]?.expirationDate).toBeUndefined()
  })

  test('带过期时间与 hostOnly 域名', () => {
    const out = normalizeCookieEditorCookies([
      {
        name: 'u',
        value: 'v',
        domain: 'www.douyin.com',
        expirationDate: 1800175766,
        sameSite: 'None',
        httpOnly: true,
        secure: true,
      },
    ])
    expect(out[0]).toMatchObject({
      domain: 'www.douyin.com',
      hostOnly: true,
      expirationDate: 1800175766,
      session: false,
      sameSite: 'no_restriction',
      httpOnly: true,
      secure: true,
    })
  })

  test('非数组输入返回空数组', () => {
    expect(normalizeCookieEditorCookies(null)).toEqual([])
    expect(normalizeCookieEditorCookies({})).toEqual([])
  })
})

describe('normalizePlaywrightCookies 扫码导出规范化', () => {
  test('expires<=0 视为 session cookie', () => {
    const out = normalizePlaywrightCookies([
      {
        domain: '.douyin.com',
        expires: -1,
        httpOnly: true,
        name: 'sessionid',
        path: '/',
        sameSite: 'Lax',
        secure: true,
        value: 'sess',
      },
    ])
    expect(out[0]).toMatchObject({
      name: 'sessionid',
      session: true,
      sameSite: 'lax',
      hostOnly: false,
    })
    expect(out[0]?.expirationDate).toBeUndefined()
  })

  test('expires>0 记录过期时间', () => {
    const out = normalizePlaywrightCookies([
      {
        domain: 'www.douyin.com',
        expires: 1800175766,
        httpOnly: false,
        name: 'UIFID',
        path: '/',
        sameSite: 'None',
        secure: true,
        value: 'u',
      },
    ])
    expect(out[0]).toMatchObject({
      expirationDate: 1800175766,
      session: false,
      hostOnly: true,
      sameSite: 'no_restriction',
    })
  })

  test('与本地导入路径对同一 cookie 产出一致', () => {
    const pw = normalizePlaywrightCookies([
      {
        domain: '.douyin.com',
        expires: -1,
        httpOnly: true,
        name: 'sessionid',
        path: '/',
        sameSite: 'Lax',
        secure: true,
        value: 'sess',
      },
    ])
    const ce = normalizeCookieEditorCookies([
      {
        domain: '.douyin.com',
        name: 'sessionid',
        path: '/',
        sameSite: 'lax',
        httpOnly: true,
        secure: true,
        session: true,
        value: 'sess',
      },
    ])
    expect(pw).toEqual(ce)
  })
})

// ---------- browser.ts：统一浏览器配置（多设备/多通道适配） ----------

describe('resolveBrowserChannel 浏览器通道', () => {
  test('默认与未知值回退 chromium', () => {
    expect(resolveBrowserChannel(undefined)).toBe('chromium')
    expect(resolveBrowserChannel('  ')).toBe('chromium')
    expect(resolveBrowserChannel('firefox')).toBe('chromium')
  })

  test('支持 chrome / msedge，大小写不敏感', () => {
    expect(resolveBrowserChannel('chrome')).toBe('chrome')
    expect(resolveBrowserChannel('CHROME')).toBe('chrome')
    expect(resolveBrowserChannel('msedge')).toBe('msedge')
  })
})

describe('resolveHeadlessMode 无头模式自适应', () => {
  test('未设置与 true → 无头', () => {
    expect(resolveHeadlessMode(undefined)).toBe(true)
    expect(resolveHeadlessMode('true')).toBe(true)
    expect(resolveHeadlessMode('garbage')).toBe(true)
  })

  test('false → 有头', () => {
    expect(resolveHeadlessMode('false')).toBe(false)
  })

  test('auto：Linux 无 DISPLAY 无头，有 DISPLAY 有头', () => {
    expect(resolveHeadlessMode('auto', { platform: 'linux', DISPLAY: '' })).toBe(true)
    expect(resolveHeadlessMode('auto', { platform: 'linux', DISPLAY: ':0' })).toBe(false)
  })

  test('auto：Windows/macOS 默认有头', () => {
    expect(resolveHeadlessMode('auto', { platform: 'win32' })).toBe(false)
    expect(resolveHeadlessMode('auto', { platform: 'darwin' })).toBe(false)
  })
})

describe('buildBrowserLaunchConfig 统一启动配置', () => {
  test('反自动化参数齐全且窗口尺寸可配', () => {
    const cfg = buildBrowserLaunchConfig()
    expect(cfg.args).toContain('--disable-blink-features=AutomationControlled')
    expect(cfg.args).toContain('--disable-renderer-backgrounding')
    expect(cfg.args).toContain('--disable-background-timer-throttling')
    expect(cfg.args).toContain('--window-size=1280,800')
    expect(buildBrowserLaunchConfig({ windowSize: '1920,1080' }).args).toContain(
      '--window-size=1920,1080',
    )
  })

  test('自定义 path 优先于 channel，二者不同时出现', () => {
    const cfg = buildBrowserLaunchConfig({ browser: 'chrome', browserPath: '/opt/chrome/bin' })
    expect(cfg.executablePath).toBe('/opt/chrome/bin')
    const opts = toLaunchOptions(cfg)
    expect('executablePath' in opts).toBe(true)
    expect('channel' in opts).toBe(false)
  })

  test('无 path 时用 channel', () => {
    const opts = toLaunchOptions(buildBrowserLaunchConfig({ browser: 'msedge' }))
    expect('channel' in opts).toBe(true)
    expect(opts.channel).toBe('msedge')
  })

  test('扫码场景 forceHeaded 覆盖无头配置', () => {
    const cfg = buildBrowserLaunchConfig({ headless: 'true', forceHeaded: true })
    expect(cfg.headless).toBe(false)
  })
})

// ---------- browser.ts：launchOptionsFromEnv 便捷函数 ----------

describe('launchOptionsFromEnv 一步式启动选项', () => {
  test('输出等价于 toLaunchOptions(buildBrowserLaunchConfig())', () => {
    const fromEnv = launchOptionsFromEnv({ browser: 'chrome', windowSize: '1366,768' })
    const manual = toLaunchOptions(
      buildBrowserLaunchConfig({ browser: 'chrome', windowSize: '1366,768' }),
    )
    expect(fromEnv).toEqual(manual)
  })
})

// ---------- async.ts：共享超时工具 ----------

describe('withTimeout / withTimeoutFallback 共享超时', () => {
  test('withTimeout 正常 resolve', async () => {
    expect(await withTimeout(Promise.resolve(42), 1000, '测试')).toBe(42)
  })

  test('withTimeout 超时抛中文错误', async () => {
    await expect(withTimeout(new Promise(() => {}), 20, '探测')).rejects.toThrow(/探测/)
  })

  test('withTimeoutFallback 超时返回兜底值', async () => {
    expect(await withTimeoutFallback(new Promise(() => {}), 20, 'fallback')).toBe('fallback')
  })

  test('withTimeoutFallback 异常也返回兜底值', async () => {
    expect(await withTimeoutFallback(Promise.reject(new Error('x')), 1000, null)).toBe(null)
  })
})

// ---------- login-risk.ts：扫码风控判定与截图节流 ----------

describe('describeRiskSignals 风控信号判定', () => {
  test('无信号返回 null', () => {
    expect(describeRiskSignals({ textMatch: null, iframeHit: false, widgetHit: false })).toBe(null)
  })

  test('文案优先于 iframe 与组件', () => {
    expect(describeRiskSignals({ textMatch: '安全验证', iframeHit: true, widgetHit: true })).toBe(
      '「安全验证」提示',
    )
  })

  test('iframe 优先于组件', () => {
    expect(describeRiskSignals({ textMatch: null, iframeHit: true, widgetHit: true })).toBe(
      '验证码 iframe',
    )
  })

  test('仅有组件信号', () => {
    expect(describeRiskSignals({ textMatch: null, iframeHit: false, widgetHit: true })).toBe(
      '验证组件',
    )
  })

  test('三套正则能匹配典型风险特征', () => {
    expect(new RegExp(RISK_TEXT_SOURCE, 'i').test('请完成滑块验证')).toBe(true)
    expect(new RegExp(RISK_IFRAME_SOURCE, 'i').test('https://x/captcha/embed')).toBe(true)
    expect(new RegExp(RISK_WIDGET_SOURCE, 'i').test('geetest_slider_button')).toBe(true)
  })
})

describe('shouldCaptureQr 二维码截图节流', () => {
  test('间隔未到不截图', () => {
    expect(shouldCaptureQr(1000 + 7999, 1000, 8000)).toBe(false)
  })

  test('间隔到达即截图', () => {
    expect(shouldCaptureQr(1000 + 8000, 1000, 8000)).toBe(true)
  })

  test('从未截图过立即截图', () => {
    expect(shouldCaptureQr(12345, 0, 8000)).toBe(true)
  })

  test('interval<=0 恒截图', () => {
    expect(shouldCaptureQr(1, 99999, 0)).toBe(true)
  })
})

// ---------- cookie-format.ts：项目格式反向转 Playwright addCookies ----------

describe('toAddCookiesInput 反向映射', () => {
  test('过滤无效项并套用默认 domain/path', () => {
    const out = toAddCookiesInput([null, { name: '', value: 'x' }, { name: 'a', value: 'b' }])
    expect(out.length).toBe(1)
    expect(out[0]).toMatchObject({
      name: 'a',
      value: 'b',
      domain: '.douyin.com',
      path: '/',
      sameSite: 'Lax',
    })
  })

  test('sameSite 与过期时间正确映射', () => {
    const out = toAddCookiesInput([
      {
        name: 's',
        value: 'v',
        domain: '.douyin.com',
        sameSite: 'no_restriction',
        expirationDate: 1800175766.9,
      },
      { name: 't', value: 'v', sameSite: 'strict' },
      { name: 'u', value: 'v', sameSite: 'lax' },
    ])
    expect(out[0]?.sameSite).toBe('None')
    expect(out[0]?.expires).toBe(1800175766)
    expect(out[1]?.sameSite).toBe('Strict')
    expect(out[2]?.sameSite).toBe('Lax')
    expect(out[2]?.expires).toBeUndefined()
  })

  test('与 normalizePlaywrightCookies 往返字段一致', () => {
    const original = {
      domain: '.douyin.com',
      expires: -1,
      httpOnly: true,
      name: 'sessionid',
      path: '/',
      sameSite: 'Lax',
      secure: true,
      value: 'sess',
    }
    const project = normalizePlaywrightCookies([original])
    const back = toAddCookiesInput(project)[0]
    expect(back).toMatchObject({ name: 'sessionid', value: 'sess', sameSite: 'Lax' })
  })
})
