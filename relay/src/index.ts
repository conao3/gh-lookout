import { DurableObject } from "cloudflare:workers"
import * as z from "zod"
import favicon from "./assets/favicon.ico"
import { SCRIPT, STYLE, avatar, avatarPath, scriptPath, stylePath } from "./assets.ts"
import appleTouchIcon from "./assets/apple-touch-icon.png"
import ogIndex from "./assets/og-index.png"
import { DELETE_BATCH_SIZE, SponsorsCore, type Store, type TransactionalStore } from "./core.ts"
import {
  appJwt,
  asGitHubError,
  exchangeCode,
  getUser,
  installationToken,
  isSponsoredBy,
  listUserInstallations,
  refreshUserToken,
  repoAccess,
  repoInstallation,
} from "./github.ts"
import { FAVICON, NOINDEX_HEADERS, asset, htmlResponse } from "./html.ts"
import {
  type Account,
  type CommitState,
  type RunRecord,
  AccountSchema,
  InstallationEvent,
  RequestError,
  SHA,
  USER_CODE,
  WorkflowEvent,
  parseJson,
  runRecord,
  tokenHash,
  validRepo,
  verify,
  waitQuery,
} from "./lib.ts"
import { OwnerCore, type WaitIdentity } from "./owner.ts"
import { ADS_TXT, llmsTxt, robotsTxt, sitemapXml } from "./seo.ts"
import {
  type Session,
  SESSION_SECONDS,
  clearCookie,
  cookieValue,
  readCookieSession,
  sameOrigin,
  sessionCookie,
} from "./session.ts"
import { UserCore } from "./user.ts"
import { accountPage, errorPage, secretPage, verifyPage } from "./views/account.ts"
import { homePage } from "./views/home.ts"

const STATE_COOKIE = "lookout_oauth_state"
const TEXT = "text/plain; charset=utf-8"
const DOCUMENT_CACHE = "public, max-age=3600"
const IMMUTABLE = "public, max-age=31536000, immutable"
const ICON_CACHE = "public, max-age=86400, stale-while-revalidate=604800"
const IMAGE_CACHE = `${DOCUMENT_CACHE}, stale-while-revalidate=604800`
const Label = z.string().trim().min(1).max(80)
const DeviceCode = z.string().regex(/^[a-f\d]{64}$/)
const TokenId = /^[a-f\d]{16}$/
const NO_STORE = { "Cache-Control": "no-store" }

export interface Env {
  OWNERS: DurableObjectNamespace<Owner>
  USERS: DurableObjectNamespace<User>
  SPONSORS: DurableObjectNamespace<Sponsors>
  FREE_COMPLETED_PER_WEEK: string
  DELAY_SECONDS: string
  MAINTAINER: string
  PUBLIC_URL: string
  APP_ID: string
  APP_PRIVATE_KEY: string
  CLIENT_ID: string
  CLIENT_SECRET: string
  GITHUB_WEBHOOK_SECRET?: string
  WEBHOOK_SECRET: string
  SPONSORS_WEBHOOK_SECRET: string
  SESSION_SECRET: string
}

const SMALL_BODY_LIMIT = 8 * 1024
const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024

export async function readBodyBytesWithLimit(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = request.headers.get("Content-Length")
  if (declared !== null) {
    const length = Number(declared)
    if (!Number.isFinite(length) || length < 0) {
      throw new RequestError(400, "Invalid Content-Length header")
    }
    if (length > maxBytes) {
      throw new RequestError(413, "Request body too large")
    }
  }
  if (!request.body) return new Uint8Array(new ArrayBuffer(0))
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new RequestError(413, "Request body too large")
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export async function readBodyWithLimit(request: Request, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBodyBytesWithLimit(request, maxBytes))
}

async function readFormDataWithLimit(request: Request, maxBytes = SMALL_BODY_LIMIT) {
  const bytes = await readBodyBytesWithLimit(request, maxBytes)
  try {
    return await new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: bytes,
    }).formData()
  } catch {
    throw new RequestError(400, "Expected form data")
  }
}

function store(storage: DurableObjectTransaction | DurableObjectStorage): Store {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: async (key) => {
      if (!Array.isArray(key)) return storage.delete(key)
      let removed = 0
      for (let i = 0; i < key.length; i += DELETE_BATCH_SIZE) {
        removed += await storage.delete(key.slice(i, i + DELETE_BATCH_SIZE))
      }
      return removed
    },
    list: (options) => storage.list(options),
    getAlarm: () => storage.getAlarm(),
    setAlarm: (at) => storage.setAlarm(at),
    deleteAlarm: () => storage.deleteAlarm(),
  }
}

function transactionalStore(storage: DurableObjectStorage): TransactionalStore {
  return { ...store(storage), transaction: (fn) => storage.transaction((txn) => fn(store(txn))) }
}

const user = (env: Env, id: number) => env.USERS.get(env.USERS.idFromName(String(id)))
const owner = (env: Env, login: string) =>
  env.OWNERS.get(env.OWNERS.idFromName(login.toLowerCase()))
const sponsors = (env: Env) => env.SPONSORS.get(env.SPONSORS.idFromName("global"))

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: NO_STORE })
}

function sanitizeLogMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "unknown error"
  return raw
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(?:lkt|gh[pousr])_[A-Za-z0-9_]+\b/g, "[redacted]")
    .slice(0, 300)
}

function errorResponse(error: unknown, request?: Request) {
  if (error instanceof RequestError) {
    return new Response(error.message, {
      status: error.status,
      headers: { ...NO_STORE, ...error.headers },
    })
  }
  const gh = asGitHubError(error)
  if (gh?.kind === "rate") {
    const retrySeconds =
      gh.retryAfterAt === null ? 60 : Math.max(1, Math.ceil((gh.retryAfterAt - Date.now()) / 1000))
    return new Response("GitHub API rate limit exceeded", {
      status: 429,
      headers: { ...NO_STORE, "Retry-After": String(retrySeconds) },
    })
  }
  const path = request ? new URL(request.url).pathname : undefined
  console.error(
    JSON.stringify({
      event: "request_failed",
      ...(request ? { method: request.method } : {}),
      ...(path ? { path } : {}),
      error: error instanceof Error ? error.name : "UnknownError",
      message: sanitizeLogMessage(error),
      ...(gh ? { githubStatus: gh.status, githubKind: gh.kind } : {}),
    }),
  )
  return new Response("Lookout could not complete the request", { status: 502, headers: NO_STORE })
}

export class User extends DurableObject<Env> {
  private core = new UserCore(
    transactionalStore(this.ctx.storage),
    {
      free: Number(this.env.FREE_COMPLETED_PER_WEEK),
      delaySeconds: Number(this.env.DELAY_SECONDS),
      maintainer: this.env.MAINTAINER,
    },
    {
      isSponsor: (account) => sponsors(this.env).isSponsor(account),
      refreshToken: (token) => refreshUserToken(this.env.CLIENT_ID, this.env.CLIENT_SECRET, token),
      repoAccess,
      installations: listUserInstallations,
    },
  )

  signIn(...args: Parameters<UserCore["signIn"]>) {
    return this.core.signIn(...args)
  }
  createToken(label: string) {
    return this.core.createToken(label, Date.now())
  }
  verifyToken(id: string, value: string) {
    return this.core.verifyToken(id, value, Date.now())
  }
  hasToken(id: string) {
    return this.core.hasToken(id)
  }
  listTokens() {
    return this.core.listTokens()
  }
  revokeToken(id: string) {
    return this.core.revokeToken(id)
  }
  revokeAllTokens() {
    return this.core.revokeAllTokens()
  }
  revokeAuthorization() {
    return this.core.revokeAuthorization()
  }
  disconnect() {
    return this.core.disconnect()
  }
  recordWatchedOwner(login: string) {
    return this.core.recordWatchedOwner(login)
  }
  statusOwners() {
    return this.core.statusOwners(Date.now())
  }
  getFreshUserToken(now: number) {
    return this.core.getFreshUserToken(now)
  }
  canAccessRepo(repo: string, now: number) {
    return this.core.canAccessRepo(repo, now)
  }
  recordWaitCompleted(runs: RunRecord[], now: number) {
    return this.core.recordWaitCompleted(runs, now)
  }
  takeNotice(now: number) {
    return this.core.takeNotice(now)
  }
  usage() {
    return this.core.usage(Date.now())
  }

  async alarm() {
    // Existing User objects can still have a scheduled alarm from the previous version.
    await this.ctx.storage.deleteAlarm()
  }
}

async function authenticate(request: Request, env: Env): Promise<WaitIdentity & Account> {
  const token = request.headers
    .get("Authorization")
    ?.match(/^Bearer (lkt_(\d{1,16})_([a-f\d]{16})_[a-f\d]{64})$/i)
  const userId = Number(token?.[2])
  const tokenId = token?.[3]
  if (!token?.[1] || !tokenId || !Number.isSafeInteger(userId) || userId <= 0) {
    throw new RequestError(401, "Invalid CLI token")
  }
  const account = await user(env, userId).verifyToken(tokenId, token[1])
  if (!account || account.id !== userId) throw new RequestError(401, "Invalid CLI token")
  return { ...account, userId, tokenId }
}

export class Owner extends DurableObject<Env> {
  private core: OwnerCore

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))
    this.core = new OwnerCore(
      transactionalStore(ctx.storage),
      {
        sockets: (tag) => ctx.getWebSockets(tag),
        upgrade: (tag, waiter) => {
          const { 0: client, 1: socket } = new WebSocketPair()
          ctx.acceptWebSocket(socket, [tag])
          socket.serializeAttachment(waiter)
          return { socket, response: new Response(null, { status: 101, webSocket: client }) }
        },
      },
      {
        installation: async (repo) =>
          repoInstallation(repo, await appJwt(env.APP_ID, env.APP_PRIVATE_KEY)),
        canAccessRepo: (id, repo, now) => user(env, id).canAccessRepo(repo, now),
        hasToken: ({ userId, tokenId }) => user(env, userId).hasToken(tokenId),
        userToken: (id, now) => user(env, id).getFreshUserToken(now),
        recordWaitCompleted: (id, runs, now) => user(env, id).recordWaitCompleted(runs, now),
        takeNotice: (id, now) => user(env, id).takeNotice(now),
        createToken: async (id, label) => {
          const minted = await user(env, id).createToken(label)
          return minted && { token: minted.token, login: minted.login }
        },
      },
    )
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const now = Date.now()
      const identity = await authenticate(request, this.env)
      const query = waitQuery(new URL(request.url).searchParams, now)
      if (!query)
        throw new RequestError(
          400,
          "Expected repo=OWNER/REPO, a 7 to 40 digit hex SHA and timeout from 1 to 7200 seconds",
        )
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        throw new RequestError(426, "A WebSocket upgrade is required")
      }
      const response = await this.core.wait(
        { userId: identity.userId, tokenId: identity.tokenId },
        query,
        now,
      )
      this.ctx.waitUntil(user(this.env, identity.userId).recordWatchedOwner(ownerName(query.repo)))
      return response
    } catch (error) {
      return errorResponse(error, request)
    }
  }

  async status(
    id: number,
    repo?: string,
    sha?: string,
  ): Promise<{ commits: CommitState[] } | { denied: true; status: number; message: string }> {
    try {
      return { commits: await this.core.status(id, repo, sha) }
    } catch (error) {
      if (error instanceof RequestError && (error.status === 403 || error.status === 404)) {
        return { denied: true, status: error.status, message: error.message }
      }
      throw error
    }
  }

  workflow(...args: Parameters<OwnerCore["workflow"]>) {
    return this.core.workflow(...args)
  }
  changeInstallation(...args: Parameters<OwnerCore["changeInstallation"]>) {
    return this.core.changeInstallation(...args)
  }
  startDevice(label: string, ipHash?: string) {
    return this.core.startDevice(label, ipHash)
  }
  deviceInfo(code: string) {
    return this.core.deviceInfo(code)
  }
  approveDevice(code: string, id: number) {
    return this.core.approveDevice(code, id)
  }
  pollDevice(code: string) {
    return this.core.pollDevice(code)
  }
  alarm() {
    return this.core.alarm()
  }
  webSocketMessage() {}
  webSocketClose(socket: WebSocket) {
    return this.core.closeSocket(socket)
  }
  webSocketError(socket: WebSocket) {
    return this.core.closeSocket(socket)
  }
}

const SPONSOR_ACTIVE_ACTIONS = new Set([
  "created",
  "edited",
  "tier_changed",
  "pending_cancellation",
  "pending_tier_change",
])

export class Sponsors extends DurableObject<Env> {
  private core = new SponsorsCore(store(this.ctx.storage), async (account) => {
    const jwt = await appJwt(this.env.APP_ID, this.env.APP_PRIVATE_KEY)
    const token = await installationToken(jwt, this.env.MAINTAINER)
    return isSponsoredBy(token, this.env.MAINTAINER, account.login)
  })

  isSponsor(account: Account) {
    return this.core.isSponsor(account, Date.now())
  }
  record(account: Account, active: boolean) {
    return this.core.record(account, active, Date.now())
  }
}

const ownerName = (repo: string) => repo.split("/")[0] ?? ""
const deviceOwner = (env: Env) => owner(env, "__cli_auth")

async function githubWebhook(request: Request, env: Env) {
  const body = await readBodyWithLimit(request, WEBHOOK_BODY_LIMIT)
  if (
    !(await verify(
      env.GITHUB_WEBHOOK_SECRET ?? env.WEBHOOK_SECRET,
      body,
      request.headers.get("X-Hub-Signature-256"),
    ))
  ) {
    throw new RequestError(401, "Invalid webhook signature")
  }
  const data = parseJson(body)
  const event = request.headers.get("X-GitHub-Event")
  if (event === "workflow_run") {
    const parsed = WorkflowEvent.safeParse(data)
    const delivery = request.headers.get("X-GitHub-Delivery")
    if (!parsed.success || !delivery) throw new RequestError(400, "Invalid workflow run delivery")
    const { installation, repository, workflow_run } = parsed.data
    await owner(env, repository.owner.login).workflow(
      delivery,
      runRecord(repository.full_name, workflow_run),
      installation.id,
      repository.private,
    )
  } else if (event === "installation" || event === "installation_repositories") {
    const parsed = InstallationEvent.safeParse(data)
    if (parsed.success) {
      const { action, installation, repositories, repositories_added, repositories_removed } =
        parsed.data
      const affected =
        action === "removed"
          ? repositories_removed
          : action === "added"
            ? repositories_added
            : repositories
      await owner(env, installation.account.login).changeInstallation(
        installation.id,
        action,
        affected ?? [],
      )
    }
  } else if (event === "github_app_authorization") {
    const parsed = z.object({ action: z.literal("revoked"), sender: AccountSchema }).safeParse(data)
    if (parsed.success) await user(env, parsed.data.sender.id).revokeAuthorization()
  }
  return new Response(null, { status: 202 })
}

async function sponsorsWebhook(request: Request, env: Env) {
  const body = await readBodyWithLimit(request, WEBHOOK_BODY_LIMIT)
  if (
    !(await verify(env.SPONSORS_WEBHOOK_SECRET, body, request.headers.get("X-Hub-Signature-256")))
  ) {
    throw new RequestError(401, "Invalid webhook signature")
  }
  const parsed = z
    .object({ action: z.string(), sponsorship: z.object({ sponsor: AccountSchema }) })
    .safeParse(parseJson(body))
  if (parsed.success) {
    const { action, sponsorship } = parsed.data
    if (SPONSOR_ACTIVE_ACTIONS.has(action)) {
      await sponsors(env).record(sponsorship.sponsor, true)
    } else if (action === "cancelled") {
      await sponsors(env).record(sponsorship.sponsor, false)
    }
  }
  return new Response(null, { status: 202 })
}

async function statusApi(request: Request, env: Env, url: URL) {
  const identity = await authenticate(request, env)
  const repo = url.searchParams.get("repo") ?? undefined
  const sha = url.searchParams.get("sha")?.toLowerCase()
  if (
    (repo !== undefined && !validRepo(repo)) ||
    (sha !== undefined && (!repo || !SHA.test(sha)))
  ) {
    throw new RequestError(400, "Expected OWNER/REPO and an optional 7 to 40 digit hex SHA")
  }
  const names = repo ? [ownerName(repo)] : await user(env, identity.userId).statusOwners()
  const results = await Promise.all(
    names.map((name) => owner(env, name).status(identity.userId, repo, sha)),
  )
  const denied = results.find((result) => "denied" in result)
  if (denied && "denied" in denied) throw new RequestError(denied.status, denied.message)
  return json({
    commits: results
      .flatMap((result) => ("commits" in result ? result.commits : []))
      .toSorted((a, b) => b.updated_at - a.updated_at)
      .slice(0, 20),
  })
}

function redirect(location: string, cookies: string[] = []) {
  const headers = new Headers({ Location: location, ...NOINDEX_HEADERS, ...NO_STORE })
  for (const cookie of cookies) headers.append("Set-Cookie", cookie)
  return new Response(null, { status: 303, headers })
}

function returnPath(value: string | null): string {
  if (!value?.startsWith("/cli/verify")) return "/account"
  const url = new URL(value, "https://lookout.invalid")
  if (url.pathname !== "/cli/verify") return "/account"
  const code = url.searchParams.get("code")
  return code && USER_CODE.test(code) ? `/cli/verify?code=${code}` : "/cli/verify"
}

function signIn(env: Env, next: string) {
  const state = crypto.randomUUID()
  const url = new URL("https://github.com/login/oauth/authorize")
  url.searchParams.set("client_id", env.CLIENT_ID)
  url.searchParams.set("redirect_uri", `${env.PUBLIC_URL}/callback`)
  url.searchParams.set("state", state)
  return redirect(url.toString(), [
    `${STATE_COOKIE}=${state}.${encodeURIComponent(next)}; Path=/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  ])
}

const CLEAR_STATE_COOKIE = `${STATE_COOKIE}=; Path=/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0`

async function callback(request: Request, env: Env, url: URL) {
  if (url.searchParams.has("error")) {
    return htmlResponse(
      errorPage(
        null,
        "Sign-in cancelled",
        "GitHub sign-in was not authorized. Return home or try signing in again.",
      ),
      400,
      { ...NO_STORE, "Set-Cookie": CLEAR_STATE_COOKIE },
    )
  }
  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  const rawState = cookieValue(request, STATE_COOKIE) ?? ""
  const dot = rawState.indexOf(".")
  const saved = dot === -1 ? rawState : rawState.slice(0, dot)
  const encodedNext = dot === -1 ? "" : rawState.slice(dot + 1)
  if (!code || !state || saved !== state) return redirect("/signin")
  let decodedNext = ""
  try {
    decodedNext = decodeURIComponent(encodedNext)
  } catch {
    decodedNext = ""
  }
  try {
    const tokens = await exchangeCode(env.CLIENT_ID, env.CLIENT_SECRET, code)
    const [account, installations] = await Promise.all([
      getUser(tokens.accessToken),
      listUserInstallations(tokens.accessToken),
    ])
    await user(env, account.id).signIn(account, tokens, installations, Date.now())
    return redirect(returnPath(decodedNext), [
      await sessionCookie(env.SESSION_SECRET, {
        login: account.login,
        userId: account.id,
        exp: Date.now() + SESSION_SECONDS * 1000,
      }),
      CLEAR_STATE_COOKIE,
    ])
  } catch (error) {
    const gh = asGitHubError(error)
    console.error(
      JSON.stringify({
        event: "oauth_callback_failed",
        path: "/callback",
        error: error instanceof Error ? error.name : "UnknownError",
        message: sanitizeLogMessage(error),
        ...(gh ? { githubStatus: gh.status, githubKind: gh.kind } : {}),
      }),
    )
    return htmlResponse(
      errorPage(
        null,
        "Sign-in failed",
        "GitHub sign-in could not be completed. Try signing in again.",
      ),
      502,
      { ...NO_STORE, "Set-Cookie": CLEAR_STATE_COOKIE },
    )
  }
}

async function deviceApi(request: Request, env: Env, path: string) {
  const body = parseJson(await readBodyWithLimit(request, SMALL_BODY_LIMIT))
  if (path.endsWith("/start")) {
    const input = z.object({ label: Label.optional() }).safeParse(body ?? {})
    if (!input.success) throw new RequestError(400, "Enter a device label of up to 80 characters")
    const ip = request.headers.get("CF-Connecting-IP")?.trim() || "local"
    const ipHash = (await tokenHash(`cli_ip:${ip}`)).slice(0, 32)
    const device = await deviceOwner(env).startDevice(input.data.label ?? "CLI", ipHash)
    if (!device) throw new RequestError(429, "Too many sign-in requests. Try again shortly")
    const verificationUrl = new URL("/cli/verify", env.PUBLIC_URL)
    const completeUrl = new URL(verificationUrl)
    completeUrl.searchParams.set("code", device.user_code)
    return json({
      ...device,
      verification_uri: verificationUrl.toString(),
      verification_uri_complete: completeUrl.toString(),
    })
  }
  const input = z.object({ device_code: DeviceCode }).safeParse(body)
  if (!input.success) throw new RequestError(400, "Invalid device code")
  return json(await deviceOwner(env).pollDevice(input.data.device_code))
}

function verifySignIn(code: string) {
  return redirect(`/signin?return=${encodeURIComponent(returnPath(`/cli/verify?code=${code}`))}`)
}

async function verifyCli(request: Request, env: Env, url: URL, session: Session | null) {
  const value =
    request.method === "POST"
      ? (await readFormDataWithLimit(request)).get("code")
      : url.searchParams.get("code")
  const code = typeof value === "string" ? value.trim().toUpperCase() : ""
  if (!session) return verifySignIn(code)
  const device = USER_CODE.test(code) ? await deviceOwner(env).deviceInfo(code) : null
  if (request.method === "POST" && device) {
    const approved = await deviceOwner(env).approveDevice(code, session.userId)
    return htmlResponse(
      verifyPage(
        session.login,
        "",
        null,
        approved
          ? "CLI approved. Return to your terminal."
          : "Approval failed. Check your active tokens and try again.",
        approved,
      ),
      approved ? 200 : 409,
      NO_STORE,
    )
  }
  return htmlResponse(
    verifyPage(
      session.login,
      code,
      device?.label ?? null,
      code && !device ? "This code is invalid, expired, or already approved." : null,
      false,
    ),
    200,
    NO_STORE,
  )
}

async function accountAction(request: Request, env: Env, session: Session, path: string) {
  const account = user(env, session.userId)
  if (path === "/account/disconnect") {
    await readBodyBytesWithLimit(request, SMALL_BODY_LIMIT)
    await account.disconnect()
    return redirect("/", [clearCookie])
  }
  if (path === "/account/tokens/revoke-all") {
    await readBodyBytesWithLimit(request, SMALL_BODY_LIMIT)
    await account.revokeAllTokens()
    return redirect("/account")
  }
  if (path === "/account/tokens/revoke") {
    const id = (await readFormDataWithLimit(request)).get("id")
    if (typeof id !== "string" || !TokenId.test(id))
      throw new RequestError(400, "Invalid CLI token ID")
    await account.revokeToken(id)
    return redirect("/account")
  }
  if (path === "/account/tokens/create") {
    const label = Label.safeParse((await readFormDataWithLimit(request)).get("label"))
    if (!label.success) throw new RequestError(400, "Enter a token label of up to 80 characters")
    const result = await account.createToken(label.data)
    if (!result)
      return htmlResponse(
        errorPage(
          session.login,
          "Token unavailable",
          "Sign in again or revoke an existing token. You can keep up to 20 CLI tokens.",
        ),
        409,
        NO_STORE,
      )
    return htmlResponse(secretPage(session.login, result.token), 200, NO_STORE)
  }
  throw new RequestError(404, "Page not found")
}

const POST_ONLY_PATHS = new Set([
  "/github",
  "/sponsors",
  "/api/cli/login/start",
  "/api/cli/login/poll",
  "/signout",
  "/account/disconnect",
  "/account/tokens/revoke-all",
  "/account/tokens/revoke",
  "/account/tokens/create",
])

const GET_ONLY_PATHS = new Set([
  "/ws/wait",
  "/api/status",
  "/api/cli/whoami",
  "/signin",
  "/callback",
])

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const { method } = request
  if (POST_ONLY_PATHS.has(path) && method !== "POST") {
    throw new RequestError(405, "Method not allowed", { Allow: "POST" })
  }
  if (GET_ONLY_PATHS.has(path) && method !== "GET") {
    throw new RequestError(405, "Method not allowed", { Allow: "GET" })
  }
  if (method === "POST") {
    if (path === "/github") return githubWebhook(request, env)
    if (path === "/sponsors") return sponsorsWebhook(request, env)
    if (path === "/api/cli/login/start" || path === "/api/cli/login/poll") {
      if (request.headers.has("Origin") && !sameOrigin(request, env.PUBLIC_URL))
        throw new RequestError(403, "Cross-site request")
      return deviceApi(request, env, path)
    }
    if (path !== "/signout" && path !== "/cli/verify" && !path.startsWith("/account/")) {
      throw new RequestError(405, "Method not allowed", { Allow: "GET, HEAD" })
    }
    if (!sameOrigin(request, env.PUBLIC_URL)) throw new RequestError(403, "Cross-site request")
    if (path === "/signout") return redirect("/", [clearCookie])
    const session = await readCookieSession(request, env.SESSION_SECRET, Date.now())
    if (path === "/cli/verify") return verifyCli(request, env, url, session)
    if (!session) return redirect("/signin")
    return accountAction(request, env, session, path)
  }

  if (method !== "GET" && method !== "HEAD") {
    const allow = path === "/cli/verify" ? "GET, HEAD, POST" : "GET, HEAD"
    throw new RequestError(405, "Method not allowed", { Allow: allow })
  }
  if (path === "/ws/wait") {
    const repo = url.searchParams.get("repo") ?? ""
    if (!validRepo(repo)) {
      await authenticate(request, env)
      throw new RequestError(400, "Expected repo=OWNER/REPO")
    }
    return owner(env, ownerName(repo)).fetch(request)
  }
  if (path === "/api/status") return statusApi(request, env, url)
  if (path === "/api/cli/whoami") {
    const { login, userId } = await authenticate(request, env)
    return json({ login, user_id: userId })
  }

  const publicUrl = env.PUBLIC_URL.replace(/\/+$/, "")
  const free = Number(env.FREE_COMPLETED_PER_WEEK)
  const delayMinutes = Math.round(Number(env.DELAY_SECONDS) / 60)
  if (path === stylePath) return asset(STYLE, "text/css; charset=utf-8", IMMUTABLE)
  if (path === scriptPath) return asset(SCRIPT, "text/javascript; charset=utf-8", IMMUTABLE)
  if (path === avatarPath) return asset(avatar, "image/jpeg", IMMUTABLE)
  if (path === "/icon.jpg") return asset(avatar, "image/jpeg", ICON_CACHE)
  if (path === "/favicon.ico") return asset(favicon, "image/x-icon", ICON_CACHE)
  if (path === "/style.css") return asset(STYLE, "text/css; charset=utf-8")
  if (path === "/app.js") return asset(SCRIPT, "text/javascript; charset=utf-8")
  if (path === "/robots.txt") return asset(robotsTxt(publicUrl), TEXT, DOCUMENT_CACHE)
  if (path === "/ads.txt") return asset(ADS_TXT, TEXT, DOCUMENT_CACHE)
  if (path === "/sitemap.xml")
    return asset(sitemapXml(publicUrl), "application/xml; charset=utf-8", DOCUMENT_CACHE)
  if (path === "/llms.txt")
    return asset(llmsTxt(publicUrl, free, delayMinutes), TEXT, DOCUMENT_CACHE)
  if (path === "/favicon.svg") return asset(FAVICON, "image/svg+xml; charset=utf-8", ICON_CACHE)
  if (path === "/apple-touch-icon.png") return asset(appleTouchIcon, "image/png", ICON_CACHE)
  if (path === "/og/index.png") return asset(ogIndex, "image/png", IMAGE_CACHE)
  if (path === "/signin") return signIn(env, returnPath(url.searchParams.get("return")))
  if (path === "/setup") return redirect("/account")
  if (path === "/callback") return callback(request, env, url)
  const session = await readCookieSession(request, env.SESSION_SECRET, Date.now())
  if (path === "/")
    return htmlResponse(
      homePage({ free, delayMinutes, login: session?.login ?? null, publicUrl }),
      200,
      NO_STORE,
    )
  if (path === "/cli/verify") return verifyCli(request, env, url, session)
  if (path === "/account") {
    if (!session) return redirect("/signin")
    const account = user(env, session.userId)
    const [tokens, usage] = await Promise.all([account.listTokens(), account.usage()])
    return htmlResponse(accountPage(session.login, usage, tokens), 200, NO_STORE)
  }
  return htmlResponse(
    errorPage(session?.login ?? null, "Page not found", "There is nothing at this address."),
    404,
    NO_STORE,
  )
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await route(request, env).catch((error) => errorResponse(error, request))
    // Responses forwarded from the wait Durable Object can have immutable headers.
    if (new URL(request.url).pathname === "/ws/wait") return response
    const publicUrl = env.PUBLIC_URL.replace(/\/+$/, "")
    response.headers.set("X-Content-Type-Options", "nosniff")
    response.headers.set("X-Frame-Options", "DENY")
    response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.set(
      "Link",
      `<${publicUrl}/sitemap.xml>; rel="sitemap"; type="application/xml", <${publicUrl}/llms.txt>; rel="describedby"; type="text/plain"`,
    )
    return response
  },
} satisfies ExportedHandler<Env>
