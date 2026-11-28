import { DurableObject } from "cloudflare:workers"
import * as z from "zod"
import { InstallationCore, SponsorsCore, type Store } from "./core.ts"
import { type Account, type RunRecord, parseWorkflowRun, verify } from "./lib.ts"
import { appJwt, installationToken, isSponsoredBy, signSession, readSession } from "./github.ts"
import { page, escapeHtml } from "./html.ts"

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
const InstallationList = z.object({
  installations: z.array(z.object({ id: z.number(), account: AccountSchema })),
})
const Session = z.object({
  installations: z.array(z.object({ id: z.number(), account: AccountSchema })),
  exp: z.number(),
})

type UserInstallation = z.infer<typeof Session>["installations"][number]

function field(form: FormData, name: string): string {
  const value = form.get(name)
  return typeof value === "string" ? value : ""
}

export interface Env {
  INSTALLATIONS: DurableObjectNamespace<Installation>
  SPONSORS: DurableObjectNamespace<Sponsors>
  FREE_COMPLETED_PER_MONTH: string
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

async function post(url: string, body: string, signature: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Lookout-Signature-256": signature },
      body,
    })
    return response.ok
  } catch {
    return false
  }
}

export class Installation extends DurableObject<Env> {
  private core(): InstallationCore {
    return new InstallationCore(
      store(this.ctx.storage),
      {
        free: Number(this.env.FREE_COMPLETED_PER_MONTH),
        delaySeconds: Number(this.env.DELAY_SECONDS),
        maintainer: this.env.MAINTAINER,
      },
      (account) => this.env.SPONSORS.get(this.env.SPONSORS.idFromName("global")).isSponsor(account),
      post,
    )
  }

  accept(delivery: string, run: RunRecord, account: Account): Promise<boolean> {
    return this.core().accept(delivery, run, account, Date.now())
  }

  register(endpoint: string, account: Account): Promise<string> {
    return this.core().register(endpoint, account)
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
    if (parsed)
      await installation(env, parsed.installation).accept(delivery, parsed.run, parsed.account)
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

function authorizeUrl(env: Env): string {
  const url = new URL("https://github.com/login/oauth/authorize")
  url.searchParams.set("client_id", env.CLIENT_ID)
  url.searchParams.set("redirect_uri", `${env.PUBLIC_URL}/callback`)
  return url.toString()
}

async function callback(request: Request, env: Env): Promise<Response> {
  const code = new URL(request.url).searchParams.get("code")
  if (!code) return Response.redirect(authorizeUrl(env), 302)
  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, code }),
  })
  const tokenResult = TokenResponse.safeParse(await tokenResponse.json())
  const token = tokenResult.success ? tokenResult.data.access_token : null
  if (!token) return page("Sign-in failed", "<p>GitHub did not return a token. Try again.</p>", 400)
  const installationsResponse = await fetch(
    "https://api.github.com/user/installations?per_page=100",
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "gh-lookout-relay",
      },
    },
  )
  const list = InstallationList.safeParse(await installationsResponse.json())
  const installations: UserInstallation[] = (list.success ? list.data.installations : []).map(
    (i) => ({
      id: i.id,
      account: { id: i.account.id, login: i.account.login },
    }),
  )
  if (installations.length === 0) {
    return page(
      "No installation",
      "<p>Install the gh-lookout GitHub App first, then come back here.</p>",
      400,
    )
  }
  const session = await signSession(env.SESSION_SECRET, {
    installations,
    exp: Date.now() + 3600 * 1000,
  })
  const options = installations
    .map((i) => `<option value="${i.id}">${escapeHtml(i.account.login)}</option>`)
    .join("")
  return page(
    "Register your daemon",
    `<form method="post" action="/register">
      <input type="hidden" name="session" value="${escapeHtml(session)}">
      <label>Installation <select name="installation">${options}</select></label>
      <label>Daemon endpoint <input name="endpoint" type="url" required placeholder="https://example.ts.net:10000/relay"></label>
      <button type="submit">Register</button>
    </form>`,
  )
}

async function register(request: Request, env: Env): Promise<Response> {
  const form = await request.formData()
  const session = await readSession(env.SESSION_SECRET, field(form, "session"), Session)
  if (!session || session.exp < Date.now())
    return page("Session expired", "<p>Sign in again.</p>", 401)
  const chosen = session.installations.find((i) => String(i.id) === field(form, "installation"))
  const endpoint = field(form, "endpoint")
  if (!chosen) return page("Not allowed", "<p>That installation is not yours.</p>", 403)
  if (!endpoint.startsWith("https://"))
    return page("Bad endpoint", "<p>The endpoint must use https.</p>", 400)
  const secret = await installation(env, chosen.id).register(endpoint, chosen.account)
  return page(
    "Registered",
    `<p>Deliveries for <b>${escapeHtml(chosen.account.login)}</b> go to <code>${escapeHtml(endpoint)}</code>.</p>
     <p>Save this secret now; it is shown only once. Put it in a file and point the daemon at it:</p>
     <pre>${escapeHtml(secret)}</pre>
     <pre>[relay]\nsecret_file = "/path/to/relay-secret"</pre>`,
  )
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === "POST" && url.pathname === "/github") return githubWebhook(request, env)
    if (request.method === "POST" && url.pathname === "/sponsors")
      return sponsorsWebhook(request, env)
    if (request.method === "GET" && url.pathname === "/callback") return callback(request, env)
    if (request.method === "GET" && url.pathname === "/setup")
      return Response.redirect(authorizeUrl(env), 302)
    if (request.method === "POST" && url.pathname === "/register") return register(request, env)
    if (request.method === "GET" && url.pathname === "/") {
      return page(
        "gh-lookout relay",
        `<p>Receives GitHub Actions <code>workflow_run</code> webhooks and forwards them to your
         <a href="https://github.com/conao3/gh-lookout">gh-lookout</a> daemon.</p>
         <p><a href="/setup">Register a daemon</a></p>`,
      )
    }
    return new Response("not found", { status: 404 })
  },
} satisfies ExportedHandler<Env>
