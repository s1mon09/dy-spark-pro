/**
 * 共享的超时工具。
 *
 * 项目里有两类超时需求，此前在 main.ts 与 login-qr.ts 各写一份：
 *  - withTimeout：超时或异常都 rejection，用于"必须成功否则中止主流程"的场景。
 *  - withTimeoutFallback：超时或异常都返回兜底值，用于"探测类"调用（如风控检测、
 *    二维码候选查找），探测失败不应中断扫码/运行循环。
 *
 * 统一到这里，避免两处行为漂移（例如 timer.unref 只在其中一份里有）。
 */

/** 超时抛错版：promise 在 ms 内未完成即以带标签的中文错误 reject。 */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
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

/** 兜底版：超时或异常都返回 fallback，用于失败也不该中断流程的探测调用。 */
export function withTimeoutFallback<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ])
}
