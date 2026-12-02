import * as z from "zod"
import { type Account, type RunRecord, AccountSchema } from "./lib.ts"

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
  })
  if (!response.ok) throw new Error(`GraphQL ${response.status}`)
  const result = z
    .object({ data: z.object({ user: z.object({ isSponsoredBy: z.boolean() }) }) })
    .safeParse(await response.json())
  return result.success && result.data.data.user.isSponsoredBy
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
    super(`GitHub returned HTTP ${status} (${kind})`)
  }
}

function responseError(response: Response, now: number): GitHubError {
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

async function userApi(path: string, token: string | null, now = Date.now()): Promise<Response> {
  const response = await fetch(new URL(path, API), {
    headers: token
      ? headers(token)
      : { Accept: "application/vnd.github+json", "User-Agent": "gh-lookout-relay" },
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

const RepositoryList = z.object({
  total_count: z.number(),
  repositories: z.array(z.object({ id: z.number() })),
})

export interface RepositoryPage {
  repositories: { id: number }[]
  totalCount: number
  nextPage: number | null
}

export async function listInstallationRepositoriesPage(
  token: string,
  installationId: number,
  page: number,
  now = Date.now(),
): Promise<RepositoryPage> {
  const response = await userApi(
    `/user/installations/${installationId}/repositories?per_page=${PAGE_SIZE}&page=${page}`,
    token,
    now,
  )
  const result = RepositoryList.parse(await response.json())
  return {
    repositories: result.repositories,
    totalCount: result.total_count,
    nextPage: nextPage(response, page, result.total_count),
  }
}

const WorkflowRepository = z.object({
  id: z.number(),
  head_sha: z.string(),
  repository: z.object({ id: z.number(), private: z.boolean() }),
})

export async function getWorkflowRepository(run: RunRecord, token: string | null, now: number) {
  const repo = run.repo.split("/").map(encodeURIComponent).join("/")
  try {
    const response = await userApi(`/repos/${repo}/actions/runs/${run.run_id}`, token, now)
    const result = WorkflowRepository.parse(await response.json())
    if (result.id !== run.run_id || result.head_sha !== run.head_sha) return null
    if (!token && result.repository.private) return null
    return { repoId: result.repository.id, isPrivate: result.repository.private }
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null
    throw error
  }
}
