import { DurableObject } from "cloudflare:workers"
import * as z from "zod"
import { SCRIPT, STYLE } from "./assets.ts"
import {
  InstallationCore,
  type Overview,
  type SendResult,
  type Settings,
  SponsorsCore,
  type Store,
  type Usage,
  UserCore,
} from "./core.ts"
import { appJwt, installationToken, isSponsoredBy } from "./github.ts"
import { INSTALL_URL, asset, html, htmlResponse, icon } from "./html.ts"
import {
  type Account,
  type PingResult,
  type Plan,
  type RunRecord,
  parseWorkflowRun,
  pingMessage,
  verify,
} from "./lib.ts"
import {
  type Session,
  type SessionInstallation,
  SESSION_SECONDS,
  clearCookie,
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

const AccountSchema = z.object({ id: z.number(), login: z.string() })
const InstallationEvent = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }),
})
const SponsorshipEvent = z.object({
  action: z.string(),
  sponsorship: z.object({ sponsor: AccountSchema }),
})
const TokenResponse = z.object({ access_token: z.string() })
const UserResponse = z.object({ id: z.number(), login: z.string() })
const InstallationList = z.object({
  installations: z.array(
    z.object({ id: z.number(), account: AccountSchema, repository_selection: z.string() }),
  ),
})

const STATE_COOKIE = "lookout_oauth_state"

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

function store(storage: DurableObjectStorage): Store {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: (key) => storage.delete(key),
    list: (options) => storage.list(options),
    getAlarm: () => storage.getAlarm(),
    setAlarm: (at) => storage.setAlarm(at),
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

function user(env: Env, account: Account): DurableObjectStub<User> {
  return env.USERS.get(env.USERS.idFromName(String(account.id)))
}

export class User extends DurableObject<Env> {
  private core(): UserCore {
    return new UserCore(store(this.ctx.storage), settings(this.env), (account) =>
      this.env.SPONSORS.get(this.env.SPONSORS.idFromName("global")).isSponsor(account),
    )
  }

  ensureSecret(account: Account): Promise<{ secret: string; created: boolean }> {
    return this.core().ensureSecret(account)
  }

  rotate(account: Account): Promise<string> {
    return this.core().rotate(account)
  }

  secret(): Promise<string | null> {
    return this.core().secret()
  }

  decide(run: RunRecord, now: number): Promise<Plan & { noticeText: string | null }> {
    return this.core().decide(run, now)
  }

  usage(account: Account): Promise<Usage> {
    return this.core().usage(account, Date.now())
  }
}

export class Installation extends DurableObject<Env> {
  private core(): InstallationCore {
    return new InstallationCore(
      store(this.ctx.storage),
      (account) => {
        const stub = user(this.env, account)
        return { decide: (run, now) => stub.decide(run, now), secret: () => stub.secret() }
      },
      send,
    )
  }

  accept(delivery: string, run: RunRecord): Promise<boolean> {
    return this.core().accept(delivery, run, Date.now())
  }

  register(endpoint: string, owner: Account, account: Account): Promise<void> {
    return this.core().register(endpoint, owner, account, Date.now())
  }

  setEndpoint(endpoint: string): Promise<boolean> {
    return this.core().setEndpoint(endpoint)
  }

  retryNow(): Promise<number> {
    return this.core().retryNow(Date.now())
  }

  ping(): Promise<PingResult> {
    return this.core().ping()
  }

  overview(): Promise<Overview> {
    return this.core().overview()
  }

  unregister(): Promise<void> {
    return this.core().unregister()
  }

  override async alarm(): Promise<void> {
    await this.core().drain(Date.now())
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
  const delivery = request.headers.get("X-GitHub-Delivery") ?? crypto.randomUUID()
  if (event === "workflow_run") {
    const parsed = parseWorkflowRun(body)
    if (parsed) await installation(env, parsed.installation).accept(delivery, parsed.run)
  } else if (event === "installation") {
    const payload = InstallationEvent.safeParse(JSON.parse(body))
    if (payload.success && payload.data.action === "deleted") {
      await installation(env, payload.data.installation.id).unregister()
    }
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
  const payload = SponsorshipEvent.safeParse(JSON.parse(body))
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
  const headers = new Headers({ Location: location })
  for (const cookie of cookies) headers.append("Set-Cookie", cookie)
  return new Response(null, { status: 303, headers })
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=")
    if (key === name) return rest.join("=")
  }
  return null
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

const githubHeaders = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "gh-lookout-relay",
})

async function callback(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams
  const code = params.get("code")
  if (!code) return signIn(env)
  const fromInstall = params.has("setup_action")
  if (
    !fromInstall &&
    (!params.get("state") || params.get("state") !== readCookie(request, STATE_COOKIE))
  ) {
    return signIn(env)
  }
  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, code }),
  })
  const tokenResult = TokenResponse.safeParse(await tokenResponse.json())
  if (!tokenResult.success) {
    return htmlResponse(
      errorPage(
        null,
        "Sign-in failed",
        "GitHub did not return a token. Try again.",
        html`<a class="btn dark" href="/signin">${icon("github")}Sign in with GitHub</a>`,
      ),
      400,
    )
  }
  const token = tokenResult.data.access_token
  const [user, list] = await Promise.all([
    fetch("https://api.github.com/user", { headers: githubHeaders(token) }).then((r) => r.json()),
    fetch("https://api.github.com/user/installations?per_page=100", {
      headers: githubHeaders(token),
    }).then((r) => r.json()),
  ])
  const userResult = UserResponse.safeParse(user)
  const listResult = InstallationList.safeParse(list)
  if (!userResult.success || !listResult.success) {
    return htmlResponse(
      errorPage(
        null,
        "Sign-in failed",
        "GitHub did not answer as expected. Try again.",
        html`<a class="btn dark" href="/signin">${icon("github")}Sign in with GitHub</a>`,
      ),
      502,
    )
  }
  const session: Session = {
    login: userResult.data.login,
    userId: userResult.data.id,
    installations: listResult.data.installations.map((i) => ({
      id: i.id,
      account: { id: i.account.id, login: i.account.login },
      allRepositories: i.repository_selection === "all",
    })),
    exp: Date.now() + SESSION_SECONDS * 1000,
  }
  return redirect("/account", [
    await sessionCookie(env.SESSION_SECRET, session),
    `${STATE_COOKIE}=; Path=/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  ])
}

const DONE: Record<string, Flash> = {
  endpoint: { tone: "ok", text: "The endpoint was saved. The secret did not change." },
  registered: {
    tone: "ok",
    text: "Registered. Deliveries are signed with your existing relay secret, so the daemon needs no change.",
  },
  retry: { tone: "ok", text: "The waiting deliveries are being sent now." },
  "retry-none": { tone: "ok", text: "No delivery was waiting for a retry." },
  unregistered: {
    tone: "ok",
    text: "The installation was unregistered. The relay no longer forwards its runs.",
  },
}

async function accountView(
  env: Env,
  session: Session,
  flashFor: { installation: number | null; flash: Flash } | null,
): Promise<Response> {
  const owner = ownerOf(session)
  const [usage, entries] = await Promise.all([
    user(env, owner).usage(owner),
    Promise.all(
      session.installations.map(async (i): Promise<AccountEntry> => ({
        installation: i,
        overview: await installation(env, i.id).overview(),
        flash: flashFor && flashFor.installation === i.id ? flashFor.flash : null,
      })),
    ),
  ])
  const pageFlash = flashFor && flashFor.installation === null ? flashFor.flash : null
  return htmlResponse(accountPage(session.login, usage, entries, pageFlash))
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
  if (action === "rotate") {
    const secret = await user(env, owner).rotate(owner)
    return htmlResponse(secretPage(session.login, secret, null), 200, {
      "Cache-Control": "no-store",
    })
  }
  const chosen: SessionInstallation | undefined = session.installations.find(
    (i) => String(i.id) === field("installation"),
  )
  if (!chosen) {
    return htmlResponse(
      errorPage(
        session.login,
        "That installation is not yours",
        "You can manage only the installations your GitHub account can see. If you just installed the App, sign in again.",
        html`<a class="btn" href="/account">Back to my account</a>`,
      ),
      403,
    )
  }
  const stub = installation(env, chosen.id)
  switch (action) {
    case "register":
    case "endpoint": {
      const endpoint = endpointOf(field("endpoint"))
      if (!endpoint) {
        return htmlResponse(
          errorPage(
            session.login,
            "The endpoint must use https",
            "Enter the full https URL of your daemon, ending in /relay.",
            html`<a class="btn" href="/account">Back to my account</a>`,
          ),
          400,
        )
      }
      if (action === "endpoint" && (await stub.setEndpoint(endpoint))) {
        return redirect(`/account?i=${chosen.id}&done=endpoint`)
      }
      await stub.register(endpoint, owner, chosen.account)
      const { secret, created } = await user(env, owner).ensureSecret(owner)
      if (!created) return redirect(`/account?i=${chosen.id}&done=registered`)
      return htmlResponse(
        secretPage(session.login, secret, {
          installation: chosen.id,
          account: chosen.account.login,
          endpoint,
        }),
        200,
        { "Cache-Control": "no-store" },
      )
    }
    case "test":
      return accountView(env, session, {
        installation: chosen.id,
        flash: pingMessage(await stub.ping()),
      })
    case "retry":
      return redirect(
        `/account?i=${chosen.id}&done=${(await stub.retryNow()) > 0 ? "retry" : "retry-none"}`,
      )
    case "unregister":
      await stub.unregister()
      return redirect(`/account?i=${chosen.id}&done=unregistered`)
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
    if (path === "/style.css") return asset(STYLE, "text/css")
    if (path === "/app.js") return asset(SCRIPT, "text/javascript")
    if (path === "/setup" || path === "/signin") return signIn(env)
    if (path === "/callback") return callback(request, env)
    const session = await readCookieSession(request, env.SESSION_SECRET, Date.now())
    if (path === "/") {
      return htmlResponse(
        homePage({
          free: Number(env.FREE_COMPLETED_PER_WEEK),
          delayMinutes: Math.round(Number(env.DELAY_SECONDS) / 60),
          login: session?.login ?? null,
        }),
      )
    }
    if (path === "/account") {
      if (!session) return signIn(env)
      const id = Number(url.searchParams.get("i"))
      const done = DONE[url.searchParams.get("done") ?? ""]
      return accountView(
        env,
        session,
        done ? { installation: Number.isFinite(id) && id > 0 ? id : null, flash: done } : null,
      )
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
