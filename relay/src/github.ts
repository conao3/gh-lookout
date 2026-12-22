import * as z from "zod"
import {
  type Account,
  type RunRecord,
  AccountSchema,
  GitHubRun,
  RequestError,
  runRecord,
} from "./lib.ts"

const encoder = new TextEncoder()

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let text = ""
  for (const b of data) text += String.fromCharCode(b)
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!text || !/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((text.length + 3) % 4)
  const decoded = atob(padded)
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length))
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
  return bytes
}

const appKeyCache = new Map<string, Promise<CryptoKey>>()
const appJwtCache = new Map<string, { jwt: string; issuedAtMs: number; expiresAtMs: number }>()

function importAppPrivateKey(pem: string): Promise<CryptoKey> {
  if (pem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error(
      "APP_PRIVATE_KEY is in PKCS#1 format (BEGIN RSA PRIVATE KEY); convert it to PKCS#8 with `openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt`",
    )
  }
  let cached = appKeyCache.get(pem)
  if (!cached) {
    const clean = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")
    const decoded = atob(clean)
    const der = new Uint8Array(new ArrayBuffer(decoded.length))
    for (let i = 0; i < decoded.length; i++) der[i] = decoded.charCodeAt(i)
    cached = crypto.subtle
      .importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
      .catch((error) => {
        appKeyCache.delete(pem)
        throw error
      })
    appKeyCache.set(pem, cached)
  }
  return cached
}

export async function appJwt(appId: string, pem: string, now = Date.now()): Promise<string> {
  const cacheKey = `${appId}:${pem}`
  const existing = appJwtCache.get(cacheKey)
  if (existing && now >= existing.issuedAtMs && now < existing.expiresAtMs - 120_000) {
    return existing.jwt
  }
  const key = await importAppPrivateKey(pem)
  const iat = Math.floor(now / 1000) - 60
  const exp = iat + 540
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))
  const claims = base64url(encoder.encode(JSON.stringify({ iat, exp, iss: appId })))
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(`${header}.${claims}`),
  )
  const jwt = `${header}.${claims}.${base64url(signature)}`
  appJwtCache.set(cacheKey, { jwt, issuedAtMs: now, expiresAtMs: exp * 1000 })
  return jwt
}

const headers = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "gh-lookout-relay",
  "X-GitHub-Api-Version": "2022-11-28",
})

const GITHUB_TIMEOUT_MS = 10_000

async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit,
  timeoutMs = GITHUB_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      ),
    timeoutMs,
  )
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

const installationTokenCache = new Map<string, { token: string; expiresAt: number }>()
const INSTALLATION_TOKEN_MARGIN_MS = 5 * 60_000

export function clearGitHubCaches(): void {
  installationTokenCache.clear()
  appKeyCache.clear()
  appJwtCache.clear()
}

export async function installationToken(
  jwt: string,
  account: string,
  now = Date.now(),
): Promise<string> {
  const cacheKey = account.toLowerCase()
  const cached = installationTokenCache.get(cacheKey)
  if (cached && cached.expiresAt - INSTALLATION_TOKEN_MARGIN_MS > now) {
    return cached.token
  }
  const found = await fetchWithTimeout(
    `https://api.github.com/users/${encodeURIComponent(account)}/installation`,
    {
      headers: headers(jwt),
      redirect: "manual",
    },
  )
  if (!found.ok) throw new Error(`no installation on ${account}: ${found.status}`)
  const { id } = z.object({ id: z.number() }).parse(await found.json())
  const created = await fetchWithTimeout(
    `https://api.github.com/app/installations/${id}/access_tokens`,
    {
      method: "POST",
      headers: headers(jwt),
      redirect: "manual",
    },
  )
  if (!created.ok) throw new Error(`no installation token: ${created.status}`)
  const parsed = z
    .object({ token: z.string(), expires_at: z.string().optional() })
    .parse(await created.json())
  const parsedExpiry = parsed.expires_at ? Date.parse(parsed.expires_at) : NaN
  const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : now + 3600_000
  installationTokenCache.set(cacheKey, { token: parsed.token, expiresAt })
  return parsed.token
}

export const NOT_FOUND_OR_PRIVATE_MESSAGE = "Repository not found or you do not have read access"

export async function isSponsoredBy(
  token: string,
  maintainer: string,
  login: string,
): Promise<boolean> {
  const response = await fetchWithTimeout("https://api.github.com/graphql", {
    method: "POST",
    headers: { ...headers(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      query:
        "query($maintainer: String!, $login: String!) { user(login: $maintainer) { isSponsoredBy(accountLogin: $login) } }",
      variables: { maintainer, login },
    }),
    redirect: "manual",
  })
  if (!response.ok) throw responseError(response, Date.now())
  const raw: unknown = await response.json()
  if (typeof raw === "object" && raw !== null && "errors" in raw && raw.errors !== undefined) {
    throw new GitHubError("transient", response.status)
  }
  const result = z
    .object({ data: z.object({ user: z.object({ isSponsoredBy: z.boolean() }) }) })
    .safeParse(raw)
  if (!result.success) throw new GitHubError("transient", response.status)
  return result.data.data.user.isSponsoredBy
}

async function sessionMac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(body)))
}

export async function signSession(secret: string, value: unknown): Promise<string> {
  const body = base64url(encoder.encode(JSON.stringify(value)))
  return `${body}.${await sessionMac(secret, body)}`
}

export async function readSession<T>(
  secret: string,
  token: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  if (!secret) return null
  const parts = token.split(".")
  if (parts.length !== 2) return null
  const [body, mac] = parts
  if (!body || !mac) return null
  const bodyBytes = fromBase64url(body)
  const macBytes = fromBase64url(mac)
  if (!bodyBytes || !macBytes || macBytes.byteLength !== 32) return null
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    )
    const valid = await crypto.subtle.verify("HMAC", key, macBytes, encoder.encode(body))
    if (!valid) return null
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes)
    const parsed = schema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export interface OAuthTokens {
  accessToken: string
  refreshToken: string | null
  accessExpiresAt: number | null
  refreshExpiresAt: number | null
}

export class GitHubError extends Error {
  constructor(
    readonly kind: "auth" | "rate" | "transient",
    readonly status: number,
    readonly retryAfterAt: number | null = null,
  ) {
    super(
      `GitHub returned HTTP ${status} (${kind})${retryAfterAt === null ? "" : ` [retry=${retryAfterAt}]`}`,
    )
    this.name = "GitHubError"
  }
}

export function asGitHubError(error: unknown): GitHubError | null {
  if (error instanceof GitHubError) return error
  if (!(error instanceof Error)) return null
  const match = /^GitHub returned HTTP (\d+) \((auth|rate|transient)\)(?: \[retry=(\d+)\])?$/.exec(
    error.message,
  )
  if (!match) return null
  const status = Number(match[1])
  // The capture group restricts kind to the three union literals.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const kind = match[2] as "auth" | "rate" | "transient"
  const retryAfterAt = match[3] === undefined ? null : Number(match[3])
  return new GitHubError(kind, status, retryAfterAt)
}

export function responseError(response: Response, now: number): GitHubError {
  const { status, headers: responseHeaders } = response
  const retry = responseHeaders.get("Retry-After")
  const remaining = responseHeaders.get("X-RateLimit-Remaining")
  if (status === 429 || (status === 403 && (retry !== null || remaining === "0"))) {
    const retryAt =
      retry === null ? NaN : /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry)
    const reset = Number(responseHeaders.get("X-RateLimit-Reset")) * 1000
    return new GitHubError(
      "rate",
      status,
      Math.max(now + 1000, Number.isFinite(retryAt) ? retryAt : reset > now ? reset : now + 60_000),
    )
  }
  return new GitHubError([401, 403, 404].includes(status) ? "auth" : "transient", status)
}

const TokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().nonnegative().optional(),
  refresh_token_expires_in: z.number().nonnegative().optional(),
})

async function userTokens(
  clientId: string,
  clientSecret: string,
  params: Record<string, string>,
  now: number,
): Promise<OAuthTokens> {
  const response = await fetchWithTimeout("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...params }),
  })
  if (!response.ok && response.status !== 400) throw responseError(response, now)
  const data: unknown = await response.json()
  const error = z.object({ error: z.string() }).safeParse(data)
  if (
    error.success &&
    ["invalid_grant", "bad_refresh_token", "bad_verification_code", "expired_token"].includes(
      error.data.error,
    )
  ) {
    throw new GitHubError("auth", response.status)
  }
  const token = TokenResponse.safeParse(data)
  if (!response.ok || !token.success) throw new GitHubError("transient", response.status)
  const { access_token, refresh_token, expires_in, refresh_token_expires_in } = token.data
  return {
    accessToken: access_token,
    refreshToken: refresh_token ?? null,
    accessExpiresAt: expires_in === undefined ? null : now + expires_in * 1000,
    refreshExpiresAt:
      refresh_token_expires_in === undefined ? null : now + refresh_token_expires_in * 1000,
  }
}

export function exchangeCode(
  clientId: string,
  clientSecret: string,
  code: string,
  now = Date.now(),
) {
  return userTokens(clientId, clientSecret, { code }, now)
}

export async function refreshUserToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
  now = Date.now(),
) {
  const tokens = await userTokens(
    clientId,
    clientSecret,
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    },
    now,
  )
  if (tokens.refreshToken === null) throw new GitHubError("auth", 200)
  return tokens
}

const API = "https://api.github.com"
const PAGE_SIZE = 100
const MAX_PAGES = 20
const InstallationList = z.object({
  total_count: z.number().optional(),
  installations: z.array(
    z.object({
      id: z.number(),
      account: AccountSchema.nullable(),
      repository_selection: z.enum(["all", "selected"]),
    }),
  ),
})

export interface StoredInstallation {
  id: number
  account: Account
  allRepositories: boolean
}

async function userApi(path: string, token: string, now = Date.now()): Promise<Response> {
  const response = await fetchWithTimeout(new URL(path, API), {
    headers: headers(token),
    redirect: "manual",
  })
  if (!response.ok) throw responseError(response, now)
  return response
}

export function nextPage(
  response: Response,
  page: number,
  totalCount: number,
  itemCount = PAGE_SIZE,
  maxPages = MAX_PAGES,
): number | null {
  if (page >= maxPages) return null
  const link = response.headers.get("Link")
  if (link === null) {
    return itemCount >= PAGE_SIZE && page * PAGE_SIZE < totalCount ? page + 1 : null
  }
  const next = /<([^>]+)>\s*;\s*rel="next"/.exec(link)?.[1]
  if (!next) return null
  let number: number
  try {
    number = Number(new URL(next).searchParams.get("page"))
  } catch {
    throw new GitHubError("transient", 200)
  }
  if (!Number.isSafeInteger(number) || number <= page) throw new GitHubError("transient", 200)
  return number > maxPages ? null : number
}

export async function getUser(token: string): Promise<Account> {
  return AccountSchema.parse(await (await userApi("/user", token)).json())
}

export async function listUserInstallations(token: string): Promise<StoredInstallation[]> {
  const installations: StoredInstallation[] = []
  let page: number | null = 1
  while (page !== null) {
    const response = await userApi(
      `/user/installations?per_page=${PAGE_SIZE}${page === 1 ? "" : `&page=${page}`}`,
      token,
    )
    const result = InstallationList.parse(await response.json())
    for (const { id, account, repository_selection } of result.installations) {
      if (account)
        installations.push({ id, account, allRepositories: repository_selection === "all" })
    }
    page = nextPage(response, page, result.total_count ?? 0, result.installations.length)
  }
  return installations
}

export function githubFetch(path: string, token: string, extra: Record<string, string> = {}) {
  return fetchWithTimeout(new URL(path, API), {
    headers: { ...headers(token), ...extra },
    redirect: "manual",
  })
}

export async function repoAccess(
  repo: string,
  token: string,
  now = Date.now(),
): Promise<{ private: boolean } | null> {
  const response = await githubFetch(`/repos/${repo}`, token)
  if (!response.ok) {
    const error = responseError(response, now)
    if (error.kind === "rate" || response.status === 401) throw error
    if (response.status === 403 || response.status === 404) return null
    throw error
  }
  return z.object({ private: z.boolean() }).parse(await response.json())
}

export async function repoInstallation(repo: string, jwt: string) {
  const response = await githubFetch(`/repos/${repo}/installation`, jwt)
  if (response.status === 404) return null
  if (!response.ok) throw responseError(response, Date.now())
  const data = z
    .object({ id: z.number(), suspended_at: z.string().nullish() })
    .parse(await response.json())
  return data.suspended_at ? null : data.id
}

export async function resolveSha(
  repo: string,
  sha: string,
  token: string,
  now = Date.now(),
): Promise<string> {
  const response = await githubFetch(`/repos/${repo}/commits/${sha}`, token, {
    Accept: "application/vnd.github.sha",
  })
  if (!response.ok) {
    const error = responseError(response, now)
    if (error.kind === "rate" || response.status === 401) throw error
    if ([403, 404, 422].includes(response.status)) {
      throw new RequestError(404, NOT_FOUND_OR_PRIVATE_MESSAGE)
    }
    throw error
  }
  return z
    .string()
    .regex(/^[a-f\d]{40}$/i)
    .parse((await response.text()).trim())
    .toLowerCase()
}

export async function workflowRuns(repo: string, sha: string, token: string, etag?: string) {
  const runs: RunRecord[] = []
  let firstEtag: string | undefined
  let page: number | null = 1
  while (page !== null) {
    const response = await githubFetch(
      `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=${PAGE_SIZE}${page === 1 ? "" : `&page=${page}`}`,
      token,
      page === 1 && etag ? { "If-None-Match": etag } : {},
    )
    if (page === 1 && response.status === 304) return null
    if (!response.ok) throw responseError(response, Date.now())
    if (page === 1) firstEtag = response.headers.get("ETag") ?? undefined
    const data = z
      .object({
        total_count: z.number().optional(),
        workflow_runs: z.array(GitHubRun),
      })
      .parse(await response.json())
    for (const run of data.workflow_runs) {
      if (run.head_sha.toLowerCase() === sha) runs.push(runRecord(repo, run))
    }
    page = nextPage(response, page, data.total_count ?? 0, data.workflow_runs.length)
  }
  return {
    etag: firstEtag,
    runs,
  }
}

export async function hasActiveWorkflows(repo: string, token: string): Promise<boolean> {
  let page: number | null = 1
  while (page !== null) {
    const response = await userApi(
      `/repos/${repo}/actions/workflows?per_page=${PAGE_SIZE}${page === 1 ? "" : `&page=${page}`}`,
      token,
    )
    const data = z
      .object({
        total_count: z.number().optional(),
        workflows: z.array(z.object({ state: z.string() })),
      })
      .parse(await response.json())
    if (data.workflows.some((workflow) => workflow.state === "active")) return true
    page = nextPage(response, page, data.total_count ?? 0, data.workflows.length)
  }
  return false
}
