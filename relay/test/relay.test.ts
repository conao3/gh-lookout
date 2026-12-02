import { afterEach, describe, expect, test, vi } from "vite-plus/test"
import * as z from "zod"
import {
  InstallationCore,
  RECORD_LIMIT,
  type Send,
  type SendResult,
  SponsorsCore,
  type TransactionalStore,
  UserCore,
} from "../src/core.ts"
import {
  weekOf,
  parseWorkflowRun,
  plan,
  queueKey,
  retryAfter,
  sign,
  verify,
  type Account,
  type RunRecord,
  type ParsedWorkflowRun,
} from "../src/lib.ts"
import {
  type OAuthTokens,
  type RepositoryPage,
  GitHubError,
  appJwt,
  getWorkflowRepository,
  exchangeCode,
  listInstallationRepositoriesPage,
  listUserInstallations,
  readSession,
  refreshUserToken,
  signSession,
} from "../src/github.ts"
import worker, { type Env, Installation, User } from "../src/index.ts"
import { escapeHtml, html } from "../src/html.ts"
import { clearCookie, readCookieSession, sameOrigin, sessionCookie } from "../src/session.ts"
import { accountPage, secretPage, utcTime, weekEnds } from "../src/views/account.ts"
import { homePage } from "../src/views/home.ts"

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: DurableObjectState,
      public env: Env,
    ) {}
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
})

class MemoryStore implements TransactionalStore {
  private tail = Promise.resolve()
  async transaction<T>(action: (store: MemoryStore) => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      const data = structuredClone(this.data)
      const alarm = this.alarm
      try {
        return await action(this)
      } catch (error) {
        this.data = data
        this.alarm = alarm
        throw error
      }
    })
    this.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  data = new Map<string, unknown>()
  alarm: number | null = null
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value))
  }
  async delete(key: string) {
    return this.data.delete(key)
  }
  async list<T>(options: { prefix: string; reverse?: boolean; limit?: number }) {
    const entries = [...this.data.entries()]
      .filter(([k]) => k.startsWith(options.prefix))
      .toSorted(([a], [b]) => a.localeCompare(b))
    if (options.reverse) entries.reverse()
    return new Map(structuredClone(entries.slice(0, options.limit))) as Map<string, T>
  }
  async getAlarm() {
    return this.alarm
  }
  async setAlarm(at: number) {
    this.alarm = at
  }
  async deleteAlarm() {
    this.alarm = null
  }
}

const run = (status: string, id = 1): RunRecord => ({
  repo: "octo/repo",
  run_id: id,
  run_attempt: 1,
  head_sha: "0123456789abcdef",
  head_branch: "main",
  workflow: "CI",
  event: "push",
  status,
  conclusion: status === "completed" ? "success" : null,
  html_url: `https://github.com/octo/repo/actions/runs/${id}`,
  updated_at: 1,
})

const account = { id: 7, login: "octo" }

const decode = (s: string) =>
  Uint8Array.from(
    atob(s.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((s.length + 3) % 4)),
    (c) => c.charCodeAt(0),
  )

describe("signatures", () => {
  test("match GitHub's example", async () => {
    const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
    expect(await sign("It's a Secret to Everybody", "Hello, World!")).toBe(header)
    expect(await verify("It's a Secret to Everybody", "Hello, World!", header)).toBe(true)
    expect(await verify("other", "Hello, World!", header)).toBe(false)
    expect(await verify("It's a Secret to Everybody", "Hello, World!", null)).toBe(false)
  })

  test("sessions reject a changed body", async () => {
    const schema = z.object({ installations: z.array(z.number()) })
    const token = await signSession("s", { installations: [1] })
    expect(await readSession("s", token, schema)).toEqual({ installations: [1] })
    expect(await readSession("t", token, schema)).toBeNull()
    expect(await readSession("s", `x${token}`, schema)).toBeNull()
    expect(
      await readSession("s", await signSession("s", { installations: "x" }), schema),
    ).toBeNull()
  })

  test("app JWTs are RS256 with the app id as issuer", async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )
    if (!("privateKey" in pair)) throw new Error("expected a key pair")
    const exported = await crypto.subtle.exportKey("pkcs8", pair.privateKey)
    if (!(exported instanceof ArrayBuffer)) throw new Error("expected DER bytes")
    const der = new Uint8Array(exported)
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`
    const jwt = await appJwt("42", pem, 1_000_000_000_000)
    const [header, claims, signature] = jwt.split(".")
    expect(JSON.parse(new TextDecoder().decode(decode(claims!)))).toEqual({
      iat: 999_999_940,
      exp: 1_000_000_480,
      iss: "42",
    })
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      pair.publicKey,
      decode(signature!),
      new TextEncoder().encode(`${header}.${claims}`),
    )
    expect(ok).toBe(true)
  })
})

describe("parsing and planning", () => {
  test("keeps the fields the daemon reads", () => {
    const parsed = parseWorkflowRun(
      JSON.stringify({
        action: "completed",
        workflow_run: {
          id: 9,
          run_attempt: 2,
          name: "CI",
          head_sha: "abc",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "failure",
          html_url: "https://x/9",
          updated_at: "2026-11-27T20:24:54Z",
          display_title: "dropped",
        },
        repository: {
          id: 81,
          private: true,
          full_name: "octo/repo",
          owner: { id: 7, login: "octo" },
        },
        installation: { id: 3 },
      }),
    )
    expect(parsed).toEqual({
      installation: 3,
      repoId: 81,
      isPrivate: true,
      account: { id: 7, login: "octo" },
      run: {
        repo: "octo/repo",
        run_id: 9,
        run_attempt: 2,
        head_sha: "abc",
        head_branch: "main",
        workflow: "CI",
        event: "push",
        status: "completed",
        conclusion: "failure",
        html_url: "https://x/9",
        updated_at: 1795811094,
      },
    })
  })

  test("only completed runs count, and the delay starts after the free quota", () => {
    const base = { sponsor: false, free: 2, delaySeconds: 600, noticed: false, now: 1000 }
    expect(plan({ ...base, run: run("requested"), countBefore: 2 })).toEqual({
      count: 2,
      dueAt: 1000,
      delayed: false,
      notice: false,
    })
    expect(plan({ ...base, run: run("completed"), countBefore: 1 })).toEqual({
      count: 2,
      dueAt: 1000,
      delayed: false,
      notice: false,
    })
    expect(plan({ ...base, run: run("completed"), countBefore: 2 })).toEqual({
      count: 3,
      dueAt: 601000,
      delayed: true,
      notice: true,
    })
    expect(plan({ ...base, run: run("completed"), countBefore: 3, noticed: true }).notice).toBe(
      false,
    )
    expect(plan({ ...base, run: run("completed"), countBefore: 100, sponsor: true }).delayed).toBe(
      false,
    )
  })

  test("retries back off and stop after three days", () => {
    expect(retryAfter(1, 0, 1)).toBe(60)
    expect(retryAfter(2, 0, 1)).toBe(300)
    expect(retryAfter(9, 0, 1)).toBe(1800)
    expect(retryAfter(1, 0, 3 * 24 * 3600 * 1000 + 1)).toBeNull()
  })

  test("queue keys sort by due time and weeks start on Monday in UTC", () => {
    expect(queueKey(9, 1, "a") < queueKey(10, 1, "a")).toBe(true)
    expect(weekOf(Date.UTC(2026, 10, 29, 23, 59))).toBe("2026-11-23")
    expect(weekOf(Date.UTC(2026, 10, 30, 0, 0))).toBe("2026-11-30")
    expect(weekOf(Date.UTC(2027, 0, 1, 12, 0))).toBe("2026-12-28")
  })
})

describe("sponsors", () => {
  test("webhook records win over the cached check, which lasts a day", async () => {
    let calls = 0
    const core = new SponsorsCore(new MemoryStore(), async () => {
      calls++
      return true
    })
    expect(await core.isSponsor(account, 0)).toBe(true)
    expect(await core.isSponsor(account, 1000)).toBe(true)
    expect(calls).toBe(1)
    await core.record(account, false)
    expect(await core.isSponsor(account, 2000)).toBe(false)
  })
})

const withCookie = (value: string) =>
  new Request("https://lookout.test/account", { headers: { Cookie: `other=1; ${value}` } })

const originPost = (origin: string | null) =>
  new Request("https://lookout.test/account/test", {
    method: "POST",
    headers: origin ? { Origin: origin } : {},
  })

describe("sessions", () => {
  const session = {
    login: "octo",
    userId: 7,
    exp: 10_000,
  }
  test("a signed cookie round-trips until it expires", async () => {
    const set = await sessionCookie("s", session)
    expect(set).toContain("HttpOnly; Secure; SameSite=Lax")
    const value = set.split(";")[0] ?? ""
    expect(await readCookieSession(withCookie(value), "s", 9_999)).toEqual(session)
    expect(await readCookieSession(withCookie(value), "s", 10_000)).toBeNull()
    expect(await readCookieSession(withCookie(value), "t", 0)).toBeNull()
    expect(clearCookie).toContain("Max-Age=0")
  })

  test("legacy cookie fields are tolerated and stripped", async () => {
    const token = await signSession("s", {
      ...session,
      installations: [{ id: 3, account, allRepositories: true }],
    })
    expect(await readCookieSession(withCookie(`lookout_session=${token}`), "s", 0)).toEqual(session)
  })

  test("only same-origin posts are accepted", () => {
    expect(sameOrigin(originPost("https://lookout.test"), "https://lookout.test")).toBe(true)
    expect(sameOrigin(originPost("https://evil.test"), "https://lookout.test")).toBe(false)
    expect(sameOrigin(originPost(null), "https://lookout.test")).toBe(false)
  })
})

describe("pages", () => {
  test("values are escaped and markup is kept", () => {
    expect(html`<b>${"<x>"}</b>${html`<i>ok</i>`}`.value).toBe("<b>&lt;x&gt;</b><i>ok</i>")
    expect(escapeHtml(`"'&`)).toBe("&quot;&#39;&amp;")
  })

  test("times are UTC", () => {
    expect(utcTime(Date.UTC(2026, 10, 28, 5, 25, 52))).toBe("Nov 28 05:25:52")
    expect(weekEnds("2026-11-23")).toBe("Mon Nov 30")
    expect(weekEnds("2026-12-28")).toBe("Mon Jan 4")
  })

  test("the top page shows the quota and the install link", () => {
    const page = homePage({ free: 500, delayMinutes: 10, login: null }).value
    expect(page).toContain("Free for 500 completed runs per account each week")
    expect(page).toContain("https://github.com/apps/gh-lookout/installations/new")
    expect(page).toContain('id="pricing"')
    expect(page).toContain("Agents waiting for CI use up your GitHub API limit.")
    expect(page.indexOf('id="how-it-works"')).toBeLessThan(page.indexOf('id="set-up"'))
    expect(page).not.toContain("style=")
  })

  test("the secret page offers a copy button and a test delivery without an installation", () => {
    const page = secretPage("octo", "abc", "https://a.test/relay", false).value
    expect(page).toContain('data-copy="secret"')
    expect(page).toContain('action="/account/test"')
    expect(page).toContain("Your daemon endpoint was saved as https://a.test/relay.")
  })
})

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const DAY = 86_400_000
const START = 1_800_000_000_000
const settings = { free: 1, delaySeconds: 600, maintainer: "conao3" }
const owner = { id: 9, login: "octo-org" }
const second = { id: 8, login: "hub" }
const listed = (id: number, accountOwner = owner) => ({
  id,
  account: accountOwner,
  allRepositories: true,
})
const tokens: OAuthTokens = {
  accessToken: "token",
  refreshToken: "refresh",
  accessExpiresAt: null,
  refreshExpiresAt: null,
}

const parsed = (
  installation = 3,
  repoId = 81,
  isPrivate = false,
  accountOwner = owner,
): ParsedWorkflowRun => ({
  installation,
  repoId,
  isPrivate,
  account: accountOwner,
  run: run("completed"),
})

const repositories = (ids: number[], nextPage: number | null = null): RepositoryPage => ({
  repositories: ids.map((id) => ({ id })),
  nextPage,
  totalCount: ids.length,
})

const ok = async (): Promise<SendResult> => ({ status: 202, body: "" })

function setup(
  options: {
    send?: Send
    page?: ConstructorParameters<typeof UserCore>[2]["repositoriesPage"]
    refresh?: ConstructorParameters<typeof UserCore>[2]["refreshToken"]
    legacy?: ConstructorParameters<typeof UserCore>[2]["legacyRepository"]
  } = {},
) {
  const users = new Map<number, { core: UserCore; store: MemoryStore }>()
  const installations = new Map<number, { core: InstallationCore; store: MemoryStore }>()
  const userOf = (id: number) => {
    let entry = users.get(id)
    if (!entry) {
      const store = new MemoryStore()
      const core = new UserCore(store, settings, {
        send: options.send ?? ok,
        isSponsor: async () => false,
        refreshToken: options.refresh ?? (async () => tokens),
        repositoriesPage: options.page ?? (async () => repositories([81])),
        legacyRepository:
          options.legacy ??
          (async (_run, token) => (token ? { repoId: 81, isPrivate: true } : null)),
        unsubscribe: (installationId, subscriber, version) =>
          install(installationId).core.unsubscribe(subscriber.id, START, version),
      })
      entry = { core, store }
      users.set(id, entry)
    }
    return entry
  }
  const install = (id: number) => {
    let entry = installations.get(id)
    if (!entry) {
      const store = new MemoryStore()
      entry = { store, core: new InstallationCore(store, id, (userId) => userOf(userId).core) }
      installations.set(id, entry)
    }
    return entry
  }
  const subscribe = async (user: Account, ids = [listed(3)], credentials = tokens) => {
    const { core } = userOf(user.id)
    const { secret } = await core.setEndpoint(user, `https://${user.login}.test/relay`, START)
    await core.signIn(user, credentials, ids, START)
    for (const entry of ids)
      expect(await install(entry.id).core.subscribe(user, entry.account, START)).not.toBeNull()
    return secret
  }
  return { userOf, install, subscribe }
}

describe("fan-out and delivery", () => {
  test("free quota is per user, shared across installations, and retries and signatures are isolated", async () => {
    const posts: { url: string; body: string; signature: string }[] = []
    let firstUp = false
    const { userOf, install, subscribe } = setup({
      send: async (url, body, headers) => {
        posts.push({ url, body, signature: headers["X-Lookout-Signature-256"]! })
        return { status: url.includes("octo.test") && !firstUp ? 503 : 202, body: "" }
      },
    })
    const a = await subscribe(account, [listed(3), listed(4)])
    const b = await subscribe(second)
    const first = userOf(account.id).core
    const other = userOf(second.id).core
    const inst = install(3).core
    await inst.enqueueFanout("delivery", parsed(), START)
    await inst.drainFanout(START)
    await Promise.all([first.drain(START), other.drain(START)])
    expect(posts).toHaveLength(2)
    for (const [login, secret] of [
      [account.login, a],
      [second.login, b],
    ] as const) {
      const post = posts.find(({ url }) => url.includes(login))!
      expect(await verify(secret, post.body, post.signature)).toBe(true)
      expect(JSON.parse(post.body)).toEqual({
        delivery: "delivery",
        run: parsed().run,
        delayed: false,
        notice: null,
      })
    }
    expect((await first.overview(START)).queue).toMatchObject({ size: 1, failing: true })
    expect((await other.overview(START)).queue).toMatchObject({ size: 0, failing: false })
    expect(await inst.enqueueFanout("delivery", parsed(), START + 1)).toBe(false)
    expect(await install(4).core.enqueueFanout("delivery", parsed(4), START + 1)).toBe(true)
    await install(4).core.drainFanout(START + 1)
    expect(await first.usage(account, START)).toMatchObject({ count: 2, delayed: true })
    expect(await other.usage(second, START)).toMatchObject({ count: 1, delayed: false })
    firstUp = true
    expect(await first.retryNow(START + 2)).toBe(1)
    await first.drain(START + 2)
    expect(posts).toHaveLength(3)
    await first.drain(START + 600_001)
    expect(JSON.parse(posts[3]!.body)).toMatchObject({
      delayed: true,
      notice: expect.stringContaining("your account passed"),
    })
  })

  test("recipients are fixed at receipt and old snapshots cannot target later subscriptions", async () => {
    const { subscribe, install, userOf } = setup()
    await subscribe(account)
    const { core, store } = install(3)
    await core.enqueueFanout("frozen", parsed(), START)
    expect((await store.list({ prefix: "f:" })).size).toBe(1)
    await subscribe(second)
    await core.drainFanout(START)
    expect((await userOf(account.id).core.overview(START)).queue.size).toBe(1)
    expect((await userOf(second.id).core.overview(START)).queue.size).toBe(0)
    await core.enqueueFanout("old-version", parsed(), START + 1)
    await core.unsubscribe(second.id, START + 1)
    await core.subscribe(second, owner, START + 1)
    await core.drainFanout(START + 1)
    expect((await userOf(second.id).core.overview(START + 1)).queue.size).toBe(0)
  })

  test("fan-out processes ten recipients per alarm and backs off only failures", async () => {
    const { subscribe, install, userOf } = setup()
    const users = Array.from({ length: 11 }, (_, i) => ({ id: i + 30, login: `user-${i}` }))
    for (const user of users) await subscribe(user)
    const failure = vi
      .spyOn(userOf(30).core, "acceptFromInstallation")
      .mockRejectedValueOnce(new Error("temporary"))
    const { core, store } = install(3)
    await core.enqueueFanout("batch", parsed(), START)
    await core.drainFanout(START)
    expect(failure).toHaveBeenCalledTimes(1)
    expect(store.alarm).toBe(START)
    expect((await userOf(40).core.overview(START)).queue.size).toBe(0)
    await core.drainFanout(START)
    expect(store.alarm).toBe(START + 60_000)
    expect((await userOf(40).core.overview(START)).queue.size).toBe(1)
    await core.drainFanout(START + 60_000)
    expect(failure).toHaveBeenCalledTimes(2)
    expect((await store.list({ prefix: "f:" })).size).toBe(0)
  })

  test("keeps a queue item through an outbound POST and rearms from concurrent earlier work", async () => {
    const entered = deferred<void>()
    const release = deferred<SendResult>()
    let calls = 0
    const { subscribe, install, userOf } = setup({
      send: async () => {
        if (++calls > 1) return { status: 202, body: "" }
        entered.resolve()
        return release.promise
      },
    })
    await subscribe(account, [listed(3), listed(4)])
    const { core, store } = userOf(account.id)
    const version = (await install(3).core.isSubscribed(account.id, START)).version!
    const otherVersion = (await install(4).core.isSubscribed(account.id, START)).version!
    const immediate = { ...parsed(4), run: run("in_progress") }
    await core.acceptFromInstallation(
      "block",
      { ...parsed(), run: run("in_progress") },
      version,
      START,
    )
    const draining = core.drain(START)
    await entered.promise
    expect(await store.get(queueKey(START, 3, "block"))).toBeDefined()
    await core.acceptFromInstallation("early", immediate, otherVersion, START + 1)
    release.resolve({ status: 503, body: "" })
    await draining
    expect(store.alarm).toBe(START + 1)
    expect(await store.get(queueKey(START + 60_000, 3, "block"))).toMatchObject({ attempts: 1 })
  })

  test("concurrent duplicate delivery RPCs are charged once and expire after seven days", async () => {
    const { subscribe, install, userOf } = setup()
    await subscribe(account)
    const { core, store } = userOf(account.id)
    const version = (await install(3).core.isSubscribed(account.id, START)).version!
    await Promise.all([
      core.acceptFromInstallation("same", parsed(), version, START),
      core.acceptFromInstallation("same", parsed(), version, START),
    ])
    expect((await core.usage(account, START)).count).toBe(1)
    expect((await store.list({ prefix: "q:" })).size).toBe(1)
    await core.drain(START + 7 * DAY)
    expect(await store.get("seen:3:same")).toBeUndefined()
    expect(await store.get(queueKey(START, 3, "same"))).toBeUndefined()
  })
})

describe("private repository access", () => {
  test("authorized at enqueue and send, and fresh misses stay uncharged and invisible", async () => {
    const send = vi.fn(ok)
    const { userOf, install, subscribe } = setup({ send })
    await subscribe(account)
    const { core, store } = userOf(account.id)
    await core.drain(START)
    const version = (await install(3).core.isSubscribed(account.id, START)).version!
    await core.acceptFromInstallation("denied", parsed(3, 999, true), version, START + 1)
    expect((await store.list({ prefix: "q:" })).size).toBe(0)
    await core.acceptFromInstallation("allowed", parsed(3, 81, true), version, START + 1)
    expect((await core.overview(START + 1)).records.map((record) => record.delivery)).toEqual([
      "allowed",
    ])
    const access = await store.get<object>("access:3")
    await store.put("access:3", { ...access, repoIds: [] })
    expect((await core.overview(START + 2)).records).toEqual([])
    await core.drain(START + 2)
    expect(send).not.toHaveBeenCalled()
    expect((await core.usage(account, START)).count).toBe(1)
    expect((await store.list({ prefix: "q:" })).size).toBe(0)
  })

  test("only the personal owner bypasses repository checks and added/removed repos update permission state", async () => {
    const { userOf, install, subscribe } = setup({ page: async () => repositories([]) })
    await subscribe(account, [listed(3, account)])
    await subscribe(second, [listed(3, account)])
    const inst = install(3).core
    await userOf(second.id).core.drain(START)
    await inst.enqueueFanout("private", parsed(3, 81, true, account), START + 1)
    await inst.drainFanout(START + 1)
    expect((await userOf(account.id).core.overview(START + 1)).records).toHaveLength(1)
    expect((await userOf(second.id).core.overview(START + 1)).records).toHaveLength(0)
    await inst.removeRepositories([81], START + 2)
    expect((await userOf(account.id).core.overview(START + 2)).records).toHaveLength(0)
    expect(await inst.enqueueFanout("removed", parsed(3, 81, true, account), START + 2)).toBe(false)
    await inst.addRepositories([81], START + 3)
    expect(await inst.enqueueFanout("added", parsed(3, 81, true, account), START + 3)).toBe(true)
  })

  test("publishes only the final page and verifies permissions again after expiration", async () => {
    const page = vi.fn(async (_token: string, _id: number, n: number) =>
      repositories(
        Array.from({ length: 100 }, (_, i) => n * 100 + i),
        n < 12 ? n + 1 : null,
      ),
    )
    const send = vi.fn(ok)
    const { userOf, install, subscribe } = setup({ page, send })
    await subscribe(account)
    const { core, store } = userOf(account.id)
    const version = (await install(3).core.isSubscribed(account.id, START)).version!
    await core.acceptFromInstallation("private", parsed(3, 1201, true), version, START)
    await core.drain(START)
    expect(page).toHaveBeenCalledTimes(10)
    expect(await store.get("access:3")).toBeUndefined()
    expect(await store.get("sync:3")).toMatchObject({ page: 11 })
    expect((await core.usage(account, START)).count).toBe(0)
    expect(send).not.toHaveBeenCalled()
    await core.drain(START + 1)
    expect(page).toHaveBeenCalledTimes(12)
    expect(await store.get("sync:3")).toBeUndefined()
    expect(await store.get("access:3")).toMatchObject({ repoIds: expect.arrayContaining([1201]) })
    expect(send).toHaveBeenCalledTimes(1)
    expect((await core.overview(START + 1)).records).toHaveLength(1)
    expect((await core.overview(START + DAY + 1)).records).toHaveLength(0)
    expect(await store.get("sync:3")).toMatchObject({ page: 1 })
  })

  test("a permission change discards an in-flight snapshot and queued private work", async () => {
    const pendingPage = deferred<RepositoryPage>()
    const entered = deferred<void>()
    const send = vi.fn(ok)
    const { userOf, install, subscribe } = setup({
      page: async () => {
        entered.resolve()
        return pendingPage.promise
      },
      send,
    })
    await subscribe(account)
    const { core, store } = userOf(account.id)
    const inst = install(3).core
    await inst.enqueueFanout("private", parsed(3, 81, true), START)
    await inst.drainFanout(START)
    const draining = core.drain(START)
    await entered.promise
    await inst.removeRepositories([81], START + 1)
    pendingPage.resolve(repositories([81]))
    await draining
    expect(await store.get("access:3")).toBeUndefined()
    expect(await store.get("sync:3")).toMatchObject({ page: 1 })
    expect((await store.list({ prefix: "q:" })).size).toBe(0)
    expect(send).not.toHaveBeenCalled()
  })
})

describe("GitHub OAuth and API", () => {
  test("legacy repository identity comes from the exact workflow run", async () => {
    const payload = { id: 1, head_sha: "0123456789abcdef", repository: { id: 81, private: false } }
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(payload))
      .mockResolvedValueOnce(Response.json({ ...payload, head_sha: "other" }))
      .mockResolvedValueOnce(Response.json({ ...payload, repository: { id: 90, private: true } }))
    vi.stubGlobal("fetch", fetcher)
    expect(await getWorkflowRepository(run("completed"), null, START)).toEqual({
      repoId: 81,
      isPrivate: false,
    })
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      "https://api.github.com/repos/octo/repo/actions/runs/1",
    )
    expect(await getWorkflowRepository(run("completed"), "token", START)).toBeNull()
    expect(await getWorkflowRepository(run("completed"), null, START)).toBeNull()
  })

  test("token exchanges persist both expiries and distinguish invalid refresh tokens", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          access_token: "a",
          refresh_token: "r",
          expires_in: 8,
          refresh_token_expires_in: 200,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          access_token: "b",
          refresh_token: "s",
          expires_in: 8,
          refresh_token_expires_in: 200,
        }),
      )
      .mockResolvedValueOnce(Response.json({ error: "bad_refresh_token" }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    vi.stubGlobal("fetch", fetcher)
    expect(await exchangeCode("client", "secret", "code", 1)).toEqual({
      accessToken: "a",
      refreshToken: "r",
      accessExpiresAt: 8001,
      refreshExpiresAt: 200001,
    })
    expect(await refreshUserToken("client", "secret", "r", 5)).toMatchObject({
      accessToken: "b",
      refreshToken: "s",
      accessExpiresAt: 8005,
      refreshExpiresAt: 200005,
    })
    expect(JSON.parse(fetcher.mock.calls[1]?.[1].body)).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "r",
    })
    await expect(refreshUserToken("client", "secret", "expired")).rejects.toMatchObject({
      kind: "auth",
    })
    await expect(refreshUserToken("client", "secret", "s")).rejects.toMatchObject({
      kind: "transient",
    })
  })

  test("follows installation pagination and interprets repo pagination and both rate-limit responses", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { installations: [{ id: 3, account, repository_selection: "all" }] },
          {
            headers: {
              Link: '<https://api.github.com/user/installations?per_page=100&page=2>; rel="next"',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({ installations: [{ id: 4, account, repository_selection: "selected" }] }),
      )
      .mockResolvedValueOnce(
        Response.json(
          { total_count: 122, repositories: [{ id: 81 }] },
          {
            headers: {
              Link: '<https://api.github.com/user/installations/3/repositories?page=2>; rel="next"',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 403,
          headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "50" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "30" } }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    vi.stubGlobal("fetch", fetcher)
    expect(await listUserInstallations("a")).toEqual([
      listed(3, account),
      { ...listed(4, account), allRepositories: false },
    ])
    expect(String(fetcher.mock.calls[1]?.[0])).toContain("page=2")
    expect(await listInstallationRepositoriesPage("a", 3, 1, 1000)).toEqual({
      repositories: [{ id: 81 }],
      totalCount: 122,
      nextPage: 2,
    })
    await expect(listInstallationRepositoriesPage("a", 3, 2, 1000)).rejects.toMatchObject({
      kind: "rate",
      retryAfterAt: 50_000,
    })
    await expect(listInstallationRepositoriesPage("a", 3, 2, 1000)).rejects.toMatchObject({
      kind: "rate",
      retryAfterAt: 31_000,
    })
    await expect(listInstallationRepositoriesPage("a", 3, 2, 1000)).rejects.toMatchObject({
      kind: "auth",
      status: 401,
    })
    await expect(listInstallationRepositoriesPage("a", 3, 2, 1000)).rejects.toMatchObject({
      kind: "auth",
      status: 403,
    })
  })

  test("expired access rotates both tokens before the next repository request", async () => {
    const updated = {
      ...tokens,
      accessToken: "new-access",
      refreshToken: "new-refresh",
      accessExpiresAt: START + DAY,
      refreshExpiresAt: START + 2 * DAY,
    }
    const refresh = vi.fn(async () => updated)
    const page = vi.fn<ConstructorParameters<typeof UserCore>[2]["repositoriesPage"]>(async () =>
      repositories([81]),
    )
    const { subscribe, userOf } = setup({ refresh, page })
    await subscribe(account, [listed(3), listed(4)], { ...tokens, accessExpiresAt: START })
    const { core, store } = userOf(account.id)
    await core.drain(START)
    expect(refresh).toHaveBeenCalledExactlyOnceWith("refresh")
    expect(page.mock.calls).toEqual([
      ["new-access", 3, 1, START],
      ["new-access", 4, 1, START],
    ])
    expect(await store.get("oauth")).toMatchObject(updated)
  })

  test("refresh is single-flight and concurrent sign-in wins over a consumed refresh token", async () => {
    const entered = deferred<void>()
    const response = deferred<OAuthTokens>()
    const refresh = vi.fn(async () => {
      entered.resolve()
      return response.promise
    })
    const { subscribe, userOf } = setup({ refresh })
    await subscribe(account, [listed(3), listed(4)], { ...tokens, accessExpiresAt: START })
    const { core, store } = userOf(account.id)
    const oauth = await store.get<Parameters<UserCore["refreshOAuth"]>[0]>("oauth")
    const drain = core.drain(START)
    await entered.promise
    const shared = core.refreshOAuth(oauth!, START)
    await core.signIn(
      account,
      { ...tokens, accessToken: "new-login", refreshToken: "new-login-refresh" },
      [listed(3)],
      START + 1,
    )
    response.resolve({ ...tokens, accessToken: "rotated", refreshToken: "rotated-refresh" })
    await drain
    expect(await shared).toMatchObject({ accessToken: "new-login" })
    expect(refresh).toHaveBeenCalledExactlyOnceWith("refresh")
    expect(await store.get("oauth")).toMatchObject({
      accessToken: "new-login",
      refreshToken: "new-login-refresh",
    })
  })

  test("rate limits preserve snapshots while auth failures stop private deliveries", async () => {
    const page = vi
      .fn()
      .mockResolvedValueOnce(repositories([81]))
      .mockRejectedValueOnce(new GitHubError("rate", 403, START + 301_000))
      .mockRejectedValueOnce(new GitHubError("auth", 401))
    const { subscribe, userOf, install } = setup({ page })
    await subscribe(account)
    const { core, store } = userOf(account.id)
    await core.drain(START)
    const version = (await install(3).core.isSubscribed(account.id, START)).version!
    await core.acceptFromInstallation("miss", parsed(3, 99, true), version, START + 300_000)
    await core.drain(START + 300_000)
    expect(await store.get("access:3")).toMatchObject({
      repoIds: [81],
      retryAfterAt: START + 301_000,
    })
    expect(store.alarm).toBe(START + 301_000)
    await core.drain(START + 300_999)
    expect(page).toHaveBeenCalledTimes(2)
    await core.drain(START + 301_000)
    expect(await store.get("oauth")).toBeUndefined()
    expect(await core.overview(START + 301_000)).toMatchObject({ authFailed: true, records: [] })
    expect(await store.get("access:3")).toBeUndefined()
  })
})

async function seedLegacy(
  store: MemoryStore,
  accountOwner = account,
  endpoint = "https://legacy.test/relay",
  delivery = "legacy",
  attempts = 2,
) {
  const record = `r:${START}:${delivery}`
  await store.put("registration", {
    owner: account,
    account: accountOwner,
    endpoint,
    registeredAt: START - 20_000,
  })
  await store.put(record, {
    delivery,
    receivedAt: START,
    repo: "octo/repo",
    sha: "abc",
    workflow: "CI",
    status: "completed",
    delayed: true,
    attempts,
    result: "retrying",
    dueAt: START + 500,
    httpStatus: 503,
  })
  await store.put(`q:${START + 500}:${delivery}`, {
    delivery: { delivery, run: run("completed"), delayed: true, notice: null },
    attempts,
    firstAt: START,
    record,
  })
}

describe("legacy migration", () => {
  test.each(["account", "webhook", "alarm"] as const)(
    "can start with %s and retry a lost acknowledgment",
    async (entry) => {
      const { userOf, install } = setup()
      const { core, store } = userOf(account.id)
      const inst = install(3)
      await seedLegacy(inst.store)
      await store.put("secret", "keep-me")
      await store.put(`count:${weekOf(START)}`, 40)
      const migrate = core.migrateFromLegacy.bind(core)
      vi.spyOn(core, "migrateFromLegacy").mockImplementationOnce(async (...args) => {
        await migrate(...args)
        throw new Error("lost acknowledgment")
      })
      const enter = (installation: InstallationCore) =>
        entry === "account"
          ? installation.isSubscribed(account.id, START)
          : entry === "alarm"
            ? installation.drainFanout(START)
            : installation.enqueueFanout("fresh", parsed(), START)
      await expect(enter(inst.core)).rejects.toThrow("lost acknowledgment")
      expect(await inst.store.get("registration")).toBeDefined()
      expect(await inst.store.get("m:done")).toBeUndefined()
      const restarted = new InstallationCore(inst.store, 3, (uid) => userOf(uid).core)
      await enter(restarted)
      expect(await inst.store.get("m:done")).toBe(true)
      expect(await inst.store.get("registration")).toBeUndefined()
      expect((await inst.store.list({ prefix: "q:" })).size).toBe(0)
      expect((await inst.store.list({ prefix: "r:" })).size).toBe(0)
      expect(await store.get(queueKey(START + 500, 3, "legacy"))).toMatchObject({
        attempts: 2,
        charged: true,
      })
      expect(store.alarm).toBe(START + 500)
      expect(await store.get("secret")).toBe("keep-me")
      expect((await core.usage(account, START)).count).toBe(40)
      expect((await core.overview(START)).records).toHaveLength(1)
    },
  )

  test("conflicting endpoints hold the queue until saved and private legacy rows need authorization", async () => {
    const send = vi.fn(ok)
    const { userOf, install } = setup({ send })
    await seedLegacy(install(3).store)
    await seedLegacy(install(4).store, owner, "https://different.test/relay", "org", 0)
    await install(3).core.ensureMigrated(START)
    await install(4).core.ensureMigrated(START)
    const { core, store } = userOf(account.id)
    expect(await core.overview(START)).toMatchObject({
      endpoint: "https://legacy.test/relay",
      endpointConflict: { incoming: "https://different.test/relay" },
      authFailed: true,
      records: [expect.objectContaining({ delivery: "legacy" })],
    })
    await core.drain(START + 500)
    expect(send).not.toHaveBeenCalled()
    await core.setEndpoint(account, "https://chosen.test/relay", START + 501)
    await core.drain(START + 501)
    expect(send).toHaveBeenCalledTimes(1)
    await core.signIn(account, tokens, [listed(3, account), listed(4)], START + 502)
    await core.drain(START + 502)
    expect(send).toHaveBeenCalledTimes(2)
    expect((await store.list({ prefix: "q:" })).size).toBe(0)
    expect((await core.usage(account, START)).count).toBe(0)
  })

  test("Retry now leaves a failed migration item held for authorization", async () => {
    const { userOf, install } = setup()
    const inst = install(3)
    await seedLegacy(inst.store, owner)
    await inst.core.ensureMigrated(START)
    const { core, store } = userOf(account.id)
    expect(await store.get(queueKey(START + 500, 3, "legacy"))).toMatchObject({
      heldForAuth: true,
      attempts: 2,
    })
    expect(await core.retryNow(START + 1)).toBe(0)
    expect(store.alarm).toBe(START + 500)
  })

  test("a migrated public organization run can resume without a user token", async () => {
    const legacy = vi.fn(async () => ({ repoId: 81, isPrivate: false }))
    const send = vi.fn(ok)
    const { userOf, install } = setup({ legacy, send })
    const inst = install(3)
    await seedLegacy(inst.store, owner)
    await inst.core.ensureMigrated(START)
    const { core } = userOf(account.id)
    await core.drain(START + 500)
    expect(legacy).toHaveBeenCalledWith(run("completed"), null, START + 500)
    expect(send).toHaveBeenCalledTimes(1)
    expect((await core.overview(START + 500)).records[0]).toMatchObject({
      repoId: 81,
      isPrivate: false,
    })
  })

  test("migration merges the newest records across installations", async () => {
    const { userOf, install } = setup()
    for (const id of [3, 4]) {
      const { store, core } = install(id)
      await seedLegacy(store)
      for (let i = 1; i <= RECORD_LIMIT; i++) {
        const saved = await store.get<object>(`r:${START}:legacy`)
        await store.put(`r:${START + i}:${id}-${i}`, {
          ...saved,
          delivery: `${id}-${i}`,
          receivedAt: START + i,
        })
      }
      await core.ensureMigrated(START + RECORD_LIMIT)
    }
    const overview = await userOf(account.id).core.overview(START + RECORD_LIMIT)
    expect(overview.records).toHaveLength(RECORD_LIMIT)
    expect(overview.records[0]?.delivery).toBe(`4-${RECORD_LIMIT}`)
    expect(overview.records.every((record) => record.receivedAt >= START + 26)).toBe(true)
  })

  test("disconnect prevents a later undiscovered legacy registration from restoring an endpoint", async () => {
    const { userOf, install } = setup()
    const inst = install(3)
    await seedLegacy(inst.store)
    await userOf(account.id).core.disconnect(START)
    await inst.core.ensureMigrated(START + 1)
    expect((await inst.core.isSubscribed(account.id, START + 1)).version).toBeNull()
    expect((await userOf(account.id).core.overview(START + 1)).endpoint).toBeNull()
  })
})

const PUBLIC_URL = "https://lookout.test"
const COOKIE_SECRET = "cookie"
const WEBHOOK_SECRET = "github"

function namespace<T>(create: (ctx: DurableObjectState) => T) {
  const entries = new Map<string, { store: MemoryStore; instance: T }>()
  const get = (id: string) => {
    let entry = entries.get(id)
    if (!entry) {
      const store = new MemoryStore()
      const ctx = { storage: store, id: { name: id } } as unknown as DurableObjectState
      entry = { store, instance: create(ctx) }
      entries.set(id, entry)
    }
    return entry.instance
  }
  return { entries, idFromName: (id: string) => id, get }
}

async function harness() {
  const users = namespace((ctx) => new User(ctx, env))
  const installations = namespace((ctx) => new Installation(ctx, env))
  const env = {
    USERS: users,
    INSTALLATIONS: installations,
    SPONSORS: { idFromName: () => "global", get: () => ({ isSponsor: async () => false }) },
    FREE_COMPLETED_PER_WEEK: "1",
    DELAY_SECONDS: "600",
    MAINTAINER: "conao3",
    PUBLIC_URL,
    SESSION_SECRET: COOKIE_SECRET,
    WEBHOOK_SECRET,
    CLIENT_ID: "id",
    CLIENT_SECRET: "secret",
  } as unknown as Env
  const cookie = (
    await sessionCookie(COOKIE_SECRET, {
      login: account.login,
      userId: account.id,
      exp: Date.now() + DAY,
    })
  ).split(";")[0]!
  const route = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`${PUBLIC_URL}${path}`, init), env)
  const getAccount = (session = cookie) => route("/account", { headers: { Cookie: session } })
  const post = (action: string, fields = {}) =>
    route(`/account/${action}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: PUBLIC_URL },
      body: new URLSearchParams(fields),
    })
  const webhook = async (event: string, data: object, delivery = crypto.randomUUID()) => {
    const body = JSON.stringify(data)
    return route("/github", {
      method: "POST",
      body,
      headers: {
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": delivery,
        "X-Hub-Signature-256": await sign(WEBHOOK_SECRET, body),
      },
    })
  }
  return { route, getAccount, post, webhook, users, installations }
}

describe("HTTP routes", () => {
  test("setup_action callbacks require a matching state before any exchange", async () => {
    const { route, users } = await harness()
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 8 }),
      )
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(
        Response.json({ installations: [{ id: 3, account: owner, repository_selection: "all" }] }),
      )
    vi.stubGlobal("fetch", fetcher)
    expect((await route("/callback?code=x&setup_action=install")).headers.get("Location")).toBe(
      "/signin",
    )
    expect(
      (
        await route("/callback?code=x&setup_action=install&state=no", {
          headers: { Cookie: "lookout_oauth_state=yes" },
        })
      ).headers.get("Location"),
    ).toBe("/signin")
    expect(fetcher).not.toHaveBeenCalled()
    const valid = await route("/callback?code=x&setup_action=install&state=yes", {
      headers: { Cookie: "lookout_oauth_state=yes" },
    })
    expect(valid.headers.get("Location")).toBe("/account")
    expect(fetcher).toHaveBeenCalledTimes(3)
    const store = users.entries.get(String(account.id))?.store
    expect(await store?.get("oauth")).toMatchObject({
      accessToken: "access",
      refreshToken: "refresh",
    })
    expect(await store?.get("sync:3")).toMatchObject({ page: 1 })
    const cookie = valid.headers
      .getSetCookie()
      .find((value) => value.startsWith("lookout_session="))!
    const token = cookie.split(";")[0]!.split("=")[1]!
    expect(
      await readSession(
        COOKIE_SECRET,
        token,
        z.object({ login: z.string(), userId: z.number(), exp: z.number() }).strict(),
      ),
    ).toMatchObject({ login: account.login, userId: account.id })
  })

  test("with zero installations endpoint, ping, retry, rotate and disconnect remain available", async () => {
    const { getAccount, post, users } = await harness()
    const fetcher = vi.fn(async () => Response.json({ version: "0.1.3" }))
    vi.stubGlobal("fetch", fetcher)
    const first = await (await getAccount()).text()
    expect(first).toContain("Your daemon")
    expect(first).toContain("no accessible installations")
    expect(first).toContain("Disconnect daemon")
    const saved = await post("endpoint", { endpoint: "https://daemon.test/relay" })
    expect(saved.headers.get("Cache-Control")).toBe("no-store")
    expect(await saved.text()).toContain("Save the relay secret")
    expect((await post("endpoint", { endpoint: "https://daemon.test/relay" })).status).toBe(303)
    const answer = await (await post("test")).text()
    expect(answer).toContain("Your daemon answered (gh-lookout 0.1.3).")
    expect(answer).toContain("Recent deliveries")
    expect((await post("subscribe", { installation: "3" })).status).toBe(403)
    expect((await post("retry")).headers.get("Location")).toBe("/account?done=retry-none")
    expect(await (await post("rotate")).text()).toContain("Your relay secret was replaced.")
    const user = users.get(String(account.id))
    await user.signIn(account, tokens, [])
    expect((await post("disconnect")).headers.get("Location")).toBe("/account?done=disconnected")
    expect(await user.overview()).toMatchObject({ endpoint: null, endpointConflict: null })
    expect(await users.entries.get(String(account.id))?.store.get("oauth")).toBeUndefined()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  test("account-first migration renders the saved endpoint and subscription for a legacy cookie", async () => {
    const { getAccount, installations } = await harness()
    installations.get("3")
    await seedLegacy(installations.entries.get("3")!.store)
    const token = await signSession(COOKIE_SECRET, {
      login: account.login,
      userId: account.id,
      exp: Date.now() + DAY,
      installations: [listed(3, account)],
    })
    const page = await (await getAccount(`lookout_session=${token}`)).text()
    expect(page).toContain("https://legacy.test/relay")
    expect(page).toContain("1 of 1 installations subscribed")
    expect(page).toContain("Unsubscribe")
  })

  test("signed lifecycle webhooks revoke access and pending sends", async () => {
    const { users, installations, getAccount, post, webhook } = await harness()
    const user = users.get(String(account.id))
    const inst = installations.get("3")
    const store = users.entries.get(String(account.id))!.store
    await user.signIn(account, tokens, [listed(3, account)])
    expect(await (await getAccount()).text()).toContain("Save an endpoint to subscribe")
    await post("endpoint", { endpoint: "https://daemon.test/relay" })
    expect((await post("subscribe", { installation: "3" })).headers.get("Location")).toBe(
      "/account?done=subscribed",
    )

    const sendWorkflow = async () => {
      expect(
        (
          await webhook("workflow_run", {
            installation: { id: 3 },
            repository: { id: 81, private: true, full_name: "octo/repo", owner: account },
            workflow_run: {
              id: 9,
              head_sha: "abc",
              event: "push",
              status: "completed",
              html_url: "https://github.com/octo/repo/actions/runs/9",
              updated_at: "2026-11-27T20:24:54Z",
            },
          })
        ).status,
      ).toBe(202)
      await inst.alarm()
    }
    const installation = { id: 3 }
    await sendWorkflow()
    expect((await user.overview()).queue.size).toBe(1)
    await webhook("installation", { action: "suspend", installation })
    expect(await inst.isSubscribed(account.id)).toMatchObject({ state: "suspended" })
    expect(await user.overview()).toMatchObject({ queue: { size: 0 }, records: [] })
    await sendWorkflow()
    expect((await user.overview()).queue.size).toBe(0)
    await webhook("installation", { action: "unsuspend", installation })
    expect(await inst.isSubscribed(account.id)).toMatchObject({ state: "active" })
    expect(await store.get("access:3")).toBeUndefined()
    expect(await store.get("sync:3")).toBeDefined()
    await sendWorkflow()
    await webhook("installation_repositories", {
      action: "removed",
      installation,
      repositories_removed: [{ id: 81 }],
    })
    expect(await user.overview()).toMatchObject({ queue: { size: 0 }, records: [] })
    await webhook("installation_repositories", {
      action: "added",
      installation,
      repositories_added: [{ id: 81 }],
    })
    await sendWorkflow()
    await webhook("github_app_authorization", { action: "revoked", sender: account })
    expect(await store.get("oauth")).toBeUndefined()
    expect(await user.overview()).toMatchObject({
      authFailed: true,
      queue: { size: 0 },
      records: [],
    })
    expect(await (await getAccount()).text()).toContain("GitHub permissions need attention.")
    await user.signIn(account, tokens, [listed(3, account)])
    await sendWorkflow()
    expect((await post("unsubscribe", { installation: "3" })).status).toBe(303)
    expect((await user.overview()).queue.size).toBe(0)
    expect((await inst.isSubscribed(account.id)).version).toBeNull()
    await post("subscribe", { installation: "3" })
    await sendWorkflow()
    await webhook("installation", { action: "deleted", installation })
    expect(await inst.isSubscribed(account.id)).toEqual({ state: "deleted", version: null })
    expect(await user.overview()).toMatchObject({ queue: { size: 0 }, records: [] })
  })

  test("disconnect removes subscriptions after GitHub returns an empty list", async () => {
    const { users, installations, post } = await harness()
    const user = users.get(String(account.id))
    await user.signIn(account, tokens, [listed(3)])
    await post("endpoint", { endpoint: "https://daemon.test/relay" })
    await post("subscribe", { installation: "3" })
    await user.signIn(account, tokens, [])
    await post("disconnect")
    expect(await installations.get("3").isSubscribed(account.id)).toMatchObject({ version: null })
  })

  test("account page shows single daemon and history sections, banners and escaped endpoints", () => {
    const page = accountPage(
      "octo",
      {
        week: "2026-11-23",
        count: 614,
        free: 500,
        delaySeconds: 600,
        sponsor: false,
        maintainer: false,
        delayed: true,
        hasSecret: true,
      },
      {
        endpoint: 'https://a.test/relay?"x',
        endpointConflict: null,
        authFailed: true,
        records: [],
        queue: { size: 1, nextAt: START, failing: true },
      },
      [{ installation: listed(3), state: "active", version: 1 }],
      null,
    ).value
    expect(page).toContain("https://a.test/relay?&quot;x")
    expect(page).toContain("Your account passed 500")
    expect(page).toContain("Not answering")
    expect(page).toContain("1 of 1 installations subscribed")
    expect(page).toContain("Sign in again")
    expect(page.match(/Your daemon/g)).toHaveLength(1)
    expect(page.match(/Recent deliveries/g)).toHaveLength(1)
  })
})
