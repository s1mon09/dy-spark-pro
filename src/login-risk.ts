/**
 * 扫码登录页的纯判定逻辑。
 *
 * 浏览器端 evaluate 只负责采集信号（文本命中、iframe、组件 class），
 * 信号到"风险原因文案"的决策放在这里，方便单测且不依赖 DOM。
 * 同样放进来还有二维码截图节流判定。
 */

/** 命中任一即认为当前页是风控/验证码页，而非二维码页。 */
export const RISK_TEXT_SOURCE = '安全验证|滑块|行为验证|请完成验证|操作频繁|访问异常|环境异常'
export const RISK_IFRAME_SOURCE = 'captcha|verify|turnstile|recaptcha|secsdk|bd_ticket'
export const RISK_WIDGET_SOURCE = 'captcha|slider|slide-verify|geetest|bddrop|verifybar'

export interface RiskSignals {
  /** 正文命中的危险文案（已由 evaluate 用 RISK_TEXT_SOURCE 正则取出），无命中为 null。 */
  textMatch: string | null
  iframeHit: boolean
  widgetHit: boolean
}

/** 按"文案 > iframe > 组件"的优先级把采集到的信号转成可读风险原因，无信号返回 null。 */
export function describeRiskSignals(signals: RiskSignals): string | null {
  if (signals.textMatch) {
    return `「${signals.textMatch}」提示`
  }
  if (signals.iframeHit) {
    return '验证码 iframe'
  }
  if (signals.widgetHit) {
    return '验证组件'
  }
  return null
}

/**
 * 是否该重新截取二维码。二维码约 25 秒才失效，无需每轮（2.5 秒）都截图：
 * 距上次截图达到 intervalMs 就截一次，避免无谓的截图与页面重绘。
 */
export function shouldCaptureQr(now: number, lastCaptureAt: number, intervalMs: number): boolean {
  if (intervalMs <= 0) return true
  return now - lastCaptureAt >= intervalMs
}
