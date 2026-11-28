import { describe, expect, test } from "vite-plus/test"
import * as z from "zod"
import { InstallationCore, SponsorsCore, type Store } from "../src/core.ts"
import {
  monthOf,
  parseWorkflowRun,
  plan,
  queueKey,
  retryAfter,
  sign,
  verify,
  type RunRecord,
} from "../src/lib.ts"
import { appJwt, readSession, signSession } from "../src/github.ts"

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

  test("queue keys sort by due time and months are UTC", () => {
    expect(queueKey(9, "a") < queueKey(10, "a")).toBe(true)
    expect(monthOf(Date.UTC(2026, 0, 31, 23, 59))).toBe("2026-01")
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
      async (url, body, signature) => {
        posts.push({ url, body, signature })
        return true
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
        return true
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
      async () => up,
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
