/**
 * magpie-loomy-connect — Loomy as a magpie provider.
 *
 * Loomy has no inference API key: it signs in to the iFLYTEK account service
 * and keeps the resulting **account session token** in a plain `electron-store`
 * file, and that same token is what every model request carries. This plugin
 * reads that store (never writes it) inside magpie's plugin host, so the
 * account works in magpie with no second sign-in and no API key — and without
 * needing the desktop app to be open.
 *
 * The model surface is OpenAI chat completions, and the catalogue is
 * server-controlled, so nothing about the models is hard-coded here beyond the
 * fallback the picker shows before the account can be read.
 *
 * Two Loomy-specific details are handled in the loader rather than leaked to
 * magpie:
 *
 * - the session is sent as **both** `token` and `Authorization: Bearer`,
 *   because the platform's surfaces disagree on which they read, and
 * - every request carries a fresh **`traceparent`**. Without one
 *   `chat/completions` hangs until the client times out — the desktop app's own
 *   source records exactly that.
 *
 * The state root is not the usual Electron one: on Windows Loomy redirects its
 * own state to `C:\Users\Public\Loomy\<sha256(用户名)前 12 位>\`.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"

/** Provider id agents use as `<id>/<model>`. */
export const PROVIDER = "loomy"
/** The transport the platform speaks. */
const NPM = "@ai-sdk/openai-compatible"
/** Production inference base. */
const DEFAULT_API_BASE = "https://loomyad.xunfei.cn/api/v1"
/** Points/account service, where the balance lives. */
const DEFAULT_POINTS_BASE = "https://loomyad.xunfei.cn"
/** The website that owns browser sign-in and the daily check-in. */
const DEFAULT_WEB_BASE = "https://loomy.xunfei.cn"
/** The callback the Loomy desktop client registers for website sign-in. */
const DESKTOP_CALLBACK = "loomy-desktop://auth/callback"
const DESKTOP_CLIENT_ID = "loomy-desktop"
/** Product version the platform expects in the version header. */
const PRODUCT_VERSION = "1.3.0"
/** Loomy 2.0 client identity, sent on model requests. */
const CLIENT_VERSION = "2.0.0"
const CLIENT_KERNEL = "pi/1.4.0"
/** Request timeout for the website check-in. */
const REQUEST_TIMEOUT_MS = 20_000
/** Platform business codes: success, and the two meanings of an ended session. */
const OK = "000000"
const AUTH_CODES = new Set(["020002", "100002"])

/** Points at Loomy's config root. */
const CONFIG_ROOT_ENV = "LOOMY_CONFIG_ROOT"
/** Supplies the account session without the desktop app. */
const SESSION_ENV = "LOOMY_SESSION"
/** Overrides the inference base outright. */
const API_BASE_ENV = "LOOMY_API_BASE"
/** Overrides the points service base. */
const POINTS_BASE_ENV = "LOOMY_POINTS_BASE"
/** Overrides the website base used by the daily check-in. */
const WEB_BASE_ENV = "LOOMY_WEB_BASE"
/** Supplies loomy_web_session without storing it on the account. */
const WEB_SESSION_ENV = "LOOMY_WEB_SESSION"
/** The session lifetime the client asks for at sign-in (14 days). */
const SESSION_TTL_MS = 14 * 86_400_000
/** Callback parameter shape (base64url/opaque token). */
const DESKTOP_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,256}$/u

/** The store's file name inside `<root>/userData`. */
const SESSION_STORE = "auth-session.json"
const APP_NAME = "Loomy"

/** Conservative limits for a catalogue row that omits its own. */
const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_OUTPUT = 32_768

/**
 * The platform's daily free allowance, in points.
 *
 * Loomy grants every account a fresh daily pool and keeps a separate long-term
 * pool (earned from tasks, or topped up by a reset). The daily total is not
 * published anywhere, so this constant is the fallback for the one moment it
 * cannot be recovered from the ledger — it is a platform number, not a guess
 * at the account's balance.
 */
const DAILY_ALLOWANCE = 5_000

interface Credential {
  session: string
  userid?: string
  phone?: string
}

/** The stored auth magpie keeps: a desktop sign-in owns no token of its own. */
interface StoredAuth {
  type?: string
  source?: string
  accountId?: string
  /** Gateway session for website sign-ins (renewable via webSession). */
  access?: string
  expires?: number
  /** Model gateway session expiry; magpie's own `expires` stays 0 for cookie auth. */
  sessionExpiresAt?: number
  signedInAt?: number
  uid?: string
  userId?: string
  /** The website's loomy_web_session cookie, for the daily check-in. */
  webSession?: string
}

/** One catalogue row, normalized out of Loomy's richer shape. */
interface CatalogueModel {
  id: string
  name: string
  contextLength?: number
  maxOutputTokens?: number
  reasoningEfforts: string[]
  defaultReasoningEffort?: string
  reasoning: boolean
  vision: boolean
  functionCalling: boolean
  inputModalities: string[]
  /** Points multiplier parsed off the display name (`x2.0`), when present. */
  rate?: number
  isDefault: boolean
  isDefaultSmall: boolean
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/** Non-empty trimmed string, or `undefined` — absent and blank mean the same. */
function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

/** Number, or a numeric string; anything else (including `null`) is `undefined`. */
function asNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  const text = asText(value)
  if (text === undefined) return undefined
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Parse JSON without throwing; `undefined` for anything that is not JSON. */
function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** A non-empty deduplicated list of lowercase strings, or `undefined`. */
function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value
    .map(asText)
    .filter((entry): entry is string => entry !== undefined)
    .map((entry) => entry.toLowerCase())
  return list.length > 0 ? [...new Set(list)] : undefined
}

/**
 * The website session, kept as the value of the `loomy_web_session` cookie.
 * A paste of `loomy_web_session=…` or of a whole Cookie header is cut to that
 * value; anything that cannot sit in a Cookie header is not a session.
 */
function webSessionOf(raw: unknown): string {
  const text = asText(raw)
  if (text === undefined) return ""
  const cookie = text.replace(/^cookie:\s*/iu, "")
  const named = /(?:^|;\s*)loomy_web_session=([^;]*)/u.exec(cookie)
  const value = (named?.[1] ?? cookie).trim()
  if (value === "" || /[\s;,"\\\x00-\x1f\x7f]/u.test(value)) return ""
  return value
}

/** The platform's business day, YYYY-MM-DD in Beijing, regardless of local zone. */
function businessDate(now = Date.now()): string {
  return new Date(now + 8 * 3_600_000).toISOString().slice(0, 10)
}

/** A session that the platform says has ended. */
function lapsedError(message: string): Error & { signIn: "expired" } {
  return Object.assign(new Error(message), { signIn: "expired" as const })
}

/** Whether a response payload carries one of the platform's ended-session codes. */
function codeOf(payload: unknown): string | undefined {
  return asText(asRecord(payload)?.code)
}

/** A business message out of the account/gateway envelope. */
function messageOf(payload: unknown): string | undefined {
  const record = asRecord(payload)
  return asText(record?.desc) ?? asText(record?.message)
}

/** Parse the website callback URL the page hands back for a desktop/browser sign-in. */
function parseDesktopCallback(raw: unknown): { code: string; state: string; requestId: string } | undefined {
  const text = asText(raw)
  if (text === undefined || text.length > 2048 || !text.startsWith(`${DESKTOP_CALLBACK}?`)) return undefined
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (
    url.protocol !== "loomy-desktop:" ||
    url.hostname !== "auth" ||
    url.pathname !== "/callback" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.hash !== ""
  ) {
    return undefined
  }
  if ([...url.searchParams.keys()].sort().join(",") !== "code,request_id,state") return undefined
  const code = url.searchParams.get("code") ?? ""
  const state = url.searchParams.get("state") ?? ""
  const requestId = url.searchParams.get("request_id") ?? ""
  if (![code, state, requestId].every((value) => DESKTOP_TOKEN_PATTERN.test(value))) return undefined
  return { code, state, requestId }
}

/** Cookies set by the website login token response. */
function desktopCookies(response: Response): Record<string, string> {
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : []
  const cookies: Record<string, string> = {}
  for (const entry of raw) {
    const pair = (entry.split(";", 1)[0] ?? "").trim()
    const split = pair.indexOf("=")
    if (split <= 0) continue
    const name = pair.slice(0, split).trim()
    const value = pair.slice(split + 1).trim()
    if (name !== "") cookies[name] = value
  }
  return cookies
}

/**
 * One call on the website's desktop sign-in API, with the desktop client
 * identity and optional captured session cookies.
 */
async function webLoginRequest(
  pathname: string,
  options: { body?: unknown; cookie?: string } = {},
): Promise<{ record: Record<string, unknown>; response: Response }> {
  const method = options.body === undefined ? "GET" : "POST"
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Loomy-Client": `loomy-desktop/${CLIENT_VERSION}`,
  }
  if (options.cookie !== undefined && options.cookie !== "") headers.Cookie = options.cookie
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json"
    headers.Origin = liveWebBase()
    if (pathname.startsWith("/api/auth/desktop/")) headers.Referer = `${liveWebBase()}/auth/desktop/authorize`
  }
  const response = await fetch(`${liveWebBase()}${pathname}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text().catch(() => "")
  const record = asRecord(safeParse(text))
  if (!response.ok || record?.success !== true) {
    const said = asText(record?.error) ?? messageOf(record) ?? asText(record?.code)
    throw Object.assign(new Error(`Loomy 网站登录接口返回 HTTP ${response.status}${said === undefined ? "" : `：${said}`}`), {
      status: response.status,
      code: asText(record?.code),
    })
  }
  return { record: record ?? {}, response }
}

interface BrowserLoginFlow {
  requestId: string
  verifier: string
  state: string
  authorizeUrl: string
}

/** Start the same PKCE website login a Loomy desktop client starts. */
async function startBrowserLogin(): Promise<BrowserLoginFlow> {
  const verifier = randomBytes(32).toString("base64url")
  const state = randomBytes(32).toString("base64url")
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url")
  const creation = {
    clientId: DESKTOP_CLIENT_ID,
    redirectUri: DESKTOP_CALLBACK,
    state,
    codeChallenge,
    codeChallengeMethod: "S256",
    deviceEvidence: { version: 1 },
  }
  let record: Record<string, unknown>
  try {
    record = (await webLoginRequest("/api/auth/desktop/requests", { body: creation })).record
  } catch (error: unknown) {
    const failure = error as { code?: string; status?: number } | null
    if (failure?.code !== "INVALID_REQUEST" || failure?.status !== 400) throw error
    const { deviceEvidence: _capability, ...legacy } = creation
    record = (await webLoginRequest("/api/auth/desktop/requests", { body: legacy })).record
  }
  const data = asRecord(record.data)
  const requestId = asText(data?.requestId)
  const authorizeUrl = asText(data?.authorizeUrl)
  if (requestId === undefined || authorizeUrl === undefined) {
    throw new Error("Loomy 网站登录响应无效：缺少 requestId 或 authorizeUrl")
  }
  try {
    const url = new URL(authorizeUrl)
    const base = new URL(liveWebBase())
    const authorizePath = `${base.pathname.replace(/\/+$/u, "")}/auth/desktop/authorize`
    if (
      url.origin !== base.origin ||
      url.pathname !== authorizePath ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      [...url.searchParams.keys()].join(",") !== "request_id" ||
      url.searchParams.get("request_id") !== requestId
    ) {
      throw new Error()
    }
  } catch {
    throw new Error("Loomy 网站登录响应无效：authorizeUrl 不符合预期")
  }
  return { requestId, verifier, state, authorizeUrl }
}

/** Exchange the website cookie for a fresh model gateway session. */
async function modelSessionWithCookie(cookieHeader: string): Promise<{ session: string; userId?: string; expires: number }> {
  const { record } = await webLoginRequest("/api/workspace/auth/model-session", {
    body: {},
    cookie: cookieHeader,
  })
  const data = asRecord(record.data)
  const session = asText(data?.session)
  if (session === undefined || /[\r\n]/u.test(session)) throw new Error("Loomy 模型服务未返回会话")
  const now = Date.now()
  const expiresRaw = asNumber(data?.expiresAt)
  const userId = asText(data?.userId)
  return {
    session,
    ...(userId === undefined ? {} : { userId }),
    expires: expiresRaw !== undefined && expiresRaw > now ? expiresRaw : now + SESSION_TTL_MS,
  }
}

async function renewWebSession(webSession: string): Promise<{ session: string; expires: number }> {
  try {
    const renewed = await modelSessionWithCookie(`loomy_web_session=${webSession}`)
    return { session: renewed.session, expires: renewed.expires }
  } catch (error: unknown) {
    const failure = error as { status?: number; code?: string } | null
    if (failure?.status === 401 || failure?.status === 403 || failure?.code === "UNAUTHENTICATED") {
      throw lapsedError("Loomy 网页会话已失效，请重新登录")
    }
    throw error
  }
}

/** Exchange the page's callback credential for a website cookie and model gateway session. */
async function completeBrowserLogin(flow: BrowserLoginFlow, raw: unknown) {
  const callback = parseDesktopCallback(raw)
  if (callback === undefined) {
    throw new Error("登录凭证无效：请复制页面上的「登录凭证」（loomy-desktop://auth/callback?...）再粘贴")
  }
  if (callback.state !== flow.state || callback.requestId !== flow.requestId) {
    throw new Error("登录凭证与本次登录请求不匹配，请重新发起登录")
  }
  const { record: tokenRecord, response: tokenResponse } = await webLoginRequest("/api/auth/desktop/token", {
    body: {
      requestId: flow.requestId,
      code: callback.code,
      codeVerifier: flow.verifier,
      clientId: DESKTOP_CLIENT_ID,
      redirectUri: DESKTOP_CALLBACK,
    },
  })
  const tokenData = asRecord(tokenRecord.data)
  const tokenType = asText(tokenData?.credentialType)
  const tokenUserId = asText(tokenData?.userId)
  if (tokenType !== "website_cookie" || tokenUserId === undefined) throw new Error("Loomy 网站登录凭证无效")
  const cookies = desktopCookies(tokenResponse)
  const webSession = cookies["loomy_web_session"] ?? ""
  if (webSession === "") throw new Error("Loomy 网站登录成功但未返回 loomy_web_session 会话")
  const cookieHeader = Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
  const { record: meRecord } = await webLoginRequest("/api/auth/me", { cookie: cookieHeader })
  const me = asRecord(meRecord.data)
  const userId = asText(me?.userId)
  if (userId === undefined || userId !== tokenUserId) throw new Error("Loomy 网站登录身份验证失败，请重新登录")
  const tokenPhone = asText(tokenData?.phone)
  const mePhone = asText(me?.phone)
  if (tokenPhone !== undefined && mePhone !== undefined && tokenPhone !== mePhone) {
    throw new Error("Loomy 网站登录手机号验证失败，请重新登录")
  }
  const sessionData = await modelSessionWithCookie(cookieHeader)
  if (sessionData.userId !== undefined && sessionData.userId !== userId) {
    throw new Error("Loomy 模型会话与登录账号不一致，请重新登录")
  }
  const now = Date.now()
  const session = sessionData.session
  const sessionExpiresAt = sessionData.expires
  const phone = mePhone ?? tokenPhone
  return {
    type: "success",
    refresh: "",
    access: session,
    // The website cookie is the long-lived credential; this plugin host
    // renews the short model session itself, so magpie should not treat the
    // account as signed out when the model session's expiresAt passes.
    expires: 0,
    sessionExpiresAt,
    signedInAt: now,
    accountId: phone ?? `Loomy ${userId.slice(-6)}`,
    uid: userId,
    userId,
    source: "web",
    webSession,
  }
}

/** A web refusal's code/message, or the start of its body. */
function webSaid(payload: unknown, text: string): string {
  const record = asRecord(payload)
  const error = asRecord(record?.error)
  const words = [
    typeof record?.error === "string" ? record.error : asText(error?.code),
    asText(error?.message),
    record?.code === undefined ? undefined : String(record.code),
    asText(record?.message),
    asText(record?.msg),
  ].filter((word): word is string => word !== undefined && word !== "")
  if (words.length > 0) return [...new Set(words)].join(" ")
  const said = text.replace(/\s+/gu, " ").trim()
  return said.length > 200 ? `${said.slice(0, 200).trimEnd()}…` : said
}

// -- the desktop's sign-in -----------------------------------------------------

/**
 * `C:\Users\Public\Loomy\<hash>` — Loomy's own rule, reproduced: the first 12
 * hex characters of the SHA-256 of the operating-system user name.
 */
function windowsConfigRoot(): string {
  let name: string
  try {
    name = userInfo().username
  } catch {
    name = process.env.USERNAME ?? ""
  }
  return join("C:", "Users", "Public", "Loomy", createHash("sha256").update(name).digest("hex").slice(0, 12))
}

/** Candidate config roots, most specific first. */
function configRoots(): string[] {
  const override = asText(process.env[CONFIG_ROOT_ENV])
  if (override !== undefined) return [override]
  if (process.platform === "win32") return [windowsConfigRoot()]
  if (process.platform === "darwin") return [join(homedir(), "Library", "Application Support", APP_NAME)]
  return [join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), APP_NAME)]
}

/**
 * The account session the desktop app is signed in with.
 *
 * There is no exchange and nothing expires quickly: the token is used as-is,
 * so it is simply re-read on every use — a sign-out in the app is picked up
 * here without a re-login.
 */
function readDesktopCredential(): { credential: Credential; source: string } | { error: string } {
  const override = asText(process.env[SESSION_ENV])
  if (override !== undefined) return { credential: { session: override }, source: `env:${SESSION_ENV}` }
  const roots = configRoots()
  let sawStore = false
  for (const root of roots) {
    const path = join(root, "userData", SESSION_STORE)
    if (!existsSync(path)) continue
    sawStore = true
    const record = asRecord(safeParse(readFileSync(path, "utf8")))
    const session = record === undefined ? undefined : asText(record.session)
    if (session === undefined) continue
    return {
      credential: {
        session,
        userid: asText(record?.userid),
        phone: asText(record?.phone),
      },
      source: path,
    }
  }
  if (!sawStore) {
    return { error: `Loomy desktop isn't installed where expected (${roots.join(", ")}; ${CONFIG_ROOT_ENV} can point at it)` }
  }
  return { error: "Loomy desktop isn't signed in" }
}

/** Fresh model sessions renewed within this plugin host, keyed by website cookie digest. */
const renewedWebSessions = new Map<string, { session: string; expires: number }>()
/** Short backoff after a failed renewal, so a stale cookie doesn't hammer model-session. */
const renewBackoffUntil = new Map<string, number>()

/**
 * The credential the hooks work from, or a thrown reason there is none.
 * Desktop sign-ins are re-read from the app; website sign-ins use their
 * stored gateway session and renew it with loomy_web_session before expiry.
 */
async function credentialFor(auth: StoredAuth): Promise<{ credential: Credential; source: string }> {
  if (auth.source === "desktop") {
    const read = readDesktopCredential()
    if ("error" in read) throw new Error(read.error)
    return read
  }
  const stored = asText(auth.access)
  const webSession = webSessionOf(auth.webSession)
  const cacheKey = webSession === "" ? "" : createHash("sha256").update(webSession).digest("hex")
  const cached = cacheKey === "" ? undefined : renewedWebSessions.get(cacheKey)
  let session = cached?.session ?? stored
  const expiry = cached?.expires ?? asNumber(auth.sessionExpiresAt) ?? asNumber(auth.expires) ?? 0
  if (webSession !== "" && expiry > 0 && expiry <= Date.now() + 60_000) {
    const backoff = cacheKey === "" ? 0 : (renewBackoffUntil.get(cacheKey) ?? 0)
    if (backoff <= Date.now()) {
      try {
        const renewed = await renewWebSession(webSession)
        session = renewed.session
        renewedWebSessions.set(cacheKey, renewed)
        if (cacheKey !== "") renewBackoffUntil.delete(cacheKey)
      } catch (error: unknown) {
        if (session === undefined) throw error
        if (cacheKey !== "") renewBackoffUntil.set(cacheKey, Date.now() + 30_000)
      }
    }
  }
  if (session === undefined) throw new Error("Loomy isn't signed in")
  const userId = asText(auth.userId) ?? asText(auth.uid)
  return {
    credential: {
      session,
      ...(userId === undefined ? {} : { userid: userId }),
      ...(asText(auth.accountId) === undefined ? {} : { phone: asText(auth.accountId) }),
    },
    source: `token:${auth.source ?? "web"}`,
  }
}

// -- the platform --------------------------------------------------------------

/** The inference base: the override, then the app's own deployed config, then production. */
function liveApiBase(): string {
  const override = asText(process.env[API_BASE_ENV])
  if (override !== undefined) return override.replace(/\/+$/u, "")
  for (const root of configRoots()) {
    const config = asRecord(safeParse(safeRead(join(root, "opencode", "opencode.json"))))
    const providers = asRecord(config?.provider)
    for (const provider of Object.values(providers ?? {})) {
      const options = asRecord(asRecord(provider)?.options)
      const baseUrl = asText(options?.baseURL)
      if (baseUrl !== undefined) return baseUrl.replace(/\/+$/u, "")
    }
  }
  return DEFAULT_API_BASE
}

/**
 * The points service.
 *
 * The inference origin wins over the stored `points-config.json`: those are two
 * independent settings, and a machine can hold a points base for a *different*
 * environment than the session it is signed in with (the stored one here points
 * at the integration environment, whose service rejects the production
 * session). Points live on the same host as inference in practice, so that is
 * the trustworthy default.
 */
function liveWebBase(): string {
  const override = asText(process.env[WEB_BASE_ENV])
  return (override ?? DEFAULT_WEB_BASE).replace(/\/+$/u, "")
}

function livePointsBase(): string {
  const override = asText(process.env[POINTS_BASE_ENV])
  if (override !== undefined) return override.replace(/\/+$/u, "")
  try {
    return new URL(liveApiBase()).origin
  } catch {
    // A malformed base falls through to the stored setting.
  }
  for (const root of configRoots()) {
    const config = asRecord(safeParse(safeRead(join(root, "userData", "points-config.json"))))
    const baseUrl = asText(config?.baseUrl)
    if (baseUrl !== undefined) return baseUrl.replace(/\/+$/u, "")
  }
  return DEFAULT_POINTS_BASE
}

function safeRead(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : ""
  } catch {
    return ""
  }
}

/**
 * A per-account install id, shaped like the desktop client's own UUID.
 * Loomy 2.0 expects X-Loomy-Device-ID on model requests, and keeping it
 * stable per account makes the same account look like the same install.
 */
function deviceId(credential: Credential): string {
  const who = asText(credential.userid) ?? asText(credential.phone) ?? credential.session
  const hash = createHash("sha256").update(`loomy-device:${who}`).digest("hex")
  const variant = ((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)
  return `desktop-${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

/**
 * The headers every Loomy call carries. The session goes out under both names,
 * the trace context and turn id are fresh per request, and the client identity
 * matches Loomy 2.0's own fingerprint.
 */
function authHeaders(
  credential: Credential,
  options: { kernel?: boolean; purpose?: string } = {},
): Record<string, string> {
  return {
    Accept: "application/json",
    token: credential.session,
    Authorization: `Bearer ${credential.session}`,
    "loomy-version": PRODUCT_VERSION,
    InvokeOrigin: "loomy-desktop",
    "X-Loomy-Source": "desktop",
    "X-Loomy-Client": `loomy-desktop/${CLIENT_VERSION}`,
    ...(options.kernel === true || options.kernel === undefined ? { "X-Loomy-Kernel": CLIENT_KERNEL } : {}),
    ...(options.purpose === undefined ? {} : { "X-Loomy-Request-Purpose": options.purpose }),
    traceparent: `00-${randomHex(16)}-${randomHex(8)}-01`,
    TurnId: randomUUID(),
    "X-Loomy-Device-ID": deviceId(credential),
  }
}

function randomHex(bytes: number): string {
  const values = new Uint8Array(bytes)
  crypto.getRandomValues(values)
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("")
}

/**
 * The account's point buckets, as the balance endpoint reports them.
 *
 * The v1 ledger walk this plugin used before was slow (minutes of records for
 * an active account) and the platform's paged ledger proved inconsistent
 * across pages, which made the derived daily total drift between reads. The
 * v2 endpoint gives both wallet balances in one small request; the daily total
 * is either published beside them or the platform's fixed 5000-point grant.
 */
interface PointsSnapshot {
  /** The long-term pool as it stands. */
  balance?: number
  /** Today's pool as it stands. */
  dailyBalance?: number
  /** The two pools together: what a request may spend. */
  available?: number
  /** The vendor's own daily limit/remaining pair, when published. */
  dailyLimit?: number
  dailyRemaining?: number
}

async function pointsSnapshot(credential: Credential): Promise<PointsSnapshot> {
  const read = (payload: unknown): PointsSnapshot => {
    const outer = asRecord(asRecord(payload)?.data)
    const data = asRecord(outer?.data) ?? outer ?? {}
    return {
      balance: asNumber(data.balance),
      dailyBalance: asNumber(data.dailyBalance),
      available: asNumber(data.availableBalance),
      dailyLimit: asNumber(data.dailyLimitPoints),
      dailyRemaining: asNumber(data.dailyRemainingPoints),
    }
  }
  const missing = (snapshot: PointsSnapshot) =>
    snapshot.balance === undefined &&
    snapshot.dailyBalance === undefined &&
    snapshot.available === undefined &&
    snapshot.dailyLimit === undefined &&
    snapshot.dailyRemaining === undefined
  let snapshot: PointsSnapshot | undefined
  let lastError: unknown
  // v2 occasionally answers a business-error envelope (系统内部错误). Retry
  // once, then fall back to a single v1 ledger row, which carries the same
  // balance fields; a transient read should not wipe the quota card.
  for (let attempt = 0; attempt < 2 && snapshot === undefined; attempt++) {
    try {
      const payload = await requestJson(
        `${livePointsBase()}/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat`,
        credential,
        "points balance",
      )
      const candidate = read(payload)
      if (!missing(candidate)) snapshot = candidate
      else lastError = new Error("Loomy 积分响应没有返回余额字段")
    } catch (error: unknown) {
      if ((error as { signIn?: string } | null)?.signIn === "expired") throw error
      lastError = error
      if (attempt === 0) {
        const { promise, resolve } = Promise.withResolvers<void>()
        setTimeout(resolve, 150)
        await promise
      }
    }
  }
  if (snapshot === undefined) {
    try {
      const payload = await requestJson(
        `${livePointsBase()}/api/v1/points/records?pageNo=1&pageSize=1&recordType=all`,
        credential,
        "points balance",
      )
      const candidate = read(payload)
      if (!missing(candidate)) snapshot = candidate
    } catch (error: unknown) {
      if ((error as { signIn?: string } | null)?.signIn === "expired") throw error
      throw error ?? lastError
    }
  }
  if (snapshot === undefined) {
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "Loomy 积分响应没有返回余额字段"))
  }
  return snapshot
}

/**
 * When the daily pool refills: Beijing midnight after the given business date
 * (YYYY-MM-DD), independent of the machine's own timezone.
 */
function nextCycleStart(cycleDate: string | undefined): string | undefined {
  const match = cycleDate === undefined ? null : /^(\d{4})-(\d{2})-(\d{2})$/u.exec(cycleDate)
  if (match === null) return undefined
  const day = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(day)) return undefined
  // The platform's cycle date is a Beijing calendar day; the next cycle starts
  // at Beijing midnight (UTC 16:00), independent of the machine's own zone.
  return new Date(day + 86_400_000 - 8 * 3_600_000).toISOString()
}

/**
 * The points multiplier is published **inside the display name** — `DeepSeek
 * V4.1 Flash(x2.0)`, `qwen 3.8 flash（x0.8）` — in both ASCII and full-width
 * brackets, so both are matched.
 */
function parseRate(name: string): { name: string; rate?: number } {
  const match = /[(（]\s*x\s*([\d.]+)\s*[)）]\s*$/u.exec(name)
  if (match?.[1] === undefined) return { name }
  const rate = asNumber(match[1])
  const base = name.slice(0, match.index).trim()
  return { name: base === "" ? name : base, ...(rate === undefined ? {} : { rate }) }
}

function parseModelRow(value: unknown): CatalogueModel | undefined {
  const row = asRecord(value)
  const id = row === undefined ? undefined : asText(row.id)
  if (row === undefined || id === undefined) return undefined
  const type = (asText(row.type) ?? "chat").toLowerCase()
  // Image models share the protocol but are not a chat provider; only the
  // platform's own `type` tells them apart.
  if (type !== "chat") return undefined
  const named = parseRate(asText(row.name) ?? id)
  const capabilities = asRecord(row.capabilities) ?? {}
  const efforts = Array.isArray(row.reasoning_efforts)
    ? row.reasoning_efforts.map(asText).filter((effort): effort is string => effort !== undefined)
    : []
  // Rows have nested capabilities today; newer flat rows may carry
  // input_modalities / output_modalities at the top level.
  const modalities =
    stringList(capabilities.input_modalities) ??
    stringList(asRecord(row.modalities)?.input) ??
    stringList(asRecord(row.architecture)?.input_modalities) ??
    stringList(row.input_modalities) ??
    ["text"]
  const outputs =
    stringList(capabilities.output_modalities) ??
    stringList(asRecord(row.modalities)?.output) ??
    stringList(asRecord(row.architecture)?.output_modalities) ??
    stringList(row.output_modalities) ??
    ["text"]
  // Video models also report type "chat" (Seedance), but they do not answer
  // text chat; leave them out of the chat model list.
  if (!outputs.includes("text")) return undefined
  const vision = capabilities.vision === true || modalities.includes("image")
  return {
    id,
    name: named.name,
    contextLength: asNumber(row.context_length),
    maxOutputTokens: asNumber(row.max_output_tokens) ?? asNumber(row.max_completion_tokens),
    reasoningEfforts: efforts,
    defaultReasoningEffort: asText(row.default_reasoning_effort),
    reasoning: capabilities.reasoning === true || efforts.length > 0,
    vision,
    functionCalling: capabilities.function_calling !== false,
    inputModalities: modalities,
    ...(named.rate === undefined ? {} : { rate: named.rate }),
    isDefault: row.is_default_model === true,
    isDefaultSmall: row.is_default_small_model === true,
  }
}

async function requestJson(
  url: string,
  credential: Credential,
  what: string,
): Promise<unknown> {
  const response = await fetch(url, { headers: authHeaders(credential) })
  const payload: unknown = await response.json().catch(() => undefined)
  const code = codeOf(payload)
  if (code !== undefined && AUTH_CODES.has(code)) {
    const said = asText(asRecord(payload)?.desc) ?? `code=${code}`
    throw lapsedError(`Loomy 登录态已失效（${said}），请重新登录`)
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`${what}: Loomy refused the request (HTTP ${response.status}); check the network/proxy or sign in on the desktop app again`)
  }
  if (!response.ok) {
    const said = asText(asRecord(payload)?.desc) ?? asText(asRecord(payload)?.message)
    throw new Error(`${what}: Loomy answered ${response.status}${said === undefined ? "" : ` (${said})`}`)
  }
  if (code !== undefined && code !== OK) {
    const said = asText(asRecord(payload)?.desc) ?? asText(asRecord(payload)?.message) ?? `code=${code}`
    throw new Error(`${what}: Loomy answered ${said}`)
  }
  return payload
}

/** A JSON refusal magpie treats as a kept/expired sign-in, not a model answer. */
function errorResponse(status: number, message: string, signIn?: "kept" | "expired"): Response {
  const headers = new Headers({ "content-type": "application/json" })
  if (signIn !== undefined) headers.set("x-magpie-sign-in", signIn)
  return new Response(JSON.stringify({ error: { message } }), { status, headers })
}

/** A 401/403 or a 200 JSON envelope with a business code is the platform's refusal. */
async function deniedStatus(response: Response): Promise<Response> {
  const text = await response.text().catch(() => "")
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    payload = undefined
  }
  const code = codeOf(payload)
  const said = asText(asRecord(payload)?.desc) ?? asText(asRecord(payload)?.message) ?? text.replace(/\s+/gu, " ").trim().slice(0, 300)
  if (code !== undefined && AUTH_CODES.has(code)) {
    return errorResponse(401, `Loomy 登录态已失效（${said || `code=${code}`}），请重新登录`, "expired")
  }
  return errorResponse(502, `Loomy 拒绝了请求（HTTP ${response.status}）${said ? `：${said}` : ""}`, "kept")
}

async function businessRefusal(response: Response): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? ""
  if (!/json/iu.test(contentType) || /event-stream/iu.test(contentType)) return response
  const text = await response.text()
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const same = () => new Response(text, { status: response.status, statusText: response.statusText, headers })
  if (text.length > 64 * 1024) return same()
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return same()
  }
  const code = codeOf(payload)
  if (code === undefined || code === OK) return same()
  const said = asText(asRecord(payload)?.desc) ?? asText(asRecord(payload)?.message)
  if (AUTH_CODES.has(code)) {
    return errorResponse(401, `Loomy 登录态已失效（${said || `code=${code}`}），请重新登录`, "expired")
  }
  return errorResponse(502, `Loomy 拒绝了请求：${said || "无错误说明"}（code=${code}）`)
}

// -- the catalogue -------------------------------------------------------------

/**
 * The catalogue fetched once per process. It is server-controlled and changes
 * rarely, and magpie asks for it per account, so one small GET is cached.
 */
let catalogue: Promise<CatalogueModel[]> | undefined

function catalogueFor(credential: Credential): Promise<CatalogueModel[]> {
  catalogue ??= (async () => {
    const payload = await requestJson(`${liveApiBase()}/models`, credential, "model list")
    const rows = asRecord(payload)?.data
    const models = (Array.isArray(rows) ? rows : []).map(parseModelRow).filter(isCatalogueModel)
    if (models.length === 0) throw new Error("Loomy answered no usable chat models")
    return models
  })()
  catalogue.catch(() => {
    catalogue = undefined
  })
  return catalogue
}

/** Narrow out rows the platform sends without a usable id. */
function isCatalogueModel(value: CatalogueModel | undefined): value is CatalogueModel {
  return value !== undefined
}

/** Variants are how OpenCode hands reasoning levels to the AI SDK. */
function variants(efforts: string[]): Record<string, { reasoningEffort: string }> {
  return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))
}

/** The levels a model advertises, ignoring the "off" entry OpenCode has no slot for. */
function reasoningLevels(model: CatalogueModel): string[] {
  if (!model.reasoning) return []
  const usable = model.reasoningEfforts.filter((effort) => effort !== "none")
  return usable.length > 0 ? usable : ["low", "medium", "high"]
}

/** The model shape the `config` hook declares, used before the account is read. */
function configModels(): Record<string, unknown> {
  return Object.fromEntries(
    FALLBACK_MODELS.map((spec) => [
      spec.id,
      {
        name: spec.name,
        limit: {
          context: spec.context ?? DEFAULT_CONTEXT_WINDOW,
          output: spec.output ?? DEFAULT_OUTPUT,
        },
        tool_call: true,
        reasoning: spec.reasoning ?? true,
        ...(spec.vision === true
          ? { modalities: { input: ["text", "image"], output: ["text"] } }
          : {}),
        variants: variants(spec.reasoning === false ? [] : ["low", "medium", "high", "xhigh"]),
      },
    ]),
  )
}

/** One catalogue row as an OpenCode model. */
function modelOf(providerId: string, model: CatalogueModel): Record<string, unknown> {
  const images = model.vision
  return {
    id: model.id,
    providerID: providerId,
    name: model.name,
    api: { id: model.id, url: liveApiBase(), npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: {
      context: model.contextLength ?? DEFAULT_CONTEXT_WINDOW,
      output: model.maxOutputTokens ?? DEFAULT_OUTPUT,
    },
    capabilities: {
      temperature: true,
      reasoning: model.reasoning,
      attachment: images,
      toolcall: model.functionCalling,
      input: { text: true, image: images, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variants(reasoningLevels(model)),
    // magpie's own: what a request costs, as a multiple. The platform prints it
    // in the display name ("DeepSeek V4.1 Flash(x2.0)"); `x0.0` is free.
    free: model.rate === 0,
    rate: model.rate ?? 0,
  }
}

/** The picker's list before the account can be read. */
const FALLBACK_MODELS: {
  id: string
  name: string
  context?: number
  output?: number
  reasoning?: boolean
  vision?: boolean
}[] = [
  { id: "spark-x2.6", name: "Spark X2.6", context: 1_048_576, output: 131_072 },
  {
    id: "deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    context: 1_048_576,
    output: 384_000,
    vision: true,
  },
  { id: "Hy4-Flash", name: "Hy4 Flash", context: 1_000_000, output: 64_000, vision: true },
  {
    id: "GLM-5.3-Flash",
    name: "GLM 5.3 Flash",
    context: 1_048_576,
    output: 131_072,
    vision: true,
  },
  { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", context: 1_000_000, output: 131_072, vision: true },
  {
    id: "auto",
    name: "自动",
    context: 1_048_576,
    output: 384_000,
    reasoning: false,
    vision: true,
  },
]

// -- the daily check-in --------------------------------------------------------

const WEB_SESSION_PROMPT = {
  type: "password",
  key: "webSession",
  message: "网页会话 loomy_web_session（可选，每日签到要用：loomy.xunfei.cn 网页登录后从浏览器 Cookie 复制）",
  required: false,
  validate: (value: unknown) =>
    String(value ?? "").trim() === "" || webSessionOf(value) !== ""
      ? undefined
      : "这不像 loomy_web_session 的值：只填 Cookie 里它的值",
}

const NO_WEB_SESSION =
  "未签到：Loomy 的每日签到要用网页会话 loomy_web_session，这个账号没有。请在 loomy.xunfei.cn 网页登录，从浏览器 Cookie 复制 loomy_web_session 的值，然后重新执行 magpie plugin login loomy 并填入（客户端登录的 session 不能代替它）"

function webSessionInput(inputs: Record<string, unknown> | undefined): { session: string } | { error: string } {
  const raw = typeof inputs?.webSession === "string" ? inputs.webSession.trim() : ""
  if (raw === "") return { session: "" }
  const session = webSessionOf(raw)
  return session !== ""
    ? { session }
    : { error: "这不像 loomy_web_session 的值：只填 Cookie 里它的值" }
}

// -- the plugin ----------------------------------------------------------------

/**
 * The provider plugin. This module must not export another function, or magpie
 * would call it as a second plugin.
 */
export const LoomyAuthPlugin = async () => ({
  config: async (config: Record<string, unknown>) => {
    const providers = (config.provider ??= {}) as Record<string, Record<string, unknown>>
    const provider = (providers[PROVIDER] ??= {})
    provider.name ??= "Loomy"
    provider.npm ??= NPM
    provider.api ??= DEFAULT_API_BASE
    // The account's own catalogue replaces this as soon as it can be read; the
    // merge keeps whatever the user configured by hand.
    provider.models = { ...configModels(), ...(asRecord(provider.models) ?? {}) }
  },
  provider: {
    id: PROVIDER,
    /**
     * The account's own models, when the platform answers; the declared list
     * otherwise — magpie keeps its own list when a hook returns nothing.
     */
    async models(provider: Record<string, unknown>, input?: { auth?: StoredAuth }) {
      const declared = (provider.models ?? {}) as Record<string, unknown>
      const auth = input?.auth
      if (auth === undefined) return declared
      try {
        const { credential } = await credentialFor(auth)
        const models = await catalogueFor(credential)
        return Object.fromEntries(models.map((model) => [model.id, modelOf(PROVIDER, model)]))
      } catch {
        return declared
      }
    },
  },
  auth: {
    provider: PROVIDER,
    methods: [
      {
        type: "oauth",
        label: "Loomy desktop's sign-in（读取本地凭据）",
        prompts: [WEB_SESSION_PROMPT],
        /**
         * Uses the account the desktop app is signed in to. Nothing is copied:
         * the store is re-read on every use, so a sign-out there is picked up
         * here without a re-login. The optional website session is kept on the
         * account only so the daily check-in can run.
         */
        authorize: (inputs?: Record<string, unknown>) => {
          const web = webSessionInput(inputs)
          if ("error" in web) return { type: "failed", error: web.error }
          return {
            url: "",
            instructions: "Uses the account the Loomy desktop app is signed in to.",
            method: "auto",
            async callback() {
              const read = readDesktopCredential()
              if ("error" in read) return { type: "failed", error: read.error }
              const name = read.credential.phone ?? read.credential.userid ?? PROVIDER
              return {
                type: "success",
                // magpie stores an OAuth result by its token fields, so they are
                // present and empty: this sign-in owns no token of its own, and
                // `source` is what the hooks below read to find the real one.
                refresh: "",
                access: "",
                expires: 0,
                source: "desktop",
                accountId: name,
                ...(read.credential.userid === undefined
                  ? {}
                  : { uid: read.credential.userid, userId: read.credential.userid }),
                ...(web.session === "" ? {} : { webSession: web.session }),
              }
            },
          }
        },
      },
      {
        type: "oauth",
        label: "Loomy 网页登录（浏览器，无需安装客户端）",
        /**
         * Runs the same PKCE website sign-in Loomy's desktop client uses.
         * The page redirects to the desktop callback scheme; when no client
         * takes it, the page offers "复制登录凭证" and the pasted callback is
         * exchanged for the website cookie and model gateway session.
         */
        authorize: async () => {
          try {
            const flow = await startBrowserLogin()
            return {
              url: flow.authorizeUrl,
              instructions:
                "在打开的 Loomy 网页完成登录（短信或微信）；登录后若页面提示打开客户端，请点击「没有响应？点击复制登录凭证」，把复制的 loomy-desktop://auth/callback?... 整段粘贴到下一步。",
              method: "code",
              async callback(raw: unknown) {
                try {
                  return await completeBrowserLogin(flow, raw)
                } catch (error: unknown) {
                  return { type: "failed", error: error instanceof Error ? error.message : String(error) }
                }
              },
            }
          } catch (error: unknown) {
            return { type: "failed", error: error instanceof Error ? error.message : String(error) }
          }
        },
      },
    ],
    async loader(getAuth: () => Promise<StoredAuth | undefined>) {
      const initial = await getAuth()
      if (initial === undefined) return {}
      return {
        async fetch(input: Request | URL | string, init?: RequestInit): Promise<Response> {
          // A desktop sign-in's token is re-read per request: the app owns it
          // and can drop it between two calls. SMS/pasted sessions use the
          // stored access token instead.
          const auth = await getAuth()
          if (auth === undefined) throw new Error("Loomy isn't signed in")
          const { credential } = await credentialFor(auth)

          const request = input instanceof Request ? input : undefined
          const headers = new Headers(init?.headers ?? request?.headers)
          // The platform's own headers replace whatever the transport built —
          // notably the trace context, which must be minted per request.
          for (const [name, value] of Object.entries(authHeaders(credential))) headers.set(name, value)
          // charset=utf-8 is load-bearing: without it the upstream reads the
          // body as GBK and CJK text arrives corrupted.
          headers.set("content-type", "application/json;charset=utf-8")

          const response = await fetch(request?.url ?? String(input), {
            ...init,
            method: init?.method ?? request?.method ?? "POST",
            headers,
          })
          if (response.status === 401 || response.status === 403) return deniedStatus(response)
          if (!response.ok) {
            const raw = await response.text().catch(() => "")
            return errorResponse(
              response.status,
              `Loomy 上游返回 ${response.status}: ${raw.slice(0, 4096) || "无错误说明"}`,
            )
          }
          return businessRefusal(response)
        },
      }
    },
    async usage(getAuth: () => Promise<StoredAuth | undefined>) {
      const auth = await getAuth()
      if (auth === undefined) return { error: "not signed in", signIn: "kept" }
      try {
        const { credential } = await credentialFor(auth)
        const points = await pointsSnapshot(credential)
        const dailyRemaining = points.dailyRemaining ?? points.dailyBalance
        const dailyLimit = points.dailyLimit ?? DAILY_ALLOWANCE
        const consumed = dailyRemaining === undefined ? undefined : Math.max(0, dailyLimit - dailyRemaining)
        const resetsAt = nextCycleStart(businessDate())
        const windows =
          dailyRemaining === undefined || consumed === undefined || dailyLimit <= 0
            ? []
            : [
                {
                  name: "每日积分",
                  used: Math.min(100, (consumed / dailyLimit) * 100),
                  display: `${dailyRemaining} / ${dailyLimit} 分`,
                  ...(resetsAt === undefined ? {} : { resetsAt }),
                  span: 86_400,
                },
              ]
        const available =
          points.available ??
          (points.balance === undefined && dailyRemaining === undefined
            ? undefined
            : (points.balance ?? 0) + (dailyRemaining ?? 0))
        return {
          plan: "Loomy",
          balance: available === undefined ? undefined : `${available} 分`,
          windows,
        }
      } catch (error: unknown) {
        const signIn = (error as { signIn?: string } | null)?.signIn === "expired" ? "expired" : "kept"
        return { error: error instanceof Error ? error.message : String(error), signIn }
      }
    },
    /**
     * The daily check-in credits the day's points on the website. It needs the
     * site's cookie (loomy_web_session), not the gateway session chat uses;
     * without one nothing is sent and the result says what is missing.
     */
    async checkin(getAuth: () => Promise<StoredAuth | undefined>) {
      const auth = await getAuth()
      if (auth === undefined) throw new Error("Loomy：未登录")
      const cookie = webSessionOf(auth.webSession) || asText(process.env[WEB_SESSION_ENV]) || ""
      if (cookie === "") return { outcome: "failed", message: NO_WEB_SESSION }
      const date = businessDate()
      let response: Response
      try {
        response = await fetch(`${liveWebBase()}/api/workspace/points/daily-check-in`, {
          method: "POST",
          headers: {
            Cookie: `loomy_web_session=${cookie}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ businessDate: date }),
          // A login page's redirect is an answer, not the check-in.
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
      } catch (error: unknown) {
        return {
          outcome: "failed",
          message: `每日签到请求失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
      const text = await response.text().catch(() => "")
      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch {
        payload = undefined
      }
      const said = webSaid(payload, text)
      // The website cookie ending says nothing of the gateway session chat
      // runs on, so the sign-in itself is left alone.
      if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
        return {
          outcome: "failed",
          message: `未签到：Loomy 网页签到返回 HTTP ${response.status}，网页会话 loomy_web_session 多半已失效，请在网页重新登录后，重新执行 magpie plugin login loomy 并填入新的值${said ? `（${said}）` : ""}`,
        }
      }
      if (!response.ok) {
        return {
          outcome: "failed",
          message: `未签到：Loomy 网页签到返回 HTTP ${response.status}${said ? `：${said}` : ""}`,
        }
      }
      const record = asRecord(payload)
      const day = asRecord(asRecord(record?.data)?.dailyCheckIn)
      if (record?.success !== true || day?.status !== "claimed" || day?.businessDate !== date) {
        return {
          outcome: "failed",
          message: `未确认今日（${date}）签到：Loomy 回答 ${text.replace(/\s+/gu, " ").trim().slice(0, 200) || "空"}`,
        }
      }
      const amount = asNumber(day.amount)
      const until = asText(day.resetsAt)
      return {
        outcome: "done",
        message: `今日（${date}）签到已确认${amount === undefined ? "" : `：每日赠送 ${amount} 积分`}`,
        ...(until === undefined ? {} : { until }),
      }
    },
  },
})

/** Exported for tests only; magpie calls the module's plugin function. */
export const _internal = {
  configRoots,
  readDesktopCredential,
  catalogueFor,
  parseModelRow,
  parseRate,
  modelOf,
  liveApiBase,
  livePointsBase,
  liveWebBase,
  authHeaders,
  deviceId,
  webSessionOf,
  webSessionInput,
  businessDate,
  nextCycleStart,
  parseDesktopCallback,
  webLoginRequest,
  startBrowserLogin,
  completeBrowserLogin,
  credentialFor,
  renewWebSession,
  NO_WEB_SESSION,
}
