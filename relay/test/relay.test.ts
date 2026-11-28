import { describe, expect, test } from "vite-plus/test"
import * as z from "zod"
import {
  InstallationCore,
  RECORD_LIMIT,
  type SendResult,
  SponsorsCore,
  type Store,
} from "../src/core.ts"
import {
  weekOf,
  parseWorkflowRun,
  pingMessage,
  plan,
  queueKey,
  retryAfter,
  sign,
  verify,
  type RunRecord,
} from "../src/lib.ts"
import { appJwt, readSession, signSession } from "../src/github.ts"
import { escapeHtml, html } from "../src/html.ts"
import { clearCookie, readCookieSession, sameOrigin, sessionCookie } from "../src/session.ts"
import { accountPage, secretPage, utcTime, weekEnds } from "../src/views/account.ts"
import { homePage } from "../src/views/home.ts"

class MemoryStore implements Store {
  data = new Map<string, unknown>()
  alarm: number | null = null
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value))
  }
  async delete(key: string) {
    return this.data.delete(key)
  }
  async list<T>(options: { prefix: string }) {
    const entries = [...this.data.entries()]
      .filter(([k]) => k.startsWith(options.prefix))
      .toSorted(([a], [b]) => a.localeCompare(b))
    return new Map(entries) as Map<string, T>
  }
  async getAlarm() {
    return this.alarm
  }
  async setAlarm(at: number) {
    this.alarm = at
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
    const der = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    )
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`
    const jwt = await appJwt("42", pem, 1_000_000_000_000)
    const [header, claims, signature] = jwt.split(".")
    const decode = (s: string) =>
      Uint8Array.from(
        atob(s.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((s.length + 3) % 4)),
        (c) => c.charCodeAt(0),
      )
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
        repository: { full_name: "octo/repo", owner: { id: 7, login: "octo" } },
        installation: { id: 3 },
      }),
    )
    expect(parsed).toEqual({
      installation: 3,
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
    expect(queueKey(9, "a") < queueKey(10, "a")).toBe(true)
    expect(weekOf(Date.UTC(2026, 10, 29, 23, 59))).toBe("2026-11-23")
    expect(weekOf(Date.UTC(2026, 10, 30, 0, 0))).toBe("2026-11-30")
    expect(weekOf(Date.UTC(2027, 0, 1, 12, 0))).toBe("2026-12-28")
  })
})

describe("installation", () => {
  const settings = { free: 1, delaySeconds: 600, maintainer: "conao3" }

  test("delivers at once under the quota and later over it, with one notice", async () => {
    const posts: { url: string; body: string; signature: string }[] = []
    const store = new MemoryStore()
    const core = new InstallationCore(
      store,
      settings,
      async () => false,
      async (url, body, headers) => {
        posts.push({ url, body, signature: headers["X-Lookout-Signature-256"] ?? "" })
        return { status: 202, body: "" }
      },
    )
    expect(await core.accept("d0", run("completed"), account, 0)).toBe(false)
    const secret = await core.register("https://daemon.test/relay", account)
    expect(await core.accept("d1", run("completed", 1), account, 1000)).toBe(true)
    expect(await core.accept("d2", run("completed", 2), account, 1000)).toBe(true)
    expect(await core.accept("d3", run("completed", 3), account, 1000)).toBe(true)
    await core.drain(1000)
    expect(posts.map((p) => JSON.parse(p.body).delivery)).toEqual(["d1"])
    expect(await verify(secret, posts[0]!.body, posts[0]!.signature)).toBe(true)
    expect(store.alarm).toBe(601000)
    await core.drain(601000)
    const delayed = posts.slice(1).map((p) => JSON.parse(p.body))
    expect(delayed.map((d) => [d.delivery, d.delayed, d.notice !== null])).toEqual([
      ["d2", true, true],
      ["d3", true, false],
    ])
  })

  test("a sponsor is never delayed", async () => {
    const posts: string[] = []
    const core = new InstallationCore(
      new MemoryStore(),
      settings,
      async () => true,
      async (_u, body) => {
        posts.push(JSON.parse(body).delivery)
        return { status: 202, body: "" }
      },
    )
    await core.register("https://daemon.test/relay", account)
    for (const d of ["a", "b", "c"]) await core.accept(d, run("completed"), account, 5)
    await core.drain(5)
    expect(posts).toEqual(["a", "b", "c"])
  })

  test("a failed delivery is retried a minute later", async () => {
    let up = false
    const store = new MemoryStore()
    const core = new InstallationCore(
      store,
      settings,
      async () => false,
      async (): Promise<SendResult> =>
        up ? { status: 202, body: "" } : { error: "could not connect" },
    )
    await core.register("https://daemon.test/relay", account)
    await core.accept("d1", run("completed"), account, 0)
    await core.drain(0)
    expect(store.alarm).toBe(60000)
    up = true
    await core.drain(60000)
    expect((await store.list({ prefix: "q:" })).size).toBe(0)
  })
})

describe("maintainer", () => {
  test("the maintainer's installation is never delayed and is marked", async () => {
    const posts: boolean[] = []
    const maintainer = { id: 4703128, login: "conao3" }
    const core = new InstallationCore(
      new MemoryStore(),
      { free: 1, delaySeconds: 600, maintainer: "conao3" },
      async () => false,
      async (_u, body) => {
        posts.push(JSON.parse(body).delayed)
        return { status: 202, body: "" }
      },
    )
    await core.register("https://daemon.test/relay", maintainer, 0)
    for (const d of ["a", "b", "c"]) await core.accept(d, run("completed"), maintainer, 5)
    await core.drain(5)
    expect(posts).toEqual([false, false, false])
    const overview = await core.overview(5)
    expect(overview).toMatchObject({ maintainer: true, sponsor: true, delayed: false, count: 3 })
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

describe("records and account operations", () => {
  const settings = { free: 1, delaySeconds: 600, maintainer: "conao3" }
  const ok = async (): Promise<SendResult> => ({ status: 202, body: "" })

  test("each run leaves a record that drain updates", async () => {
    let up = false
    const store = new MemoryStore()
    const core = new InstallationCore(
      store,
      settings,
      async () => false,
      async () => (up ? { status: 202, body: "" } : { status: 503, body: "" }),
    )
    await core.register("https://daemon.test/relay", account, 0)
    await core.accept("d1", run("completed", 1), account, 1000)
    let overview = await core.overview(1000)
    expect(overview.records.map((r) => [r.delivery, r.result])).toEqual([["d1", "queued"]])
    await core.drain(1000)
    overview = await core.overview(1000)
    expect(overview.records[0]).toMatchObject({ result: "retrying", attempts: 1, httpStatus: 503 })
    expect(overview.queue.size).toBe(1)
    up = true
    expect(await core.retryNow(2000)).toBe(1)
    await core.drain(2000)
    overview = await core.overview(2000)
    expect(overview.records[0]).toMatchObject({ result: "delivered", attempts: 2, httpStatus: 202 })
    expect(overview.queue.size).toBe(0)
  })

  test("retry now leaves deliveries delayed by the quota alone", async () => {
    const store = new MemoryStore()
    const core = new InstallationCore(store, settings, async () => false, ok)
    await core.register("https://daemon.test/relay", account, 0)
    await core.accept("d1", run("completed", 1), account, 1000)
    await core.accept("d2", run("completed", 2), account, 1000)
    await core.drain(1000)
    expect(await core.retryNow(1000)).toBe(0)
    const overview = await core.overview(1000)
    expect(overview.delayed).toBe(true)
    expect(overview.records.map((r) => [r.delivery, r.result, r.delayed])).toEqual([
      ["d2", "queued", true],
      ["d1", "delivered", false],
    ])
  })

  test("deliveries older than three days are dropped", async () => {
    const store = new MemoryStore()
    const core = new InstallationCore(
      store,
      settings,
      async () => false,
      async () => ({
        error: "could not connect",
      }),
    )
    await core.register("https://daemon.test/relay", account, 0)
    await core.accept("d1", run("completed", 1), account, 0)
    await core.drain(3 * 24 * 3600 * 1000 + 1)
    expect((await core.overview(0)).records[0]).toMatchObject({
      result: "dropped",
      httpStatus: null,
    })
  })

  test("only the newest records are kept", async () => {
    const store = new MemoryStore()
    const core = new InstallationCore(store, { ...settings, free: 1000 }, async () => false, ok)
    await core.register("https://daemon.test/relay", account, 0)
    for (let i = 0; i < RECORD_LIMIT + 5; i++)
      await core.accept(`d${i}`, run("queued", i), account, i)
    const records = (await core.overview(0)).records
    expect(records).toHaveLength(RECORD_LIMIT)
    expect(records[0]?.delivery).toBe(`d${RECORD_LIMIT + 4}`)
  })

  test("the endpoint changes without a new secret, and rotate replaces the secret", async () => {
    const signatures: string[] = []
    const store = new MemoryStore()
    const core = new InstallationCore(
      store,
      settings,
      async () => false,
      async (url, body, headers) => {
        signatures.push(`${url} ${headers["X-Lookout-Signature-256"]} ${body}`)
        return { status: 202, body: "" }
      },
    )
    expect(await core.setEndpoint("https://x.test/relay")).toBe(false)
    expect(await core.rotate()).toBeNull()
    const first = await core.register("https://a.test/relay", account, 0)
    expect(await core.setEndpoint("https://b.test/relay")).toBe(true)
    await core.accept("d1", run("queued", 1), account, 0)
    await core.drain(0)
    const second = await core.rotate()
    expect(second).not.toBe(first)
    await core.accept("d2", run("queued", 2), account, 0)
    await core.drain(0)
    const [one, two] = signatures.map((s) => s.split(" "))
    expect(one?.[0]).toBe("https://b.test/relay")
    expect(await verify(first, one?.slice(2).join(" ") ?? "", one?.[1] ?? null)).toBe(true)
    expect(await verify(second ?? "", two?.slice(2).join(" ") ?? "", two?.[1] ?? null)).toBe(true)
    await core.unregister()
    const overview = await core.overview(0)
    expect(overview.registration).toBeNull()
    expect(overview.records).toEqual([])
  })

  test("a ping is signed, marked, and reports the daemon's answer", async () => {
    const answers: SendResult[] = [
      { status: 200, body: '{"version":"0.1.3"}' },
      { status: 401, body: "" },
      { error: "could not connect" },
    ]
    let seen: Record<string, string> = {}
    let secret = ""
    const core = new InstallationCore(
      new MemoryStore(),
      settings,
      async () => false,
      async (_u, body, headers) => {
        seen = headers
        expect(await verify(secret, body, headers["X-Lookout-Signature-256"] ?? null)).toBe(true)
        return answers.shift() ?? { status: 500, body: "" }
      },
    )
    expect(await core.ping()).toEqual({ ok: false, status: null, reason: "nothing is registered" })
    secret = await core.register("https://daemon.test/relay", account, 0)
    expect(await core.ping()).toEqual({ ok: true, version: "0.1.3" })
    expect(seen["X-Lookout-Event"]).toBe("ping")
    expect(await core.ping()).toEqual({ ok: false, status: 401, reason: "HTTP 401" })
    expect(await core.ping()).toEqual({ ok: false, status: null, reason: "could not connect" })
  })

  test("ping results read as next steps", () => {
    expect(pingMessage({ ok: true, version: "0.1.3" })).toEqual({
      tone: "ok",
      text: "Your daemon answered (gh-lookout 0.1.3).",
    })
    expect(pingMessage({ ok: false, status: 401, reason: "HTTP 401" }).text).toContain(
      "different secret",
    )
    expect(pingMessage({ ok: false, status: 404, reason: "HTTP 404" }).text).toContain(
      "no relay secret",
    )
    expect(pingMessage({ ok: false, status: 400, reason: "HTTP 400" }).text).toContain(
      "older than 0.1.3",
    )
    expect(pingMessage({ ok: false, status: null, reason: "could not connect" }).text).toBe(
      "Could not reach your daemon: could not connect.",
    )
  })
})

describe("sessions", () => {
  const session = {
    login: "octo",
    userId: 7,
    installations: [{ id: 3, account, allRepositories: true }],
    exp: 10_000,
  }
  const withCookie = (value: string) =>
    new Request("https://lookout.test/account", { headers: { Cookie: `other=1; ${value}` } })

  test("a signed cookie round-trips until it expires", async () => {
    const set = await sessionCookie("s", session)
    expect(set).toContain("HttpOnly; Secure; SameSite=Lax")
    const value = set.split(";")[0] ?? ""
    expect(await readCookieSession(withCookie(value), "s", 9_999)).toEqual(session)
    expect(await readCookieSession(withCookie(value), "s", 10_000)).toBeNull()
    expect(await readCookieSession(withCookie(value), "t", 0)).toBeNull()
    expect(clearCookie).toContain("Max-Age=0")
  })

  test("only same-origin posts are accepted", () => {
    const post = (origin: string | null) =>
      new Request("https://lookout.test/account/test", {
        method: "POST",
        headers: origin ? { Origin: origin } : {},
      })
    expect(sameOrigin(post("https://lookout.test"), "https://lookout.test")).toBe(true)
    expect(sameOrigin(post("https://evil.test"), "https://lookout.test")).toBe(false)
    expect(sameOrigin(post(null), "https://lookout.test")).toBe(false)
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
    expect(page).toContain("Free for 500 completed runs a week")
    expect(page).toContain("https://github.com/apps/gh-lookout/installations/new")
    expect(page).toContain('id="pricing"')
    expect(page).toContain("Agents waiting for CI use up your GitHub API limit.")
    expect(page.indexOf('id="how-it-works"')).toBeLessThan(page.indexOf('id="set-up"'))
    expect(page).not.toContain("style=")
  })

  test("the account page lists records and escapes the endpoint", () => {
    const page = accountPage(
      "octo",
      [
        {
          installation: { id: 3, account, allRepositories: false },
          overview: {
            registration: { endpoint: 'https://a.test/relay?"x', registeredAt: 0 },
            week: "2026-11-23",
            count: 3214,
            free: 3000,
            delaySeconds: 600,
            sponsor: false,
            maintainer: false,
            delayed: true,
            queue: { size: 1, nextAt: Date.UTC(2026, 10, 28, 6, 4) },
            records: [
              {
                delivery: "d1",
                receivedAt: Date.UTC(2026, 10, 28, 5, 58, 20),
                repo: "octo/repo",
                sha: "f5c4255aaaa",
                workflow: "CI",
                status: "completed",
                delayed: true,
                attempts: 2,
                result: "retrying",
                dueAt: Date.UTC(2026, 10, 28, 6, 4),
                httpStatus: 503,
              },
            ],
          },
          flash: null,
        },
      ],
      null,
    ).value.replace(/\s+/g, " ")
    expect(page).toContain("https://a.test/relay?&quot;x")
    expect(page).toContain("Deliveries are 10 minutes late until Mon Nov 30.")
    expect(page).toContain("Not answering")
    expect(page).toContain("Danger zone")
    expect(page).toContain("retrying, 2 tries")
    expect(page).toContain("3,214")
    expect(page).toContain("f5c4255")
    expect(page).not.toContain("style=")
  })

  test("the secret page offers a copy button and a test delivery", () => {
    const page = secretPage("octo", "octo", "https://a.test/relay", "abc", 3, false).value
    expect(page).toContain('data-copy="secret"')
    expect(page).toContain('action="/account/test"')
    expect(page).toContain("Deliveries for octo now go to https://a.test/relay.")
  })
})
