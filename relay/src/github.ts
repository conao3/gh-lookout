import * as z from "zod"
import { type Account, AccountSchema, GitHubRun, RequestError, runRecord } from "./lib.ts"

const encoder = new TextEncoder()

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let text = ""
  for (const b of data) text += String.fromCharCode(b)
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function fromBase64url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((text.length + 3) % 4)
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))
}

export async function appJwt(appId: string, pem: string, now = Date.now()): Promise<string> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) =>
    c.charCodeAt(0),
  )
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const iat = Math.floor(now / 1000) - 60
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))
  const claims = base64url(encoder.encode(JSON.stringify({ iat, exp: iat + 540, iss: appId })))
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(`${header}.${claims}`),
  )
  return `${header}.${claims}.${base64url(signature)}`
}

const headers = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "gh-lookout-relay",
})

export async function installationToken(jwt: string, account: string): Promise<string> {
  const found = await fetch(`https://api.github.com/users/${account}/installation`, {
    headers: headers(jwt),
  })
  if (!found.ok) throw new Error(`no installation on ${account}: ${found.status}`)
  const { id } = z.object({ id: z.number() }).parse(await found.json())
  const created = await fetch(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: headers(jwt),
  })
  if (!created.ok) throw new Error(`no installation token: ${created.status}`)
  return z.object({ token: z.string() }).parse(await created.json()).token
}

export const NOT_FOUND_OR_PRIVATE_MESSAGE = "Repository not found or you do not have read access"

export async function isSponsoredBy(
  token: string,
  maintainer: string,
  login: string,
): Promise<boolean> {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { ...headers(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      query:
        "query($maintainer: String!, $login: String!) { user(login: $maintainer) { isSponsoredBy(accountLogin: $login) } }",
      variables: { maintainer, login },
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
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
  const [body, mac] = token.split(".")
  if (!body || !mac || (await sessionMac(secret, body)) !== mac) return null
  const parsed = schema.safeParse(JSON.parse(new TextDecoder().decode(fromBase64url(body))))
  return parsed.success ? parsed.data : null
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
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...params }),
    signal: AbortSignal.timeout(10_000),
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
  const response = await fetch(new URL(path, API), {
    headers: headers(token),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw responseError(response, now)
  return response
}

function nextPage(response: Response, page: number, totalCount: number): number | null {
  const link = response.headers.get("Link")
  if (link === null) return page * PAGE_SIZE < totalCount ? page + 1 : null
  const next = /<([^>]+)>\s*;\s*rel="next"/.exec(link)?.[1]
  if (!next) return null
  const number = Number(new URL(next).searchParams.get("page"))
  if (!Number.isSafeInteger(number) || number <= page) throw new GitHubError("transient", 200)
  return number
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
    page = nextPage(response, page, result.total_count ?? 0)
  }
  return installations
}

export function githubFetch(path: string, token: string, extra: Record<string, string> = {}) {
  return fetch(new URL(path, API), {
    headers: { ...headers(token), ...extra },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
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
  const response = await githubFetch(
    `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
    token,
    etag ? { "If-None-Match": etag } : {},
  )
  if (response.status === 304) return null
  if (!response.ok) throw responseError(response, Date.now())
  const data = z.object({ workflow_runs: z.array(GitHubRun) }).parse(await response.json())
  return {
    etag: response.headers.get("ETag") ?? undefined,
    runs: data.workflow_runs
      .filter((run) => run.head_sha.toLowerCase() === sha)
      .map((run) => runRecord(repo, run)),
  }
}

export async function hasActiveWorkflows(repo: string, token: string): Promise<boolean> {
  let page: number | null = 1
  while (page !== null) {
    const response = await userApi(
      `/repos/${repo}/actions/workflows?per_page=100${page === 1 ? "" : `&page=${page}`}`,
      token,
    )
    const data = z
      .object({
        total_count: z.number().optional(),
        workflows: z.array(z.object({ state: z.string() })),
      })
      .parse(await response.json())
    if (data.workflows.some((workflow) => workflow.state === "active")) return true
    page = nextPage(response, page, data.total_count ?? 0)
  }
  return false
}
