/**
 * Cookie 格式规范化：把不同来源的 Cookie 统一成项目内部格式。
 *
 * 两个入口：
 *  - normalizeCookieEditorCookies：Cookie-Editor 插件导出的 JSON（import-cookie.ts 使用）
 *  - normalizePlaywrightCookies：Playwright ctx.cookies() 返回的对象（login-qr.ts 使用）
 *
 * 抽出来供两处共用，避免"扫码导出"与"本地导入"两条路径的字段映射各写一遍、日后漂移。
 */

export type SameSiteValue = 'no_restriction' | 'lax' | 'strict' | 'unspecified'

export interface ProjectCookie {
  domain: string
  expirationDate?: number
  hostOnly: boolean
  httpOnly: boolean
  name: string
  path: string
  sameSite: SameSiteValue
  secure: boolean
  session: boolean
  storeId: null
  value: string
}

/** sameSite 归一化：兼容 Cookie-Editor 的小写值与 Playwright 的 Title-Case 值。 */
export function normalizeSameSite(value: unknown): SameSiteValue {
  if (value === 'no_restriction' || value === 'None') return 'no_restriction'
  if (value === 'strict' || value === 'Strict') return 'strict'
  if (value === 'lax' || value === 'Lax') return 'lax'
  return 'unspecified'
}

interface RawCookieEditorInput {
  name?: unknown
  value?: unknown
  domain?: unknown
  path?: unknown
  httpOnly?: unknown
  secure?: unknown
  sameSite?: unknown
  expirationDate?: unknown
}

/** 把 Cookie-Editor 导出的 JSON（数组）规范化为项目格式；过滤 null / 无 name / 空 value。 */
export function normalizeCookieEditorCookies(raw: unknown): ProjectCookie[] {
  if (!Array.isArray(raw)) return []
  return (raw as unknown[]).flatMap((item): ProjectCookie[] => {
    if (!item || typeof item !== 'object') return []
    const c = item as RawCookieEditorInput
    if (typeof c.name !== 'string' || !c.name) return []
    if (typeof c.value !== 'string' || c.value === '') return []
    const domain = typeof c.domain === 'string' && c.domain ? c.domain : '.douyin.com'
    const hasExpiry = typeof c.expirationDate === 'number' && c.expirationDate > 0
    return [
      {
        domain,
        ...(hasExpiry ? { expirationDate: c.expirationDate as number } : {}),
        hostOnly: !domain.startsWith('.'),
        httpOnly: Boolean(c.httpOnly),
        name: c.name,
        path: typeof c.path === 'string' && c.path ? c.path : '/',
        sameSite: normalizeSameSite(c.sameSite),
        secure: Boolean(c.secure),
        session: !hasExpiry,
        storeId: null,
        value: c.value,
      },
    ]
  })
}

export interface PlaywrightCookieInput {
  domain: string
  expires: number
  httpOnly: boolean
  name: string
  path: string
  sameSite: string
  secure: boolean
  value: string
}

/** addCookies 可接受的 Playwright Cookie 形状（反向映射输出）。 */
export interface AddCookiesInput {
  name: string
  value: string
  domain: string
  path: string
  httpOnly: boolean
  secure: boolean
  sameSite: 'None' | 'Strict' | 'Lax'
  expires?: number
}

/**
 * 把项目内部 Cookie 格式反向转成 Playwright addCookies() 可接受的对象。
 * 与 normalizePlaywrightCookies 互为逆过程，统一 sameSite/过期时间映射，
 * 避免各脚本各写一份导致字段漂移。
 */
export function toAddCookiesInput(cookies: readonly unknown[]): AddCookiesInput[] {
  return cookies.flatMap((item): AddCookiesInput[] => {
    if (!item || typeof item !== 'object') return []
    const c = item as Partial<ProjectCookie>
    if (typeof c.name !== 'string' || !c.name) return []
    if (typeof c.value !== 'string' || c.value === '') return []

    const result: AddCookiesInput = {
      name: c.name,
      value: c.value,
      domain: typeof c.domain === 'string' && c.domain ? c.domain : '.douyin.com',
      path: typeof c.path === 'string' && c.path ? c.path : '/',
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      sameSite:
        c.sameSite === 'no_restriction' ? 'None' : c.sameSite === 'strict' ? 'Strict' : 'Lax',
    }
    if (typeof c.expirationDate === 'number' && c.expirationDate > 0) {
      result.expires = Math.floor(c.expirationDate)
    }
    return [result]
  })
}

/** 把 Playwright ctx.cookies() 返回的对象规范化为项目格式。 */
export function normalizePlaywrightCookies(
  cookies: readonly PlaywrightCookieInput[],
): ProjectCookie[] {
  return cookies.map((c) => {
    const hasExpiry = Boolean(c.expires && c.expires > 0)
    return {
      domain: c.domain,
      ...(hasExpiry ? { expirationDate: c.expires } : {}),
      hostOnly: !c.domain.startsWith('.'),
      httpOnly: c.httpOnly,
      name: c.name,
      path: c.path,
      sameSite: normalizeSameSite(c.sameSite),
      secure: c.secure,
      session: !hasExpiry,
      storeId: null,
      value: c.value,
    }
  })
}
