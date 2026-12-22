import { afterEach, describe, expect, it, vi } from "vite-plus/test"
import worker, { type Env, Owner, Sponsors, User } from "../src/index.ts"
import { sessionCookie } from "../src/session.ts"
import { SponsorsCore, type Store, type TransactionalStore } from "../src/core.ts"
import {
  GitHubError,
  NOT_FOUND_OR_PRIVATE_MESSAGE,
  clearGitHubCaches,
  installationToken,
  isSponsoredBy,
  listUserInstallations,
  repoAccess,
  resolveSha,
} from "../src/github.ts"
import {
  type RunRecord,
  MAX_WAIT_TIMEOUT,
  RequestError,
  seconds,
  sign,
  verify,
  waitQuery,
  weekOf,
} from "../src/lib.ts"
import { OwnerCore, type OwnerHost, type OwnerServices } from "../src/owner.ts"
import { UserCore } from "../src/user.ts"

const sha = "a".repeat(40)
const repo = "Example/Project"
const start = Date.parse("2026-11-30T12:00:00Z")
const identity = { userId: 12, tokenId: "token-id" }
const options = { repo, sha, since: seconds(start), timeout: 1800 }

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: DurableObjectState,
      public env: Env,
    ) {}
  },
}))

class Memory implements TransactionalStore {
  private tail = Promise.resolve()
  data = new Map<string, unknown>()
  alarm: number | null = null

  // The mock mirrors typed reads from Durable Object storage.
  async get<T>(key: string): Promise<T | undefined> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return structuredClone(this.data.get(key)) as T | undefined
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value))
  }
  async delete(key: string | string[]): Promise<boolean | number> {
    if (Array.isArray(key)) {
      if (key.length > 128) throw new RangeError("Exceeded 128 keys in a single delete batch")
      let removed = 0
      for (const item of key) {
        if (this.data.delete(item)) removed++
      }
      return removed
    }
    return this.data.delete(key)
  }
  async list<T>({ prefix, limit }: { prefix: string; limit?: number }): Promise<Map<string, T>> {
    return new Map(
      [...this.data]
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .filter(([key]) => key.startsWith(prefix))
        .slice(0, limit)
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        .map(([key, value]) => [key, structuredClone(value) as T]),
    )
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
  transaction<T>(work: (store: Store) => Promise<T>): Promise<T> {
    const result = this.tail.then(() => work(this))
    this.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
}

class Socket {
  readyState = 1
  messages: unknown[] = []
  code: number | undefined
  private attachment: unknown = null
  constructor(readonly tag: string) {}
  deserializeAttachment() {
    return structuredClone(this.attachment)
  }
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value)
  }
  send(value: string) {
    this.messages.push(JSON.parse(value))
  }
  close(code: number) {
    this.readyState = 3
    this.code = code
  }
}

function fixture(overrides: Partial<OwnerServices> = {}) {
  const store = new Memory()
  const sockets: Socket[] = []
  const host: OwnerHost = {
    sockets: (tag) => sockets.filter((socket) => !tag || socket.tag === tag),
    upgrade: (tag, waiter) => {
      const socket = new Socket(tag)
      socket.serializeAttachment(waiter)
      sockets.push(socket)
      return { socket, response: new Response(null, { status: 200 }) }
    },
  }
  const services = {
    installation: vi.fn(async () => 55),
    canAccessRepo: vi.fn(async () => true),
    hasToken: vi.fn(async () => true),
    userToken: vi.fn(async () => "ghu_mock"),
    recordWaitCompleted: vi.fn(async () => 0),
    takeNotice: vi.fn(async () => null),
    createToken: vi.fn(async () => ({ token: "lookout-token", login: "octocat" })),
    ...overrides,
  }
  let now = start
  const wake = () => new OwnerCore(store, host, services, () => now)
  const core = wake()
  return {
    core,
    store,
    sockets,
    services,
    wake,
    advance: (ms: number) => {
      now += ms
    },
  }
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    repo,
    run_id: 1,
    run_attempt: 1,
    head_sha: sha,
    head_branch: "main",
    workflow: "CI",
    event: "push",
    status: "completed",
    conclusion: "success",
    html_url: "https://github.com/Example/Project/actions/runs/1",
    updated_at: seconds(start),
    ...overrides,
  }
}

function runResponse(status: string, conclusion: string | null, etag = '"v1"') {
  return Response.json(
    {
      workflow_runs: [
        {
          id: 1,
          name: "CI",
          head_sha: sha,
          head_branch: "main",
          event: "push",
          status,
          conclusion,
          html_url: "https://github.com/Example/Project/actions/runs/1",
          updated_at: new Date(start).toISOString(),
        },
      ],
    },
    { headers: { ETag: etag } },
  )
}

afterEach(() => vi.unstubAllGlobals())

describe("webhook waits", () => {
  it("recovers attachments after hibernation, filters by SHA prefix, and waits for settle", async () => {
    const { core, sockets, store, services, wake, advance } = fixture()
    await core.wait(identity, { ...options, sha: sha.slice(0, 7) }, start)
    expect(sockets[0]?.messages).toEqual([
      {
        type: "waiting",
        repo,
        sha: sha.slice(0, 7),
        mode: "webhook",
        since: seconds(start),
      },
    ])
    expect(store.alarm).toBe(start + 120_000)
    await wake().workflow("delivery", run(), 55, false)
    await wake().workflow("delivery", run({ conclusion: "failure" }), 55, false)
    expect(store.alarm).toBe(start + 30_000)
    advance(30_000)
    await wake().alarm()
    expect(sockets[0]?.messages[1]).toMatchObject({
      type: "result",
      commit: { sha, outcome: "succeeded", runs: [run()] },
    })
    expect(sockets[0]?.code).toBe(1000)
    expect(services.installation).toHaveBeenCalledTimes(1)

    await wake().wait(identity, options, start + 30_000)
    expect(sockets[1]?.messages[0]).toMatchObject({
      type: "result",
      commit: { outcome: "succeeded" },
    })
    expect(services.installation).toHaveBeenCalledTimes(1)
  })

  it("reports approval immediately, ignores an older attempt, and rejects private waits without access", async () => {
    const { core, sockets, store } = fixture({ canAccessRepo: async (id) => id === 12 })
    await core.workflow("attempt1", run({ conclusion: "failure" }), 55, true)
    await core.workflow(
      "attempt2",
      run({ run_attempt: 2, conclusion: null, status: "action_required" }),
      55,
      true,
    )
    await expect(core.wait({ ...identity, userId: 99 }, options, start)).rejects.toMatchObject({
      status: 404,
      message: NOT_FOUND_OR_PRIVATE_MESSAGE,
    })
    await core.wait(identity, options, start)
    expect(sockets[0]?.messages[0]).toMatchObject({
      type: "result",
      commit: { outcome: "action_required", runs: [{ run_attempt: 2 }] },
    })
    await core.changeInstallation(55, "removed", [{ full_name: repo, private: true }])
    expect(await store.get("repo:example/project")).toMatchObject({
      installed: false,
      isPrivate: true,
    })
  })

  it("handles no CI, timeout, revoked tokens, and maintenance", async () => {
    let valid = true
    const { core, sockets, advance, store } = fixture({ hasToken: async () => valid })
    await core.wait(identity, { ...options, timeout: 1 }, start)
    advance(1000)
    await core.alarm()
    expect(sockets[0]?.messages[1]).toMatchObject({ commit: { outcome: "timeout" } })
    await core.wait(identity, options, start + 1000)
    advance(119_000)
    await core.alarm()
    expect(sockets[1]?.messages[1]).toMatchObject({ commit: { outcome: "no_ci" } })
    await core.wait(identity, { ...options, since: seconds(start + 120_000) }, start + 120_000)
    valid = false
    await core.workflow("delivery", run(), 55, false)
    expect(sockets[2]?.code).toBe(1008)
    advance(15 * 86_400_000)
    await core.alarm()
    expect((await store.list({ prefix: "run:" })).size).toBe(0)
    expect((await store.list({ prefix: "commit:" })).size).toBe(0)
    expect((await store.list({ prefix: "seen:" })).size).toBe(0)
  })

  it("isolates alarm evaluation failures so other due waits can finish", async () => {
    const hasToken = vi.fn(async () => true)
    const { core, sockets, advance } = fixture({ hasToken })
    const query = { ...options, timeout: 1 }
    await core.wait(identity, query, start)
    await core.wait(identity, query, start)
    hasToken.mockRejectedValueOnce(new Error("RPC unavailable"))

    advance(1000)
    await core.alarm()
    expect(sockets[0]?.code).toBe(1011)
    expect(sockets[1]?.messages[1]).toMatchObject({ commit: { outcome: "timeout" } })
    expect(sockets[1]?.code).toBe(1000)
  })

  it("filters and sorts status results and supports repository and SHA prefix queries", async () => {
    const { core, advance } = fixture({ canAccessRepo: async () => false })
    await core.workflow("public", run(), 55, false)
    advance(2000)
    await core.workflow("private", run({ repo: "Example/Secret" }), 55, true)
    advance(2000)
    const latest = run({ head_sha: "b".repeat(40) })
    await core.workflow("new", latest, 55, false)
    expect((await core.status(12)).map((commit) => commit.sha)).toEqual([latest.head_sha, sha])
    expect(await core.status(12, repo, sha.slice(0, 7))).toMatchObject([{ sha }])
    await expect(core.status(12, "Example/Secret")).rejects.toMatchObject({
      status: 404,
      message: NOT_FOUND_OR_PRIVATE_MESSAGE,
    })
  })
})

describe("public OSS waits", () => {
  it("resolves prefixes, singleflights runs, backs off on 304/unchanged, and stops at the last disconnect", async () => {
    const { core, services, sockets, advance, store, wake } = fixture({
      installation: async () => null,
    })
    const runs = vi
      .fn<(init: RequestInit) => Response>()
      .mockImplementationOnce(() => runResponse("in_progress", null))
      .mockImplementationOnce(() => new Response(null, { status: 304 }))
      .mockImplementationOnce(() => runResponse("in_progress", null))
      .mockImplementationOnce(() => runResponse("completed", "success", '"v2"'))
    vi.stubGlobal(
      "fetch",
      vi.fn((url: URL, init: RequestInit) => {
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer ghu_mock")
        if (url.pathname.endsWith("/actions/runs")) {
          expect(url.searchParams.get("head_sha")).toBe(sha)
          return runs(init)
        }
        if (url.pathname.includes("/commits/")) {
          expect(new Headers(init.headers).get("Accept")).toBe("application/vnd.github.sha")
          return new Response(sha)
        }
        return Response.json({ private: false })
      }),
    )
    await Promise.all([
      core.wait(identity, { ...options, sha: sha.slice(0, 7) }, start),
      core.wait(identity, options, start),
    ])
    expect(runs).toHaveBeenCalledTimes(1)
    expect(services.userToken).toHaveBeenCalledTimes(2)
    expect(sockets[0]?.messages).toEqual([
      { type: "waiting", repo, sha, mode: "poll", since: seconds(start) },
    ])
    expect(store.alarm).toBe(start + 15_000)
    advance(15_000)
    await wake().alarm()
    expect(new Headers(runs.mock.calls[1]?.[0].headers).get("If-None-Match")).toBe('"v1"')
    expect(store.alarm).toBe(start + 45_000)
    advance(30_000)
    await wake().alarm()
    expect(store.alarm).toBe(start + 105_000)
    advance(60_000)
    await wake().alarm()
    expect(store.alarm).toBe(start + 120_000)
    for (const socket of sockets) await wake().closeSocket(socket)
    expect((await store.list({ prefix: "poll:" })).size).toBe(0)
    advance(60_000)
    await wake().alarm()
    expect(runs).toHaveBeenCalledTimes(4)
  })

  it("skips unrelated poll waits and refreshes the clock after slow polling", async () => {
    const hasToken = vi.fn(async () => true)
    const { core, sockets, advance } = fixture({ installation: async () => null, hasToken })
    const runs = vi
      .fn<() => Response>()
      .mockImplementationOnce(() => runResponse("in_progress", null))
      .mockImplementationOnce(() => {
        advance(6000)
        return new Response(null, { status: 304 })
      })
    vi.stubGlobal(
      "fetch",
      vi.fn((url: URL) =>
        url.pathname.endsWith("/actions/runs") ? runs() : Response.json({ private: false }),
      ),
    )
    await core.wait(identity, { ...options, timeout: 20 }, start)
    advance(5000)
    await core.alarm()
    expect(hasToken).toHaveBeenCalledTimes(1)
    expect(runs).toHaveBeenCalledTimes(1)

    advance(10_000)
    await core.alarm()
    expect(runs).toHaveBeenCalledTimes(2)
    expect(sockets[0]?.messages[1]).toMatchObject({ commit: { outcome: "timeout" } })
  })

  it("closes a revoked poll waiter and removes its due poll instead of spinning the alarm", async () => {
    const hasToken = vi.fn(async () => true)
    const { core, sockets, store, advance } = fixture({ installation: async () => null, hasToken })
    const runs = vi.fn(() => runResponse("in_progress", null))
    vi.stubGlobal(
      "fetch",
      vi.fn((url: URL) =>
        url.pathname.endsWith("/actions/runs") ? runs() : Response.json({ private: false }),
      ),
    )
    await core.wait(identity, options, start)
    hasToken.mockResolvedValue(false)
    advance(15_000)
    await core.alarm()
    expect(runs).toHaveBeenCalledTimes(1)
    expect(sockets[0]?.messages[1]).toEqual({ type: "error", message: "CLI token was revoked" })
    expect((await store.list({ prefix: "poll:" })).size).toBe(0)
  })

  it("fresh-polls approval results, checks active workflows once, and rejects private and missing repos", async () => {
    const { core, sockets } = fixture({ installation: async () => null })
    const workflows = vi.fn(() => Response.json({ workflows: [{ state: "disabled_manually" }] }))
    let calls = 0
    vi.stubGlobal(
      "fetch",
      vi.fn((url: URL) => {
        if (url.pathname.includes("/Private")) return Response.json({ private: true })
        if (url.pathname.includes("/Missing")) return new Response(null, { status: 404 })
        if (url.pathname.endsWith("/actions/workflows")) return workflows()
        if (url.pathname.endsWith("/actions/runs")) {
          if (url.pathname.includes("/Empty")) return Response.json({ workflow_runs: [] })
          return calls++ === 0
            ? runResponse("action_required", null)
            : runResponse("in_progress", null, '"v2"')
        }
        return Response.json({ private: false })
      }),
    )
    await core.wait(identity, options, start)
    expect(sockets[0]?.messages[0]).toMatchObject({ commit: { outcome: "action_required" } })
    await core.wait(identity, options, start)
    expect(sockets[1]?.messages[0]).toMatchObject({ type: "waiting" })
    await core.wait(identity, { ...options, repo: "Example/Empty" }, start)
    await core.wait(identity, { ...options, repo: "Example/Empty", sha: "b".repeat(40) }, start)
    expect(sockets[2]?.messages[0]).toMatchObject({ commit: { outcome: "no_ci" } })
    expect(workflows).toHaveBeenCalledTimes(1)
    await expect(
      core.wait(identity, { ...options, repo: "Example/Private" }, start),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      core.wait(identity, { ...options, repo: "Example/Missing" }, start),
    ).rejects.toMatchObject({ status: 404 })
  })
})

function userFixture(sponsor = false) {
  const store = new Memory()
  const services = {
    isSponsor: async () => sponsor,
    refreshToken: vi.fn(async () => ({
      accessToken: "ghu_fresh",
      refreshToken: "refresh2",
      accessExpiresAt: null,
      refreshExpiresAt: null,
    })),
    repoAccess: vi.fn(async () => ({ private: true })),
    installations: vi.fn(async () => []),
  }
  const user = new UserCore(
    store,
    { free: 1, delaySeconds: 600, maintainer: "maintainer" },
    services,
  )
  const account = { id: 12, login: "octocat" }
  const signIn = (expires: number | null = null) =>
    user.signIn(
      account,
      {
        accessToken: "ghu_initial",
        refreshToken: "refresh",
        accessExpiresAt: expires,
        refreshExpiresAt: null,
      },
      [{ id: 55, account: { id: 15, login: "Installed" }, allRepositories: true }],
      start,
    )
  return { store, user, signIn, services }
}

describe("identity and quotas", () => {
  it("issues labeled tokens, verifies hashes, revokes independently, and clears OAuth on disconnect", async () => {
    const { user, store, signIn, services } = userFixture()
    await signIn(start)
    const tokens = await Promise.all([
      user.createToken("Terminal", start),
      user.createToken("Build host", start),
    ])
    const [first, second] = tokens
    if (!first || !second) throw new Error("expected tokens")
    expect(await user.verifyToken(first.id, first.token, start)).toEqual({
      id: 12,
      login: "octocat",
    })
    expect(await user.verifyToken(first.id, second.token, start)).toBeUndefined()
    expect(await user.listTokens()).toEqual(
      expect.arrayContaining([
        { id: first.id, label: "Terminal", createdAt: start, lastUsedAt: start },
        { id: second.id, label: "Build host", createdAt: start, lastUsedAt: null },
      ]),
    )
    expect(JSON.stringify(await store.get(`tok:${first.id}`))).not.toContain(first.token)
    await user.revokeToken(first.id)
    expect(await user.verifyToken(first.id, first.token, start)).toBeUndefined()
    expect(await user.verifyToken(second.id, second.token, start)).toBeDefined()
    expect(await user.getFreshUserToken(start)).toBe("ghu_fresh")
    expect(await user.canAccessRepo(repo, start)).toBe(true)
    expect(await user.canAccessRepo(repo, start + 1000)).toBe(true)
    expect(services.refreshToken).toHaveBeenCalledTimes(1)
    expect(services.repoAccess).toHaveBeenCalledTimes(1)
    await user.recordWatchedOwner("recent")
    expect(await user.statusOwners(start)).toEqual(["recent", "installed"])
    await user.disconnect()
    expect(await user.listTokens()).toEqual([])
    expect(await user.getFreshUserToken(start)).toBeNull()
    expect(await user.canAccessRepo(repo, start)).toBe(false)
  })

  it("enforces the maximum of 20 tokens and expires a one-time CLI device code", async () => {
    const { user, signIn } = userFixture()
    await signIn()
    for (let i = 0; i < 20; i++) expect(await user.createToken(`Terminal ${i}`, start)).toBeTruthy()
    expect(await user.createToken("Extra", start)).toBeNull()
    await user.revokeAllTokens()
    const { core, advance } = fixture({
      createToken: (id, label) => {
        expect(id).toBe(12)
        return user.createToken(label, start)
      },
    })
    const device = await core.startDevice("Remote terminal")
    if (!device) throw new Error("expected device code")
    expect(device.user_code).toMatch(/^[A-F0-9]{4}-[A-F0-9]{4}$/)
    expect(await core.deviceInfo(device.user_code)).toEqual({ label: "Remote terminal" })
    expect(await core.pollDevice(device.device_code)).toEqual({ status: "pending" })
    expect(await core.approveDevice(device.user_code, 12)).toBe(true)
    expect(await core.approveDevice(device.user_code, 12)).toBe(false)
    expect(await core.pollDevice(device.device_code)).toMatchObject({
      status: "approved",
      token: expect.stringMatching(/^lkt_/),
    })
    expect(await core.pollDevice(device.device_code)).toEqual({ status: "expired" })
    const expired = await core.startDevice("Expired")
    if (!expired) throw new Error("expected device code")
    advance(600_000)
    await core.alarm()
    expect(await core.deviceInfo(expired.user_code)).toBeNull()
  })

  it("deduplicates runs, delays excess results, issues one notice, and exempts sponsors", async () => {
    const { user, signIn } = userFixture()
    await signIn()
    const sponsor = userFixture(true)
    await sponsor.signIn()
    const secondRun = run({ run_id: 2 })
    expect(await user.recordWaitCompleted([run()], start)).toBe(0)
    expect(await user.recordWaitCompleted([run()], start)).toBe(0)
    expect(await sponsor.user.recordWaitCompleted([run(), secondRun], start)).toBe(0)
    const { core, advance, sockets, store, wake } = fixture({
      recordWaitCompleted: (_id, runs, now) => user.recordWaitCompleted(runs, now),
      takeNotice: (_id, now) => user.takeNotice(now),
    })
    await core.workflow("completed", secondRun, 55, false)
    await core.wait(identity, options, start)
    advance(30_000)
    await wake().alarm()
    expect(store.alarm).toBe(start + 600_000)
    expect(sockets[0]?.messages).toHaveLength(1)
    advance(570_000)
    await wake().alarm()
    expect(sockets[0]?.messages[1]).toMatchObject({
      commit: { outcome: "succeeded", notice: expect.stringContaining("passed 1 completed runs") },
    })
    expect(await user.takeNotice(start + 600_000)).toBeNull()
    expect(await user.recordWaitCompleted([secondRun], start + 7 * 86_400_000)).toBe(0)
    expect(weekOf(start - 13 * 3600_000)).toBe("2026-11-23")
  })
})

it("validates webhook signatures and wait parameters", async () => {
  const signature = await sign("test", "hello")
  expect(await verify("test", "hello", signature)).toBe(true)
  expect(await verify("test", "changed", signature)).toBe(false)
  expect(waitQuery(new URLSearchParams({ repo, sha, timeout: "1800" }), start)).toEqual(options)
  expect(
    waitQuery(new URLSearchParams({ repo: "owner/..", sha, timeout: "1800" }), start),
  ).toBeNull()
  expect(waitQuery(new URLSearchParams({ repo, sha, timeout: "7201" }), start)).toBeNull()
  expect(new RequestError(400, "bad").status).toBe(400)
})

function namespace<T>(create: (ctx: DurableObjectState) => T) {
  const objects = new Map<string, { storage: Memory; object: T }>()
  const autoResponse = vi.fn()
  return {
    idFromName: (name: string) => name,
    get(name: string): T {
      let instance = objects.get(name)
      if (!instance) {
        const storage = new Memory()
        // Map a small mock context to the Durable Object API used by the Worker.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const state = {
          storage,
          getWebSockets: () => [],
          setWebSocketAutoResponse: autoResponse,
        } as unknown as DurableObjectState
        instance = { storage, object: create(state) }
        objects.set(name, instance)
      }
      return instance.object
    },
    storage(name: string): Memory | undefined {
      return objects.get(name)?.storage
    },
    autoResponse,
  }
}

it("routes signed webhooks, browser device approval, whoami and status through the Worker", async () => {
  const publicUrl = "https://lookout.test"
  const sessionSecret = "session-secret"
  const webhookSecret = "webhook-secret"
  const users = namespace((ctx) => new User(ctx, env))
  const owners = namespace((ctx) => new Owner(ctx, env))
  vi.stubGlobal(
    "WebSocketRequestResponsePair",
    class {
      constructor(
        public request: string,
        public response: string,
      ) {}
    },
  )
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const env = {
    USERS: users,
    OWNERS: owners,
    SESSION_SECRET: sessionSecret,
    WEBHOOK_SECRET: webhookSecret,
    PUBLIC_URL: publicUrl,
    CLIENT_ID: "id",
    CLIENT_SECRET: "secret",
    FREE_COMPLETED_PER_WEEK: "500",
    DELAY_SECONDS: "600",
    MAINTAINER: "maintainer",
  } as unknown as Env
  const now = Date.now()
  const cookie =
    (await sessionCookie(sessionSecret, { login: "octocat", userId: 12, exp: now + 60_000 })).split(
      ";",
    )[0] ?? ""
  const request = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(publicUrl + path, init), env)
  const account = users.get("12")
  await account.signIn(
    { id: 12, login: "octocat" },
    { accessToken: "ghu_mock", refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null },
    [{ id: 55, account: { id: 1, login: "Example" }, allRepositories: true }],
    now,
  )
  const device = await request("/api/cli/login/start", {
    method: "POST",
    body: JSON.stringify({ label: "Remote" }),
  })
  expect(device.status).toBe(200)
  const codes = await device.json<{
    user_code: string
    device_code: string
    verification_uri: string
  }>()
  const verifyPath = `/cli/verify?code=${codes.user_code}`
  expect(codes.verification_uri).toBe(`${publicUrl}/cli/verify`)
  expect((await request(verifyPath)).headers.get("location")).toContain("/signin?return=")
  expect(
    (await request("/signin?return=" + encodeURIComponent(verifyPath))).headers.get("Set-Cookie"),
  ).toContain("cli%2Fverify")
  expect(await (await request(verifyPath, { headers: { Cookie: cookie } })).text()).toContain(
    "Remote",
  )
  const form = () => new URLSearchParams({ code: codes.user_code })
  expect(
    (
      await request("/cli/verify", {
        method: "POST",
        body: form(),
        headers: { Cookie: cookie, Origin: "https://other.test" },
      })
    ).status,
  ).toBe(403)
  expect(
    (
      await request("/cli/verify", {
        method: "POST",
        body: form(),
        headers: { Cookie: cookie, Origin: publicUrl },
      })
    ).status,
  ).toBe(200)
  const approved = await request("/api/cli/login/poll", {
    method: "POST",
    body: JSON.stringify({ device_code: codes.device_code }),
  })
  const { token } = await approved.json<{ token: string }>()
  const auth = { Authorization: `Bearer ${token}` }
  expect(await (await request("/api/cli/whoami", { headers: auth })).json()).toEqual({
    login: "octocat",
    user_id: 12,
  })
  expect((await request("/ws/wait?repo=Example/Project&sha=" + sha + "&timeout=120")).status).toBe(
    401,
  )
  expect(
    (await request("/ws/wait?repo=Example/Project&sha=" + sha + "&timeout=120", { headers: auth }))
      .status,
  ).toBe(426)
  expect(owners.autoResponse).toHaveBeenCalledWith({ request: "ping", response: "pong" })

  const webhook = async (event: string, payload: unknown, secret = webhookSecret) => {
    const body = JSON.stringify(payload)
    return request("/github", {
      method: "POST",
      body,
      headers: {
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": crypto.randomUUID(),
        "X-Hub-Signature-256": await sign(secret, body),
      },
    })
  }
  const workflow = {
    installation: { id: 55 },
    repository: { full_name: repo, private: false, owner: { login: "Example", id: 1 } },
    workflow_run: {
      id: 1,
      status: "in_progress",
      head_sha: sha,
      updated_at: new Date(now).toISOString(),
      html_url: "https://github.com/Example/Project/actions/runs/1",
      event: "push",
    },
  }
  expect((await webhook("workflow_run", workflow, "bad secret")).status).toBe(401)
  expect((await webhook("workflow_run", workflow)).status).toBe(202)
  const recentRepo = "Recent/Other"
  await account.recordWatchedOwner("recent")
  expect(
    (
      await webhook("workflow_run", {
        ...workflow,
        repository: { full_name: recentRepo, private: false, owner: { login: "Recent", id: 2 } },
      })
    ).status,
  ).toBe(202)
  expect(await (await request("/api/status", { headers: auth })).json()).toEqual({
    commits: expect.arrayContaining([
      expect.objectContaining({ repo, sha }),
      expect.objectContaining({ repo: recentRepo }),
    ]),
  })
  expect(
    (
      await webhook("github_app_authorization", {
        action: "revoked",
        sender: { id: 12, login: "octocat" },
      })
    ).status,
  ).toBe(202)
  expect(await account.getFreshUserToken(Date.now())).toBeNull()
  expect((await request("/api/cli/whoami", { headers: auth })).status).toBe(200)
  await account.disconnect()
  expect((await request("/api/cli/whoami", { headers: auth })).status).toBe(401)
})

it("marks removed repositories uninstalled on installation_repositories webhooks", async () => {
  const publicUrl = "https://lookout.test"
  const webhookSecret = "webhook-secret"
  const owners = namespace((ctx) => new Owner(ctx, env))
  vi.stubGlobal(
    "WebSocketRequestResponsePair",
    class {
      constructor(
        public request: string,
        public response: string,
      ) {}
    },
  )
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const env = {
    OWNERS: owners,
    WEBHOOK_SECRET: webhookSecret,
    PUBLIC_URL: publicUrl,
  } as unknown as Env
  const webhook = async (event: string, payload: unknown) => {
    const body = JSON.stringify(payload)
    return worker.fetch(
      new Request(`${publicUrl}/github`, {
        method: "POST",
        body,
        headers: {
          "X-GitHub-Event": event,
          "X-GitHub-Delivery": crypto.randomUUID(),
          "X-Hub-Signature-256": await sign(webhookSecret, body),
        },
      }),
      env,
    )
  }

  expect(
    (
      await webhook("installation_repositories", {
        action: "added",
        installation: { id: 55, account: { id: 1, login: "Example" } },
        repositories_added: [{ full_name: repo, private: true }],
        repositories_removed: [],
      })
    ).status,
  ).toBe(202)
  expect(await owners.storage("example")?.get("repo:example/project")).toMatchObject({
    installed: true,
    installationId: 55,
    isPrivate: true,
  })

  expect(
    (
      await webhook("installation_repositories", {
        action: "removed",
        installation: { id: 55, account: { id: 1, login: "Example" } },
        repositories_added: [],
        repositories_removed: [{ full_name: repo, private: true }],
      })
    ).status,
  ).toBe(202)
  expect(await owners.storage("example")?.get("repo:example/project")).toMatchObject({
    installed: false,
    installationId: 55,
    isPrivate: true,
  })
})

describe("batch 1 security and cache invariants", () => {
  it("clamps since in waitQuery and avoids immediate no_ci when since=0 is sent", async () => {
    expect(
      waitQuery(new URLSearchParams({ repo, sha, timeout: "1800", since: "0" }), start),
    ).toEqual({
      repo,
      sha,
      timeout: 1800,
      since: seconds(start) - MAX_WAIT_TIMEOUT,
    })
    expect(
      waitQuery(
        new URLSearchParams({ repo, sha, timeout: "1800", since: String(seconds(start) + 999) }),
        start,
      ),
    ).toEqual({
      repo,
      sha,
      timeout: 1800,
      since: seconds(start),
    })

    const { core, sockets, store, advance } = fixture()
    const clampedQuery = waitQuery(
      new URLSearchParams({ repo, sha, timeout: "1800", since: "0" }),
      start,
    )
    if (!clampedQuery) throw new Error("expected valid query")
    await core.wait(identity, clampedQuery, start)
    expect(sockets[0]?.messages).toEqual([
      {
        type: "waiting",
        repo,
        sha,
        mode: "webhook",
        since: seconds(start) - 90,
      },
    ])
    expect(store.alarm).toBe(start + 30_000)
    advance(30_000)
    await core.alarm()
    expect(sockets[0]?.messages[1]).toMatchObject({
      type: "result",
      commit: { outcome: "no_ci" },
    })
  })

  it("distinguishes 403 rate limits from access denial, avoids negative cache pollution, and propagates transient errors", async () => {
    const rateLimited = new Response(null, {
      status: 403,
      headers: { "X-RateLimit-Remaining": "0", "Retry-After": "45" },
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => rateLimited.clone()),
    )
    await expect(repoAccess(repo, "ghu_mock", start)).rejects.toMatchObject({
      kind: "rate",
      status: 403,
      retryAfterAt: start + 45_000,
    })
    await expect(resolveSha(repo, sha.slice(0, 7), "ghu_mock", start)).rejects.toMatchObject({
      kind: "rate",
      status: 403,
    })

    const { user, store, signIn, services } = userFixture()
    await signIn()
    services.repoAccess.mockRejectedValueOnce(new GitHubError("rate", 403, start + 30_000))
    await expect(user.canAccessRepo(repo, start)).rejects.toMatchObject({ kind: "rate" })
    expect(await store.get(`access:repo:${repo.toLowerCase()}`)).toBeUndefined()

    // Concurrent signIn updating oauth.version during repoAccess should still grant access.
    services.repoAccess.mockImplementationOnce(async () => {
      await signIn()
      return { private: true }
    })
    expect(await user.canAccessRepo(repo, start)).toBe(true)

    // 401 from repoAccess triggers token refresh instead of negative-caching false.
    services.repoAccess
      .mockRejectedValueOnce(new GitHubError("auth", 401))
      .mockResolvedValueOnce({ private: true })
    expect(await user.canAccessRepo("Example/Refreshed", start)).toBe(true)
    expect(services.refreshToken).toHaveBeenCalledTimes(1)

    // Transient failure in allowed() propagates on wait and closes with 1011 (not 1008 error) on wake.
    let failAccess = false
    const { core, sockets } = fixture({
      canAccessRepo: async () => {
        if (failAccess) throw new GitHubError("transient", 503)
        return true
      },
    })
    await core.workflow("init", run({ status: "in_progress", conclusion: null }), 55, true)
    await core.wait(identity, options, start)
    expect(sockets[0]?.messages).toHaveLength(1)
    failAccess = true
    await expect(core.wait(identity, options, start)).rejects.toMatchObject({
      kind: "transient",
      status: 503,
    })
    await core.workflow("done", run(), 55, true)
    expect(sockets[0]?.code).toBe(1011)
    expect(sockets[0]?.messages).toHaveLength(1)
  })

  it("caches publicRepo visibility for 10 minutes, expires isPrivate=false after 10 minutes, and eliminates private repo existence oracles", async () => {
    const repoCheck = vi.fn(() => Response.json({ private: false }))
    vi.stubGlobal(
      "fetch",
      vi.fn((url: URL) => {
        if (url.pathname.endsWith("/actions/runs")) return runResponse("in_progress", null)
        return repoCheck()
      }),
    )
    const { core, advance, wake } = fixture({
      installation: async () => null,
      canAccessRepo: async () => false,
    })
    await core.wait(identity, options, start)
    advance(15_000)
    await wake().alarm()
    advance(30_000)
    await wake().alarm()
    expect(repoCheck).toHaveBeenCalledTimes(1)

    // Once 10 minutes pass, public visibility must be re-verified; if privatized, unauthorized users are rejected.
    const installed = fixture({ canAccessRepo: async (id) => id === 12 })
    await installed.core.workflow("pub", run(), 55, false)
    expect(await installed.core.status(99, repo)).toHaveLength(1)
    installed.advance(600_000)
    await expect(installed.core.status(99, repo)).rejects.toMatchObject({
      status: 404,
      message: NOT_FOUND_OR_PRIVATE_MESSAGE,
    })
    await expect(
      installed.core.wait({ ...identity, userId: 99 }, options, start + 600_000),
    ).rejects.toMatchObject({
      status: 404,
      message: NOT_FOUND_OR_PRIVATE_MESSAGE,
    })

    // Unauthorized wait and status return identical 404 responses whether installed, uninstalled, with commits, or empty.
    await installed.core.workflow("sec", run({ repo: "Example/Secret" }), 55, true)
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    )
    const uninstalled = fixture({
      installation: async () => null,
      canAccessRepo: async () => false,
    })
    for (const action of [
      () => installed.core.status(99, "Example/Secret"),
      () => installed.core.status(99, "Example/Secret", sha.slice(0, 7)),
      () => installed.core.status(99, "Example/Secret", "b".repeat(7)),
      () => installed.core.status(99, "Example/EmptySecret"),
      () =>
        installed.core.wait(
          { ...identity, userId: 99 },
          { ...options, repo: "Example/Secret" },
          start,
        ),
      () => uninstalled.core.status(99, "Example/UninstalledSecret"),
      () =>
        uninstalled.core.wait(
          { ...identity, userId: 99 },
          { ...options, repo: "Example/UninstalledSecret" },
          start,
        ),
    ]) {
      await expect(action()).rejects.toMatchObject({
        status: 404,
        message: NOT_FOUND_OR_PRIVATE_MESSAGE,
      })
    }
  })

  it("re-verifies sponsor records after 24 hours and does not cache GraphQL 200 error payloads as false", async () => {
    const store = new Memory()
    const check = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
    const sponsors = new SponsorsCore(store, check)
    const account = { id: 42, login: "sponsor" }

    await sponsors.record(account, true, start)
    expect(await sponsors.isSponsor(account, start + 1000)).toBe(true)
    expect(check).not.toHaveBeenCalled()

    // After 24h, GraphQL HTTP 200 with { errors: [...] } throws and preserves fallback instead of caching false.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ errors: [{ message: "API rate limit exceeded" }] })),
    )
    await expect(isSponsoredBy("token", "conao3", "sponsor")).rejects.toThrow()

    check.mockRejectedValueOnce(new GitHubError("transient", 200))
    expect(await sponsors.isSponsor(account, start + 24 * 3600_000)).toBe(true)
    expect(await store.get("check:42")).toBeUndefined()

    // Once GraphQL succeeds after 24h, the new status is cached.
    check.mockResolvedValueOnce(false)
    expect(await sponsors.isSponsor(account, start + 24 * 3600_000 + 1000)).toBe(false)
    expect(await store.get("check:42")).toEqual({
      value: false,
      at: start + 24 * 3600_000 + 1000,
    })

    // Sponsors webhook ignores unknown actions while honoring explicit active/cancelled actions.
    const sponsorsNs = namespace((ctx) => new Sponsors(ctx, env))
    const secret = "sponsors-secret"
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const env = {
      SPONSORS: sponsorsNs,
      SPONSORS_WEBHOOK_SECRET: secret,
      PUBLIC_URL: "https://lookout.test",
    } as unknown as Env
    const sendSponsor = async (action: string) => {
      const body = JSON.stringify({ action, sponsorship: { sponsor: account } })
      return worker.fetch(
        new Request("https://lookout.test/sponsors", {
          method: "POST",
          body,
          headers: { "X-Hub-Signature-256": await sign(secret, body) },
        }),
        env,
      )
    }
    expect((await sendSponsor("created")).status).toBe(202)
    expect(await sponsorsNs.get("global").isSponsor(account)).toBe(true)
    expect((await sendSponsor("unknown_event")).status).toBe(202)
    expect(await sponsorsNs.get("global").isSponsor(account)).toBe(true)
    expect((await sendSponsor("cancelled")).status).toBe(202)
    expect(await sponsorsNs.get("global").isSponsor(account)).toBe(false)
  })
})

describe("batch 2 concurrency, polling precision, storage pruning, and DoS limits", () => {
  afterEach(() => clearGitHubCaches())

  it("does not block incoming workflow webhooks while an external poll HTTP fetch is delayed", async () => {
    let releasePoll!: () => void
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve
    })
    const { core, sockets } = fixture({
      installation: async (target) => (target.includes("Installed") ? 55 : null),
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        if (url.pathname.endsWith("/actions/runs")) {
          await pollGate
          return runResponse("in_progress", null)
        }
        return Response.json({ private: false })
      }),
    )

    // Register a webhook waiter on Example/Installed first.
    await core.wait(identity, { ...options, repo: "Example/Installed" }, start)
    expect(sockets[0]?.messages).toHaveLength(1)

    // Start a slow (8s+) poll wait on Example/Public that blocks on external GitHub HTTP fetch.
    let pollResolved = false
    const slowPollWait = core
      .wait(identity, { ...options, repo: "Example/Public" }, start)
      .then(() => {
        pollResolved = true
      })

    // Yield microtasks so slowPollWait is suspended inside fetch("/actions/runs").
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(pollResolved).toBe(false)

    // A workflow webhook for Example/Installed must complete immediately without waiting for slowPollWait.
    await core.workflow(
      "fast-webhook",
      run({ repo: "Example/Installed", status: "action_required", conclusion: null }),
      55,
      false,
    )
    expect(pollResolved).toBe(false)
    expect(sockets[0]?.messages[1]).toMatchObject({
      type: "result",
      commit: { repo: "Example/Installed", outcome: "action_required" },
    })

    releasePoll()
    await slowPollWait
    expect(pollResolved).toBe(true)
  })

  it("caches installation tokens with a 5-minute safety margin and stops pagination safely", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const text = String(input)
      if (text.includes("/users/")) {
        expect(text).toContain("conao3%2Fspecial")
        return Response.json({ id: 99 })
      }
      if (text.includes("/access_tokens")) {
        return Response.json({
          token: "ghs_cached",
          expires_at: new Date(start + 3600_000).toISOString(),
        })
      }
      // Inflated total_count without Link header and <100 items must not loop further.
      return Response.json({
        total_count: 5000,
        installations: [
          { id: 1, account: { id: 1, login: "Example" }, repository_selection: "all" },
        ],
      })
    })
    vi.stubGlobal("fetch", fetchMock)

    expect(await installationToken("jwt", "conao3/special", start)).toBe("ghs_cached")
    expect(await installationToken("jwt", "conao3/special", start + 50 * 60_000)).toBe("ghs_cached")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // Within 5 minutes of expiry, installationToken refreshes.
    expect(await installationToken("jwt", "conao3/special", start + 56 * 60_000)).toBe("ghs_cached")
    expect(fetchMock).toHaveBeenCalledTimes(4)

    const installs = await listUserInstallations("ghu_mock")
    expect(installs).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it("settles historical completed polls immediately, guards status/attempt regressions, falls back across rate-limited waiters, and paginates runs", async () => {
    // 1. Historical completed public commit (completed 10 minutes ago) returns result immediately without alarm wait.
    const tenMinAgo = new Date(start - 600_000).toISOString()
    let pageCalls = 0
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        if (url.pathname.endsWith("/actions/runs")) {
          pageCalls++
          const page = Number(url.searchParams.get("page") ?? "1")
          if (page === 1) {
            const firstPage = Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              name: `CI-${i + 1}`,
              head_sha: sha,
              head_branch: "main",
              event: "push",
              status: "completed",
              conclusion: "success",
              html_url: `https://github.com/Example/Project/actions/runs/${i + 1}`,
              updated_at: tenMinAgo,
            }))
            return Response.json(
              { total_count: 105, workflow_runs: firstPage },
              {
                headers: {
                  ETag: '"page1-etag"',
                  Link: `<https://api.github.com/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100&page=2>; rel="next"`,
                },
              },
            )
          }
          const secondPage = Array.from({ length: 5 }, (_, i) => ({
            id: 101 + i,
            name: `CI-${101 + i}`,
            head_sha: sha,
            head_branch: "main",
            event: "push",
            status: "completed",
            conclusion: "success",
            html_url: `https://github.com/Example/Project/actions/runs/${101 + i}`,
            updated_at: tenMinAgo,
          }))
          return Response.json({ total_count: 105, workflow_runs: secondPage })
        }
        return Response.json({ private: false })
      }),
    )
    const historic = fixture({ installation: async () => null })
    await historic.core.wait(identity, options, start)
    expect(pageCalls).toBe(2)
    expect(historic.sockets[0]?.messages[0]).toMatchObject({
      type: "result",
      commit: { outcome: "succeeded" },
    })
    expect((await historic.core.status(12, repo, sha))[0]?.runs).toHaveLength(105)
    expect((await historic.store.list({ prefix: "poll:" })).size).toBe(0)
    expect(historic.store.alarm).toBe(start + 86_400_000)

    // 2. Older run_attempt and same-second status regression do not roll back settled commits.
    const webhookFix = fixture()
    await webhookFix.core.workflow(
      "d1",
      run({ run_attempt: 2, status: "in_progress", conclusion: null }),
      55,
      false,
    )
    await webhookFix.core.workflow(
      "d2",
      run({ run_attempt: 2, status: "requested", conclusion: null }),
      55,
      false,
    )
    expect((await webhookFix.core.status(12, repo, sha))[0]?.runs[0]?.status).toBe("in_progress")
    await webhookFix.core.workflow(
      "d3",
      run({ run_attempt: 2, status: "completed", conclusion: "success" }),
      55,
      false,
    )
    webhookFix.advance(30_000)
    expect((await webhookFix.core.status(12, repo, sha))[0]?.outcome).toBe("succeeded")
    // Late webhook for run_attempt: 1 arrives after settle; outcome must remain succeeded immediately.
    await webhookFix.core.workflow(
      "d4-late-attempt1",
      run({ run_attempt: 1, status: "completed", conclusion: "failure" }),
      55,
      false,
    )
    expect((await webhookFix.core.status(12, repo, sha))[0]?.outcome).toBe("succeeded")

    // 3. Multi-user rate-limit fallback in alarmPoll & 429 Retry-After / existing-state acceptance on wait.
    const multi = fixture({
      installation: async () => null,
      userToken: async (uid) => `ghu_user_${uid}`,
    })
    let rateLimitUser12 = false
    let finishRuns = false
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL, init?: RequestInit) => {
        const authHeader = new Headers(init?.headers).get("Authorization")
        if (rateLimitUser12 && authHeader === "Bearer ghu_user_12") {
          return new Response(null, { status: 429, headers: { "Retry-After": "3600" } })
        }
        if (url.pathname.endsWith("/actions/runs")) {
          const targetSha = url.searchParams.get("head_sha") ?? sha
          return Response.json(
            {
              workflow_runs: [
                {
                  id: 1,
                  name: "CI",
                  head_sha: targetSha,
                  head_branch: "main",
                  event: "push",
                  status: finishRuns ? "completed" : "in_progress",
                  conclusion: finishRuns ? "success" : null,
                  html_url: "https://github.com/Example/Project/actions/runs/1",
                  updated_at: new Date(start).toISOString(),
                },
              ],
            },
            { headers: { ETag: finishRuns ? '"v2"' : '"v1"' } },
          )
        }
        return Response.json({ private: false })
      }),
    )
    // Fresh commit when rate-limited returns 429 with Retry-After.
    rateLimitUser12 = true
    await expect(
      multi.core.wait(identity, { ...options, sha: "c".repeat(40) }, start),
    ).rejects.toMatchObject({
      status: 429,
      headers: { "Retry-After": "3600" },
    })

    // Start polling with user 34, then user 12 joins even while user 12 is rate-limited (reuses saved state!).
    await multi.core.wait({ userId: 34, tokenId: "tok-34" }, options, start)
    await multi.core.wait(identity, options, start)
    expect(multi.sockets).toHaveLength(2)

    // Reorder or even if user 12 was first: start a second commit where user 12 connects first, then user 34, then user 12 gets rate-limited before alarm!
    const sha2 = "d".repeat(40)
    rateLimitUser12 = false
    await multi.core.wait(identity, { ...options, sha: sha2 }, start)
    await multi.core.wait({ userId: 34, tokenId: "tok-34" }, { ...options, sha: sha2 }, start)
    rateLimitUser12 = true
    finishRuns = true
    multi.advance(15_000)
    await multi.wake().alarm()
    // User 34's token succeeded in the same alarm(), advancing sha2 to settle!
    multi.advance(30_000)
    await multi.wake().alarm()
    expect(multi.sockets[2]?.messages[1]).toMatchObject({
      type: "result",
      commit: { sha: sha2, outcome: "succeeded" },
    })
    expect(multi.sockets[3]?.messages[1]).toMatchObject({
      type: "result",
      commit: { sha: sha2, outcome: "succeeded" },
    })
  })

  it("prevents cross-week quota double-counting, preserves no_ci status after TTL, and prunes expired DO keys in 128-key batches", async () => {
    // 1. Sunday 23:55 UTC quota delay waking Monday 00:05 UTC.
    const sun2355 = Date.parse("2026-12-06T23:55:00Z")
    const { user, signIn, store: userStore } = userFixture()
    await signIn()
    // Seed 300 expired access:repo:* entries to verify 128-key chunked batch deletion on rollover/write.
    for (let i = 0; i < 300; i++) {
      await userStore.put(`access:repo:old/repo-${i}`, {
        allowed: true,
        at: sun2355 - 2 * 86_400_000,
        version: "stale",
      })
    }
    expect(await user.recordWaitCompleted([run({ run_id: 1 })], sun2355)).toBe(0)

    let currentClock = sun2355
    const store = new Memory()
    const sockets: Socket[] = []
    const host: OwnerHost = {
      sockets: (t) => sockets.filter((s) => !t || s.tag === t),
      upgrade: (t, w) => {
        const s = new Socket(t)
        s.serializeAttachment(w)
        sockets.push(s)
        return { socket: s, response: new Response(null, { status: 200 }) }
      },
    }
    const ownerCore = () =>
      new OwnerCore(
        store,
        host,
        {
          installation: async () => 55,
          canAccessRepo: async () => true,
          hasToken: async () => true,
          userToken: async () => "ghu_mock",
          recordWaitCompleted: (_id, runs, now) => user.recordWaitCompleted(runs, now),
          takeNotice: (_id, now) => user.takeNotice(now),
          createToken: async () => null,
        },
        () => currentClock,
      )

    const secondRun = run({ run_id: 2, updated_at: seconds(sun2355) })
    await ownerCore().workflow("sun-run", secondRun, 55, false)
    await ownerCore().wait(identity, { ...options, since: seconds(sun2355) }, sun2355)
    currentClock += 30_000 // Sun 23:55:30 -> settles, enters 10m quota delay until Mon 00:05:00
    await ownerCore().alarm()
    expect(sockets[0]?.messages).toHaveLength(1)

    currentClock = Date.parse("2026-12-07T00:05:00Z") // Mon 00:05:00 UTC (new week!)
    await ownerCore().alarm()
    expect(sockets[0]?.messages[1]).toMatchObject({
      type: "result",
      commit: {
        outcome: "succeeded",
        notice: expect.stringContaining("passed 1 completed runs"),
      },
    })
    // New week quota must still be 0 (not double-counted!).
    expect((await user.usage(currentClock)).count).toBe(0)

    // Trigger weekly rollover / access write and verify all 300 stale access:repo:* keys were batch-pruned.
    expect(await user.canAccessRepo(repo, currentClock)).toBe(true)
    expect((await userStore.list({ prefix: "access:repo:" })).size).toBe(1)

    // 2. status preserves no_ci after 10-minute noCiUntil expires, and prune reclaims all prefixes & clears alarm.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        if (url.pathname.endsWith("/actions/workflows")) {
          return Response.json({ workflows: [{ state: "disabled_manually" }] })
        }
        if (url.pathname.endsWith("/actions/runs")) {
          return Response.json({ workflow_runs: [] })
        }
        return Response.json({ private: false })
      }),
    )
    const pollOwner = fixture({ installation: async () => null })
    await pollOwner.core.wait(identity, options, start)
    expect(pollOwner.sockets[0]?.messages[0]).toMatchObject({ commit: { outcome: "no_ci" } })
    pollOwner.advance(15 * 60_000) // Past 10-minute noCiUntil
    expect((await pollOwner.core.status(12, repo, sha))[0]?.outcome).toBe("no_ci")

    await pollOwner.core.changeInstallation(77, "deleted", [])
    pollOwner.advance(31 * 86_400_000)
    await pollOwner.core.alarm()
    for (const prefix of ["run:", "commit:", "seen:", "workflows:", "repo:", "installation:"]) {
      expect((await pollOwner.store.list({ prefix })).size).toBe(0)
    }
    expect(pollOwner.store.alarm).toBeNull()
  })

  it("rejects oversized request bodies with HTTP 413 and caps pending CLI device logins per IP", async () => {
    const publicUrl = "https://lookout.test"
    const owners = namespace((ctx) => new Owner(ctx, env))
    vi.stubGlobal(
      "WebSocketRequestResponsePair",
      class {
        constructor(
          public request: string,
          public response: string,
        ) {}
      },
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const env = {
      OWNERS: owners,
      WEBHOOK_SECRET: "secret",
      PUBLIC_URL: publicUrl,
    } as unknown as Env

    // Streamed >8 KiB body without Content-Length header returns 413.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(5000).fill(97))
        controller.enqueue(new Uint8Array(5000).fill(97))
        controller.close()
      },
    })
    const oversized = await worker.fetch(
      new Request(`${publicUrl}/api/cli/login/start`, {
        method: "POST",
        body: stream,
        // @ts-expect-error Node/undici duplex option for ReadableStream request bodies
        duplex: "half",
      }),
      env,
    )
    expect(oversized.status).toBe(413)

    // Per-IP cap: 10 pending codes from IP 1 succeed, 11th returns 429, while IP 2 still succeeds!
    for (let i = 0; i < 10; i++) {
      const res = await worker.fetch(
        new Request(`${publicUrl}/api/cli/login/start`, {
          method: "POST",
          headers: { "CF-Connecting-IP": "198.51.100.1" },
          body: JSON.stringify({ label: `Host ${i}` }),
        }),
        env,
      )
      expect(res.status).toBe(200)
    }
    const eleventh = await worker.fetch(
      new Request(`${publicUrl}/api/cli/login/start`, {
        method: "POST",
        headers: { "CF-Connecting-IP": "198.51.100.1" },
        body: JSON.stringify({ label: "Host 10" }),
      }),
      env,
    )
    expect(eleventh.status).toBe(429)

    const otherIp = await worker.fetch(
      new Request(`${publicUrl}/api/cli/login/start`, {
        method: "POST",
        headers: { "CF-Connecting-IP": "198.51.100.2" },
        body: JSON.stringify({ label: "Other user" }),
      }),
      env,
    )
    expect(otherIp.status).toBe(200)
  })
})

describe("batch 3 HTTP hardening, observability, and Web UI safety", () => {
  it("verifies session HMACs in constant time, rejects empty secrets, hardens OAuth/HTTP methods, logs structured errors, and protects Danger zone actions", async () => {
    const publicUrl = "https://lookout.test"
    const sessionSecret = "session-secret"
    const users = namespace((ctx) => new User(ctx, env))
    const owners = namespace((ctx) => new Owner(ctx, env))
    const sponsorsNs = namespace((ctx) => new Sponsors(ctx, env))
    vi.stubGlobal(
      "WebSocketRequestResponsePair",
      class {
        constructor(
          public request: string,
          public response: string,
        ) {}
      },
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const env = {
      USERS: users,
      OWNERS: owners,
      SPONSORS: sponsorsNs,
      SESSION_SECRET: sessionSecret,
      WEBHOOK_SECRET: "webhook-secret",
      PUBLIC_URL: publicUrl,
      CLIENT_ID: "client-id",
      CLIENT_SECRET: "client-secret",
      FREE_COMPLETED_PER_WEEK: "500",
      DELAY_SECONDS: "600",
      MAINTAINER: "conao3",
    } as unknown as Env

    // Empty secret rejected by verify().
    const sig = await sign("non-empty", "payload")
    expect(await verify("", "payload", sig)).toBe(false)

    const validCookie =
      (
        await sessionCookie(sessionSecret, {
          login: "octocat",
          userId: 12,
          exp: Date.now() + 60_000,
        })
      ).split(";")[0] ?? ""
    await users.get("12").signIn(
      { id: 12, login: "octocat" },
      {
        accessToken: "ghu_mock",
        refreshToken: null,
        accessExpiresAt: null,
        refreshExpiresAt: null,
      },
      [],
      Date.now(),
    )

    // Tampered, malformed, and extra-dot session cookies redirect to /signin cleanly.
    for (const badCookie of [
      `${validCookie}x`,
      `${validCookie}.extra`,
      "lookout_session=!!!.!!!",
      "lookout_session=e30.invalidmac",
    ]) {
      const res = await worker.fetch(
        new Request(`${publicUrl}/account`, { headers: { Cookie: badCookie } }),
        env,
      )
      expect(res.status).toBe(303)
      expect(res.headers.get("Location")).toBe("/signin")
    }

    // /callback?error=access_denied displays an error page and clears STATE_COOKIE instead of looping to /signin.
    const denied = await worker.fetch(new Request(`${publicUrl}/callback?error=access_denied`), env)
    expect(denied.status).toBe(400)
    expect(denied.headers.get("Set-Cookie")).toContain("Max-Age=0")
    expect(await denied.text()).toContain("Sign-in cancelled")

    // Invalid Content-Type on form POST returns 400 instead of 502.
    const badForm = await worker.fetch(
      new Request(`${publicUrl}/account/tokens/create`, {
        method: "POST",
        headers: {
          Cookie: validCookie,
          Origin: publicUrl,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "bad" }),
      }),
      env,
    )
    expect(badForm.status).toBe(400)

    // HEAD /signin, HEAD /callback, GET /github, HEAD /api/status return 405 without side effects.
    const headSignin = await worker.fetch(
      new Request(`${publicUrl}/signin`, { method: "HEAD" }),
      env,
    )
    expect(headSignin.status).toBe(405)
    expect(headSignin.headers.get("Set-Cookie")).toBeNull()
    expect(
      (await worker.fetch(new Request(`${publicUrl}/callback`, { method: "HEAD" }), env)).status,
    ).toBe(405)
    expect((await worker.fetch(new Request(`${publicUrl}/github`), env)).status).toBe(405)
    expect(
      (await worker.fetch(new Request(`${publicUrl}/api/status`, { method: "HEAD" }), env)).status,
    ).toBe(405)

    // /api/cli/login/start returns verification_uri_complete.
    const startLogin = await worker.fetch(
      new Request(`${publicUrl}/api/cli/login/start`, {
        method: "POST",
        body: JSON.stringify({ label: "Devbox" }),
      }),
      env,
    )
    expect(startLogin.status).toBe(200)
    const loginData = await startLogin.json<{
      user_code: string
      verification_uri: string
      verification_uri_complete: string
    }>()
    expect(loginData.verification_uri).toBe(`${publicUrl}/cli/verify`)
    expect(loginData.verification_uri_complete).toBe(
      `${publicUrl}/cli/verify?code=${loginData.user_code}`,
    )

    // Account page wraps destructive Danger zone actions in <details class="confirm"> and contains no forbidden characters.
    const accountHtml = await (
      await worker.fetch(
        new Request(`${publicUrl}/account`, { headers: { Cookie: validCookie } }),
        env,
      )
    ).text()
    expect(accountHtml).toMatch(
      /<details class="confirm">[\s\S]*?action="\/account\/tokens\/revoke-all"[\s\S]*?<\/details>/,
    )
    expect(accountHtml).toMatch(
      /<details class="confirm">[\s\S]*?action="\/account\/disconnect"[\s\S]*?<\/details>/,
    )
    expect(accountHtml).not.toMatch(/[\u00b7\u30fb\u2014]/u)

    // Home page reflects argumentless wait and status --head.
    const homeHtml = await (await worker.fetch(new Request(`${publicUrl}/`), env)).text()
    expect(homeHtml).toContain("gh lookout wait<br />gh lookout status --head")

    // Structured error logging on callback failure omits secrets and includes route/status metadata.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    )
    const failedCallback = await worker.fetch(
      new Request(`${publicUrl}/callback?code=oauth_code&state=state123`, {
        headers: { Cookie: "lookout_oauth_state=state123.%2Faccount" },
      }),
      env,
    )
    expect(failedCallback.status).toBe(502)
    expect(errorSpy).toHaveBeenCalled()
    const logged = String(errorSpy.mock.calls[0]?.[0] ?? "")
    expect(logged).toContain('"path":"/callback"')
    expect(logged).toContain('"githubStatus":503')
    expect(logged).not.toContain("client-secret")
    expect(logged).not.toContain("oauth_code")
    errorSpy.mockRestore()
  })
})
