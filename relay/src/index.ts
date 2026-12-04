import { DurableObject } from "cloudflare:workers"
import * as z from "zod"
import { SCRIPT, STYLE } from "./assets.ts"
import appleTouchIcon from "./assets/apple-touch-icon.png"
import ogIndex from "./assets/og-index.png"
import {
  InstallationCore,
  type SendResult,
  type Settings,
  SponsorsCore,
  type Store,
  type TransactionalStore,
  UserCore,
} from "./core.ts"
import {
  type OAuthTokens,
  type StoredInstallation,
  appJwt,
  exchangeCode,
  getUser,
  installationToken,
  isSponsoredBy,
  listInstallationRepositoriesPage,
  listUserInstallations,
  refreshUserToken,
} from "./github.ts"
import { FAVICON, INSTALL_URL, NOINDEX_HEADERS, asset, html, htmlResponse, icon } from "./html.ts"
import {
  type Account,
  type ParsedWorkflowRun,
  AccountSchema,
  AuthorizationEvent,
  InstallationEvent,
  InstallationRepositoriesEvent,
  parseJson,
  parseWorkflowRun,
  pingMessage,
  verify,
} from "./lib.ts"
import { llmsTxt, robotsTxt, sitemapXml } from "./seo.ts"
import {
  type Session,
  SESSION_SECONDS,
  clearCookie,
  cookieValue,
  readCookieSession,
  sameOrigin,
  sessionCookie,
} from "./session.ts"
import {
  type AccountEntry,
  type Flash,
  accountPage,
  errorPage,
  secretPage,
} from "./views/account.ts"
import { homePage } from "./views/home.ts"

const SponsorshipEvent = z.object({
  action: z.string(),
  sponsorship: z.object({ sponsor: AccountSchema }),
})

const STATE_COOKIE = "lookout_oauth_state"
const TEXT = "text/plain; charset=utf-8"
const XML = "application/xml; charset=utf-8"
const DOCUMENT_CACHE = "public, max-age=3600"
const IMAGE_CACHE = `${DOCUMENT_CACHE}, stale-while-revalidate=604800`

export interface Env {
  INSTALLATIONS: DurableObjectNamespace<Installation>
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
  WEBHOOK_SECRET: string
  SPONSORS_WEBHOOK_SECRET: string
  SESSION_SECRET: string
}

function store(storage: DurableObjectTransaction | DurableObjectStorage): Store {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: (key) => storage.delete(key),
    list: (options) => storage.list(options),
    getAlarm: () => storage.getAlarm(),
    setAlarm: (at) => storage.setAlarm(at),
    deleteAlarm: () => storage.deleteAlarm(),
  }
}

function transactionalStore(storage: DurableObjectStorage): TransactionalStore {
  return {
    ...store(storage),
    transaction: (action) => storage.transaction((txn) => action(store(txn))),
  }
}

async function send(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<SendResult> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    return { status: response.status, body: (await response.text()).slice(0, 1000) }
  } catch (err) {
    const name = err instanceof Error ? err.name : ""
    return { error: name === "TimeoutError" ? "no answer within 10 seconds" : "could not connect" }
  }
}

function settings(env: Env): Settings {
  return {
    free: Number(env.FREE_COMPLETED_PER_WEEK),
    delaySeconds: Number(env.DELAY_SECONDS),
    maintainer: env.MAINTAINER,
  }
}

function user(env: Env, id: number): DurableObjectStub<User> {
  return env.USERS.get(env.USERS.idFromName(String(id)))
}

export class User extends DurableObject<Env> {
  private core = new UserCore(transactionalStore(this.ctx.storage), settings(this.env), {
    send,
    isSponsor: (account) =>
      this.env.SPONSORS.get(this.env.SPONSORS.idFromName("global")).isSponsor(account),
    refreshToken: (token) => refreshUserToken(this.env.CLIENT_ID, this.env.CLIENT_SECRET, token),
    repositoriesPage: listInstallationRepositoriesPage,
    unsubscribe: (id, account, version) =>
      installation(this.env, id).unsubscribe(account.id, version),
  })

  setEndpoint(account: Account, endpoint: string) {
    return this.core.setEndpoint(account, endpoint)
  }

  rotate(account: Account) {
    return this.core.rotate(account)
  }

  usage(account: Account) {
    return this.core.usage(account, Date.now())
  }

  overview() {
    return this.core.overview(Date.now())
  }

  signIn(account: Account, tokens: OAuthTokens, installations: StoredInstallation[]) {
    return this.core.signIn(account, tokens, installations, Date.now())
  }

  installations() {
    return this.core.installations()
  }

  activateSubscription(id: number, version: number, now: number) {
    return this.core.activateSubscription(id, version, now)
  }

  revokeInstallation(id: number, version: number) {
    return this.core.revokeInstallation(id, version)
  }

  installationChanged(...args: Parameters<UserCore["installationChanged"]>) {
    return this.core.installationChanged(...args)
  }

  revokeAuthorization() {
    return this.core.revokeAuthorization()
  }

  acceptFromInstallation(
    delivery: string,
    parsed: ParsedWorkflowRun,
    version: number,
    now: number,
  ) {
    return this.core.acceptFromInstallation(delivery, parsed, version, now)
  }

  retryNow() {
    return this.core.retryNow(Date.now())
  }

  ping() {
    return this.core.ping()
  }

  disconnect() {
    return this.core.disconnect(Date.now())
  }

  override alarm() {
    return this.core.drain(Date.now(), Date.now)
  }
}

export class Installation extends DurableObject<Env> {
  private core = new InstallationCore(
    transactionalStore(this.ctx.storage),
    Number(this.ctx.id.name),
    (id) => user(this.env, id),
  )

  subscribe(owner: Account, account: Account) {
    return this.core.subscribe(owner, account, Date.now())
  }

  unsubscribe(userId: number, version?: number) {
    return this.core.unsubscribe(userId, version)
  }

  isSubscribed(userId: number) {
    return this.core.isSubscribed(userId)
  }

  enqueueFanout(delivery: string, parsed: ParsedWorkflowRun) {
    return this.core.enqueueFanout(delivery, parsed, Date.now())
  }

  suspend() {
    return this.core.suspend(Date.now())
  }

  unsuspend() {
    return this.core.unsuspend(Date.now())
  }

  deleteInstallation() {
    return this.core.deleteInstallation(Date.now())
  }

  removeRepositories(repoIds: number[]) {
    return this.core.removeRepositories(repoIds, Date.now())
  }

  addRepositories(repoIds: number[]) {
    return this.core.addRepositories(repoIds, Date.now())
  }

  override alarm() {
    return this.core.drainFanout(Date.now())
  }
}

export class Sponsors extends DurableObject<Env> {
  private core(): SponsorsCore {
    return new SponsorsCore(store(this.ctx.storage), async (account) => {
      const jwt = await appJwt(this.env.APP_ID, this.env.APP_PRIVATE_KEY)
      const token = await installationToken(jwt, this.env.MAINTAINER)
      return isSponsoredBy(token, this.env.MAINTAINER, account.login)
    })
  }

  isSponsor(account: Account): Promise<boolean> {
    return this.core().isSponsor(account, Date.now())
  }

  record(account: Account, active: boolean): Promise<void> {
    return this.core().record(account, active)
  }
}

function installation(env: Env, id: number): DurableObjectStub<Installation> {
  return env.INSTALLATIONS.get(env.INSTALLATIONS.idFromName(String(id)))
}

async function githubWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.text()
  if (!(await verify(env.WEBHOOK_SECRET, body, request.headers.get("X-Hub-Signature-256")))) {
    return new Response("bad signature", { status: 401 })
  }
  const event = request.headers.get("X-GitHub-Event")
  if (event === "workflow_run") {
    const parsed = parseWorkflowRun(body)
    const delivery = request.headers.get("X-GitHub-Delivery")
    if (parsed && delivery)
      await installation(env, parsed.installation).enqueueFanout(delivery, parsed)
  } else if (event === "installation") {
    const payload = InstallationEvent.safeParse(parseJson(body))
    if (payload.success) {
      const {
        action,
        installation: { id },
      } = payload.data
      const stub = installation(env, id)
      if (action === "deleted") await stub.deleteInstallation()
      else if (action === "suspend") await stub.suspend()
      else await stub.unsuspend()
    }
  } else if (event === "installation_repositories") {
    const payload = InstallationRepositoriesEvent.safeParse(parseJson(body))
    if (payload.success) {
      const stub = installation(env, payload.data.installation.id)
      if (payload.data.action === "removed") {
        await stub.removeRepositories(payload.data.repositories_removed.map((repo) => repo.id))
      } else {
        await stub.addRepositories(payload.data.repositories_added.map((repo) => repo.id))
      }
    }
  } else if (event === "github_app_authorization") {
    const payload = AuthorizationEvent.safeParse(parseJson(body))
    if (payload.success) await user(env, payload.data.sender.id).revokeAuthorization()
  }
  return new Response(null, { status: 202 })
}

async function sponsorsWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.text()
  if (
    !(await verify(env.SPONSORS_WEBHOOK_SECRET, body, request.headers.get("X-Hub-Signature-256")))
  ) {
    return new Response("bad signature", { status: 401 })
  }
  const payload = SponsorshipEvent.safeParse(parseJson(body))
  if (payload.success) {
    const { sponsor } = payload.data.sponsorship
    await env.SPONSORS.get(env.SPONSORS.idFromName("global")).record(
      { id: sponsor.id, login: sponsor.login },
      payload.data.action !== "cancelled",
    )
  }
  return new Response(null, { status: 202 })
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, ...NOINDEX_HEADERS })
  for (const cookie of cookies) headers.append("Set-Cookie", cookie)
  return new Response(null, { status: 303, headers })
}

function signIn(env: Env): Response {
  const state = crypto.randomUUID()
  const url = new URL("https://github.com/login/oauth/authorize")
  url.searchParams.set("client_id", env.CLIENT_ID)
  url.searchParams.set("redirect_uri", `${env.PUBLIC_URL}/callback`)
  url.searchParams.set("state", state)
  return redirect(url.toString(), [
    `${STATE_COOKIE}=${state}; Path=/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  ])
}

async function callback(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams
  const code = params.get("code")
  const state = params.get("state")
  if (!code || !state || state !== cookieValue(request, STATE_COOKIE)) return redirect("/signin")
  let tokens: OAuthTokens
  try {
    tokens = await exchangeCode(env.CLIENT_ID, env.CLIENT_SECRET, code)
  } catch {
    return signInError("GitHub did not return a token. Try again.", 400)
  }
  let account: Account
  let installations: StoredInstallation[]
  try {
    ;[account, installations] = await Promise.all([
      getUser(tokens.accessToken),
      listUserInstallations(tokens.accessToken),
    ])
  } catch {
    return signInError("GitHub did not answer as expected. Try again.", 502)
  }
  await user(env, account.id).signIn(account, tokens, installations)
  return redirect("/account", [
    await sessionCookie(env.SESSION_SECRET, {
      login: account.login,
      userId: account.id,
      exp: Date.now() + SESSION_SECONDS * 1000,
    }),
    `${STATE_COOKIE}=; Path=/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  ])
}

function signInError(message: string, status: number): Response {
  return htmlResponse(
    errorPage(
      null,
      "Sign-in failed",
      message,
      html`<a class="btn dark" href="/signin">${icon("github")}Sign in with GitHub</a>`,
    ),
    status,
  )
}

const DONE = new Map<string, Flash>([
  ["endpoint", { tone: "ok", text: "The endpoint was saved." }],
  [
    "subscribed",
    { tone: "ok", text: "Subscribed. Runs from this installation will go to your daemon." },
  ],
  [
    "unsubscribed",
    { tone: "ok", text: "Unsubscribed. Waiting deliveries for this installation were cancelled." },
  ],
  ["retry", { tone: "ok", text: "Failed deliveries are being retried now." }],
  ["retry-none", { tone: "ok", text: "No delivery was waiting for a retry." }],
  [
    "disconnected",
    { tone: "ok", text: "Your daemon was disconnected and its subscriptions were removed." },
  ],
])

async function accountView(env: Env, session: Session, flash: Flash | null): Promise<Response> {
  const stub = user(env, session.userId)
  const entries = await stub.installations()
  const [usage, overview, rows] = await Promise.all([
    stub.usage(ownerOf(session)),
    stub.overview(),
    Promise.all(
      entries.map(async (entry): Promise<AccountEntry> => ({
        installation: entry,
        ...(await installation(env, entry.id).isSubscribed(session.userId)),
      })),
    ),
  ])
  return htmlResponse(accountPage(session.login, usage, overview, rows, flash), 200, {
    "Cache-Control": "no-store",
  })
}

function ownerOf(session: Session): Account {
  return { id: session.userId, login: session.login }
}

function endpointOf(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && value.length <= 500 ? url.toString() : null
  } catch {
    return null
  }
}

async function accountAction(request: Request, env: Env, action: string): Promise<Response> {
  if (!sameOrigin(request, env.PUBLIC_URL))
    return new Response("cross-site request", { status: 403 })
  const session = await readCookieSession(request, env.SESSION_SECRET, Date.now())
  if (!session) {
    return htmlResponse(
      errorPage(
        null,
        "Your session expired",
        "Sign-ins last 8 hours. Sign in again to continue.",
        html`<a class="btn dark" href="/signin">${icon("github")}Sign in with GitHub</a>`,
      ),
      401,
    )
  }
  const form = await request.formData()
  const field = (name: string) => {
    const value = form.get(name)
    return typeof value === "string" ? value.trim() : ""
  }
  const owner = ownerOf(session)
  const stub = user(env, owner.id)
  switch (action) {
    case "endpoint": {
      const endpoint = endpointOf(field("endpoint"))
      if (!endpoint) {
        return htmlResponse(
          errorPage(
            session.login,
            "The endpoint must use https",
            "Enter the full HTTPS URL of your daemon, ending in /relay.",
            html`<a class="btn" href="/account">Back to my account</a>`,
          ),
          400,
        )
      }
      const { secret, created } = await stub.setEndpoint(owner, endpoint)
      if (!created) return redirect("/account?done=endpoint")
      return htmlResponse(secretPage(session.login, secret, endpoint, false), 200, {
        "Cache-Control": "no-store",
      })
    }
    case "test":
      return accountView(env, session, pingMessage(await stub.ping()))
    case "retry":
      return redirect(`/account?done=${(await stub.retryNow()) > 0 ? "retry" : "retry-none"}`)
    case "rotate": {
      const { secret, endpoint } = await stub.rotate(owner)
      return htmlResponse(secretPage(session.login, secret, endpoint, true), 200, {
        "Cache-Control": "no-store",
      })
    }
    case "disconnect":
      await stub.disconnect()
      return redirect("/account?done=disconnected")
    case "subscribe":
    case "unsubscribe": {
      const entries = await stub.installations()
      const chosen = entries.find((entry) => String(entry.id) === field("installation"))
      if (!chosen) {
        return htmlResponse(
          errorPage(
            session.login,
            "Installation unavailable",
            "Choose an installation your GitHub account can access. Sign in again if you just installed the App.",
            html`<a class="btn" href="/account">Back to my account</a>`,
          ),
          403,
        )
      }
      const selected = installation(env, chosen.id)
      if (action === "unsubscribe") {
        await selected.unsubscribe(owner.id)
        return redirect("/account?done=unsubscribed")
      }
      if ((await selected.subscribe(owner, chosen.account)) !== null)
        return redirect("/account?done=subscribed")
      return accountView(env, session, {
        tone: "attention",
        text: "To subscribe, save your daemon endpoint and check that the installation is active. Sign in again to update your GitHub access.",
      })
    }
    default:
      return new Response("not found", { status: 404 })
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname
    if (request.method === "POST") {
      if (path === "/github") return githubWebhook(request, env)
      if (path === "/sponsors") return sponsorsWebhook(request, env)
      if (path === "/signout") {
        if (!sameOrigin(request, env.PUBLIC_URL))
          return new Response("cross-site request", { status: 403 })
        return redirect("/", [clearCookie])
      }
      if (path.startsWith("/account/"))
        return accountAction(request, env, path.slice("/account/".length))
      return new Response("not found", { status: 404 })
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405 })
    }
    const publicUrl = env.PUBLIC_URL.replace(/\/+$/, "")
    const free = Number(env.FREE_COMPLETED_PER_WEEK)
    const delayMinutes = Math.round(Number(env.DELAY_SECONDS) / 60)
    if (path === "/style.css") return asset(STYLE, "text/css; charset=utf-8")
    if (path === "/app.js") return asset(SCRIPT, "text/javascript; charset=utf-8")
    if (path === "/robots.txt") return asset(robotsTxt(publicUrl), TEXT, DOCUMENT_CACHE)
    if (path === "/sitemap.xml") return asset(sitemapXml(publicUrl), XML, DOCUMENT_CACHE)
    if (path === "/llms.txt")
      return asset(llmsTxt(publicUrl, free, delayMinutes), TEXT, DOCUMENT_CACHE)
    if (path === "/favicon.svg") return asset(FAVICON, "image/svg+xml; charset=utf-8", IMAGE_CACHE)
    if (path === "/apple-touch-icon.png") return asset(appleTouchIcon, "image/png", IMAGE_CACHE)
    if (path === "/og/index.png") return asset(ogIndex, "image/png", IMAGE_CACHE)
    if (path === "/setup" || path === "/signin") return signIn(env)
    if (path === "/callback") return callback(request, env)
    const session = await readCookieSession(request, env.SESSION_SECRET, Date.now())
    if (path === "/") {
      return htmlResponse(
        homePage({ free, delayMinutes, login: session?.login ?? null, publicUrl }),
        200,
        {
          Link: `<${publicUrl}/sitemap.xml>; rel="sitemap"; type="application/xml", <${publicUrl}/llms.txt>; rel="describedby"; type="text/plain"`,
        },
      )
    }
    if (path === "/account") {
      if (!session) return signIn(env)
      return accountView(env, session, DONE.get(url.searchParams.get("done") ?? "") ?? null)
    }
    return htmlResponse(
      errorPage(
        session?.login ?? null,
        "Page not found",
        "There is nothing at this address.",
        html`<a class="btn" href="/">Go to the top page</a>
          <a class="btn primary" href="${INSTALL_URL}">${icon("github")}Install the GitHub App</a>`,
      ),
      404,
    )
  },
} satisfies ExportedHandler<Env>
