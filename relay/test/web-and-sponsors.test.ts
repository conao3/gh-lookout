import { afterEach, describe, expect, it, vi } from "vite-plus/test"
import worker, { type Env, Owner, Sponsors, User } from "../src/index.ts"
import { SponsorsCore, type Store, type TransactionalStore } from "../src/core.ts"
import { sign } from "../src/lib.ts"
import { accountPage, errorPage, secretPage, verifyPage } from "../src/views/account.ts"

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: DurableObjectState,
      public env: Env,
    ) {}
  },
}))

const utf8 = new TextEncoder()

function compareUtf8(a: string, b: string): number {
  const left = utf8.encode(a)
  const right = utf8.encode(b)
  const len = Math.min(left.length, right.length)
  for (let i = 0; i < len; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return left.length - right.length
}

class Memory implements TransactionalStore {
  private tail = Promise.resolve()
  data = new Map<string, unknown>()
  alarm: number | null = null

  async get<T>(key: string): Promise<T | undefined> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return structuredClone(this.data.get(key)) as T | undefined
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value))
  }
  async delete(key: string | string[]): Promise<boolean | number> {
    if (Array.isArray(key)) {
      let count = 0
      for (const item of key) if (this.data.delete(item)) count++
      return count
    }
    return this.data.delete(key)
  }
  async list<T>({ prefix, limit }: { prefix: string; limit?: number }): Promise<Map<string, T>> {
    return new Map(
      [...this.data]
        .toSorted(([a], [b]) => compareUtf8(a, b))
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

function namespace<T>(create: (ctx: DurableObjectState) => T) {
  const objects = new Map<string, { storage: Memory; object: T }>()
  return {
    idFromName: (name: string) => name,
    get(name: string): T {
      let instance = objects.get(name)
      if (!instance) {
        const storage = new Memory()
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const state = {
          storage,
          getWebSockets: () => [],
          setWebSocketAutoResponse: () => {},
        } as unknown as DurableObjectState
        instance = { storage, object: create(state) }
        objects.set(name, instance)
      }
      return instance.object
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

describe("SponsorsCore and /sponsors webhook routes", () => {
  it("migrates legacy boolean entries and enforces 24-hour TTL across active and cancelled webhooks", async () => {
    const store = new Memory()
    const check = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
    const core = new SponsorsCore(store, check)
    const account = { id: 7, login: "backer" }
    const t0 = Date.parse("2026-11-30T12:00:00Z")

    // Legacy boolean entry migrates to timestamped SponsorEntry and expires after 24 hours.
    await store.put("sponsor:7", true)
    expect(await core.isSponsor(account, t0)).toBe(true)
    expect(await store.get("sponsor:7")).toEqual({ value: true, at: t0 })
    expect(await core.isSponsor(account, t0 + 24 * 3600_000)).toBe(false)
    expect(check).toHaveBeenCalledTimes(1)
  })

  it("rejects unsigned /sponsors deliveries and records valid sponsorship transitions", async () => {
    const sponsorsNs = namespace((ctx) => new Sponsors(ctx, env))
    const secret = "sponsors-secret"
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const env = {
      SPONSORS: sponsorsNs,
      SPONSORS_WEBHOOK_SECRET: secret,
      PUBLIC_URL: "https://lookout.test",
    } as unknown as Env
    const payload = JSON.stringify({
      action: "tier_changed",
      sponsorship: { sponsor: { id: 7, login: "backer" } },
    })
    const unsigned = await worker.fetch(
      new Request("https://lookout.test/sponsors", {
        method: "POST",
        body: payload,
        headers: { "X-Hub-Signature-256": "sha256=deadbeef" },
      }),
      env,
    )
    expect(unsigned.status).toBe(401)

    const signed = await worker.fetch(
      new Request("https://lookout.test/sponsors", {
        method: "POST",
        body: payload,
        headers: { "X-Hub-Signature-256": await sign(secret, payload) },
      }),
      env,
    )
    expect(signed.status).toBe(202)
    expect(await sponsorsNs.get("global").isSponsor({ id: 7, login: "backer" })).toBe(true)
  })
})

describe("OAuth round-trip, open-redirect prevention, Account token lifecycle, and forbidden symbols", () => {
  it("completes /signin -> /callback, blocks open redirects, manages up to 20 CLI tokens, and clears session on signout/disconnect", async () => {
    const publicUrl = "https://lookout.test"
    const users = namespace((ctx) => new User(ctx, env))
    const owners = namespace((ctx) => new Owner(ctx, env))
    const sponsorsNs = namespace((ctx) => new Sponsors(ctx, env))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const env = {
      USERS: users,
      OWNERS: owners,
      SPONSORS: sponsorsNs,
      SESSION_SECRET: "session-secret",
      WEBHOOK_SECRET: "webhook-secret",
      PUBLIC_URL: publicUrl,
      CLIENT_ID: "cid",
      CLIENT_SECRET: "csecret",
      FREE_COMPLETED_PER_WEEK: "500",
      DELAY_SECONDS: "600",
      MAINTAINER: "conao3",
    } as unknown as Env

    // Open redirect targets in ?return=... are sanitized back to /account.
    for (const evil of [
      "https://evil.example/steal",
      "//evil.example/steal",
      "/cli/verify.evil",
      "/account/disconnect",
    ]) {
      const signinRes = await worker.fetch(
        new Request(`${publicUrl}/signin?return=${encodeURIComponent(evil)}`),
        env,
      )
      expect(signinRes.status).toBe(303)
      const stateCookie = signinRes.headers.get("Set-Cookie") ?? ""
      expect(stateCookie).toContain(".%2Faccount;")
    }

    // Valid /cli/verify?code=ABCD-1234 return path is preserved across /signin -> /callback.
    const signinVerify = await worker.fetch(
      new Request(`${publicUrl}/signin?return=${encodeURIComponent("/cli/verify?code=ABCD-1234")}`),
      env,
    )
    const rawSetCookie = signinVerify.headers.get("Set-Cookie")?.split(";")[0] ?? ""
    const stateParam = new URL(signinVerify.headers.get("Location") ?? "").searchParams.get("state")

    // State mismatch redirects back to /signin without exchanging code.
    const mismatch = await worker.fetch(
      new Request(`${publicUrl}/callback?code=ok&state=wrong`, {
        headers: { Cookie: rawSetCookie },
      }),
      env,
    )
    expect(mismatch.status).toBe(303)
    expect(mismatch.headers.get("Location")).toBe("/signin")

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const text = String(input)
        if (text.includes("/login/oauth/access_token")) {
          return Response.json({ access_token: "ghu_oauth" })
        }
        if (text.endsWith("/user")) {
          return Response.json({ id: 12, login: "octocat" })
        }
        return Response.json({ total_count: 0, installations: [] })
      }),
    )

    const cb = await worker.fetch(
      new Request(`${publicUrl}/callback?code=good_code&state=${stateParam}`, {
        headers: { Cookie: rawSetCookie },
      }),
      env,
    )
    expect(cb.status).toBe(303)
    expect(cb.headers.get("Location")).toBe("/cli/verify?code=ABCD-1234")
    const sessionPair =
      cb.headers
        .getSetCookie()
        .find((c) => c.startsWith("lookout_session="))
        ?.split(";")[0] ?? ""
    expect(sessionPair).toContain("lookout_session=")

    // Create 20 CLI tokens via POST /account/tokens/create; 21st returns 409 error page.
    let firstSecretToken = ""
    for (let i = 0; i < 20; i++) {
      const created = await worker.fetch(
        new Request(`${publicUrl}/account/tokens/create`, {
          method: "POST",
          headers: { Cookie: sessionPair, Origin: publicUrl },
          body: new URLSearchParams({ label: `Token ${i}` }),
        }),
        env,
      )
      expect(created.status).toBe(200)
      const html = await created.text()
      expect(html).not.toMatch(/[\u00b7\u30fb\u2014]/u)
      if (i === 0) {
        firstSecretToken = html.match(/value="(lkt_[^"]+)"/)?.[1] ?? ""
        expect(firstSecretToken).toMatch(/^lkt_12_/)
      }
    }
    const overLimit = await worker.fetch(
      new Request(`${publicUrl}/account/tokens/create`, {
        method: "POST",
        headers: { Cookie: sessionPair, Origin: publicUrl },
        body: new URLSearchParams({ label: "Token 21" }),
      }),
      env,
    )
    expect(overLimit.status).toBe(409)
    expect(await overLimit.text()).toContain("up to 20 CLI tokens")

    // Individual revoke removes 1 token, revoke-all removes the rest, and signout/disconnect clear the session cookie.
    const firstId = firstSecretToken.split("_")[2] ?? ""
    const revokeOne = await worker.fetch(
      new Request(`${publicUrl}/account/tokens/revoke`, {
        method: "POST",
        headers: { Cookie: sessionPair, Origin: publicUrl },
        body: new URLSearchParams({ id: firstId }),
      }),
      env,
    )
    expect(revokeOne.status).toBe(303)
    expect(await users.get("12").listTokens()).toHaveLength(19)

    const revokeAll = await worker.fetch(
      new Request(`${publicUrl}/account/tokens/revoke-all`, {
        method: "POST",
        headers: { Cookie: sessionPair, Origin: publicUrl },
      }),
      env,
    )
    expect(revokeAll.status).toBe(303)
    expect(await users.get("12").listTokens()).toHaveLength(0)

    const signout = await worker.fetch(
      new Request(`${publicUrl}/signout`, {
        method: "POST",
        headers: { Cookie: sessionPair, Origin: publicUrl },
      }),
      env,
    )
    expect(signout.status).toBe(303)
    expect(signout.headers.get("Set-Cookie")).toContain("Max-Age=0")

    const disconnect = await worker.fetch(
      new Request(`${publicUrl}/account/disconnect`, {
        method: "POST",
        headers: { Cookie: sessionPair, Origin: publicUrl },
      }),
      env,
    )
    expect(disconnect.status).toBe(303)
    expect(disconnect.headers.get("Set-Cookie")).toContain("Max-Age=0")
  })

  it("ensures every authenticated and error view template is free of forbidden punctuation", () => {
    const sampleTokens = [
      {
        id: "0123456789abcdef",
        label: "workstation",
        createdAt: 1_796_040_000_000,
        lastUsedAt: null,
      },
      {
        id: "fedcba9876543210",
        label: "laptop",
        createdAt: 1_796_040_000_000,
        lastUsedAt: 1_796_050_000_000,
      },
    ]
    const pages = [
      accountPage(
        "octocat",
        {
          week: "2026-11-30",
          count: 612,
          free: 500,
          delaySeconds: 600,
          sponsor: false,
          maintainer: false,
          delayed: true,
        },
        sampleTokens,
      ),
      accountPage(
        "sponsor-user",
        {
          week: "2026-11-30",
          count: 100,
          free: 500,
          delaySeconds: 600,
          sponsor: true,
          maintainer: false,
          delayed: false,
        },
        [],
      ),
      accountPage(
        "conao3",
        {
          week: "2026-11-30",
          count: 42,
          free: 500,
          delaySeconds: 600,
          sponsor: true,
          maintainer: true,
          delayed: false,
        },
        sampleTokens,
      ),
      secretPage("octocat", "lkt_12_0123456789abcdef_" + "a".repeat(64)),
      verifyPage("octocat", "", null, null, false),
      verifyPage("octocat", "1234-ABCD", "workstation", null, false),
      verifyPage("octocat", "", null, "CLI approved. Return to your terminal.", true),
      errorPage("octocat", "Something went wrong", "Try again shortly."),
    ]
    for (const page of pages) {
      expect(page.value).not.toMatch(/[\u00b7\u30fb\u2014]/u)
    }
  })
})
