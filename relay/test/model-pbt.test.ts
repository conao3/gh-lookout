import { describe, expect, it } from "vite-plus/test"
import { latest, passedConclusion, verdict, type Run } from "../src/_lean/Lookout/Model.ts"
import type { Store, TransactionalStore } from "../src/core.ts"
import { seconds, type RunRecord } from "../src/lib.ts"
import { OwnerCore, type OwnerHost } from "../src/owner.ts"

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

class LexMemory implements TransactionalStore {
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

class PbtSocket {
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

// Deterministic xorshift32 PRNG for reproducible property-based tests.
function createRng(seed: number) {
  let state = seed >>> 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x1_0000_0000
  }
}

describe("Memory UTF-8 lexicographic ordering and Lean <-> TypeScript boundary PBT", () => {
  it("lists keys in UTF-8 code-unit lexicographic order regardless of insertion order", async () => {
    const store = new LexMemory()
    // Note: U+FF00 (UTF-8 EF BC 80) precedes U+1F600 (UTF-8 F0 9F 98 80) in UTF-8 byte order,
    // unlike JavaScript UTF-16 code-unit order where surrogate 0xD83D precedes 0xFF00.
    for (const key of [
      "item:\u{1F600}",
      "item:\uFF00",
      "item:z",
      "item:10",
      "item:a",
      "item:2",
      "item:A",
    ]) {
      await store.put(key, key)
    }
    expect([...(await store.list({ prefix: "item:" })).keys()]).toEqual([
      "item:10",
      "item:2",
      "item:A",
      "item:a",
      "item:z",
      "item:\uFF00",
      "item:\u{1F600}",
    ])
    expect([...(await store.list({ prefix: "item:", limit: 3 })).keys()]).toEqual([
      "item:10",
      "item:2",
      "item:A",
    ])
  })

  it("has zero millisecond-to-second truncation drift between OwnerCore alarm scheduling and Lean verdict", async () => {
    const rand = createRng(0x2026_1222)
    const repo = "Example/Pbt"
    const sha = "e".repeat(40)
    const baseMs = Date.parse("2026-11-30T12:00:00Z")

    for (let trial = 0; trial < 120; trial++) {
      const store = new LexMemory()
      const sockets: PbtSocket[] = []
      const host: OwnerHost = {
        sockets: (t) => sockets.filter((s) => !t || s.tag === t),
        upgrade: (t, w) => {
          const s = new PbtSocket(t)
          s.serializeAttachment(w)
          sockets.push(s)
          return { socket: s, response: new Response(null, { status: 200 }) }
        },
      }
      // Pick arbitrary sub-second offsets (0..999ms) for event arrival and wait start!
      let nowMs = baseMs + Math.floor(rand() * 1000)
      const core = () =>
        new OwnerCore(
          store,
          host,
          {
            installation: async () => 55,
            canAccessRepo: async () => true,
            hasToken: async () => true,
            userToken: async () => "ghu_pbt",
            recordWaitCompleted: async () => 0,
            takeNotice: async () => null,
            createToken: async () => null,
          },
          () => nowMs,
        )

      const emptyCase = rand() < 0.35
      if (!emptyCase) {
        const count = 1 + Math.floor(rand() * 5)
        for (let i = 0; i < count; i++) {
          const runId = 1 + Math.floor(rand() * 3)
          const attempt = 1 + Math.floor(rand() * 3)
          const conclusion = rand() < 0.7 ? "success" : "failure"
          const record: RunRecord = {
            repo,
            run_id: runId,
            run_attempt: attempt,
            head_sha: sha,
            head_branch: "main",
            workflow: `WF-${runId}`,
            event: "push",
            status: "completed",
            conclusion,
            html_url: `https://github.com/${repo}/actions/runs/${runId}`,
            updated_at: seconds(nowMs),
          }
          await core().workflow(`d-${trial}-${i}`, record, 55, false)
          nowMs += Math.floor(rand() * 400)
        }
      }

      // Advance less than settle/no_ci so verdict starts as pending.
      nowMs += Math.floor(rand() * 5000)
      const waitStartSec = seconds(nowMs)
      await core().wait(
        { userId: 12, tokenId: "tok" },
        { repo, sha, since: waitStartSec, timeout: 1800 },
        nowMs,
      )
      expect(sockets[0]?.messages[0]).toMatchObject({ type: "waiting" })
      // The scheduled alarm (excluding daily pruneAt) must wake and transition out of pending on the exact alarm millisecond!
      const scheduledAt = store.alarm
      expect(scheduledAt).not.toBeNull()
      if (scheduledAt === null) continue
      expect(scheduledAt).toBeGreaterThan(nowMs)
      expect(scheduledAt).toBeLessThanOrEqual(nowMs + 121_000)

      nowMs = scheduledAt
      await core().alarm()
      expect(sockets[0]?.messages[1]).toMatchObject({
        type: "result",
        commit: {
          outcome: emptyCase ? "no_ci" : expect.stringMatching(/^(succeeded|failed)$/),
        },
      })
    }
  })

  it("satisfies the (run_id, run_attempt) deduplication and latest-attempt invariants across random delivery streams", async () => {
    const rand = createRng(0x5eed_cafe)
    const repo = "Example/Dedup"
    const sha = "f".repeat(40)
    const statuses = ["requested", "in_progress", "completed"] as const
    const conclusions = ["success", "skipped", "neutral", "failure"] as const

    for (let trial = 0; trial < 60; trial++) {
      const store = new LexMemory()
      let nowMs = Date.parse("2026-11-30T12:00:00Z")
      const core = new OwnerCore(
        store,
        {
          sockets: () => [],
          upgrade: () => {
            throw new Error("unused")
          },
        },
        {
          installation: async () => 55,
          canAccessRepo: async () => true,
          hasToken: async () => true,
          userToken: async () => null,
          recordWaitCompleted: async () => 0,
          takeNotice: async () => null,
          createToken: async () => null,
        },
        () => nowMs,
      )

      const count = 3 + Math.floor(rand() * 10)
      for (let i = 0; i < count; i++) {
        const runId = 1 + Math.floor(rand() * 4)
        const attempt = 1 + Math.floor(rand() * 3)
        const status = statuses[Math.floor(rand() * statuses.length)] ?? "completed"
        const conclusion =
          status === "completed"
            ? (conclusions[Math.floor(rand() * conclusions.length)] ?? "success")
            : null
        await core.workflow(
          `deliv-${trial}-${i}`,
          {
            repo,
            run_id: runId,
            run_attempt: attempt,
            head_sha: sha,
            head_branch: "main",
            workflow: `W-${runId}`,
            event: "push",
            status,
            conclusion,
            html_url: `https://github.com/${repo}/actions/runs/${runId}`,
            updated_at: seconds(nowMs),
          },
          55,
          false,
        )
        if (rand() < 0.5) nowMs += 1000
      }

      const [commit] = await core.status(12, repo, sha)
      if (!commit) throw new Error("expected commit")
      const ids = commit.runs.map((r) => r.run_id)
      // At most one latest attempt per run_id in OwnerCore.runs!
      expect(new Set(ids).size).toBe(ids.length)

      // Lean latest() and verdict() agree with OwnerCore.status outcome.
      const leanRuns: Run[] = commit.runs.map((r) => ({
        id: BigInt(r.run_id),
        attempt: BigInt(r.run_attempt),
        completed: r.status === "completed",
        passed: passedConclusion(r.conclusion ?? ""),
        actionRequired: r.status === "action_required" || r.conclusion === "action_required",
      }))
      expect(latest(leanRuns)).toHaveLength(commit.runs.length)
      const expectedVerdict = verdict(
        leanRuns,
        seconds(nowMs),
        seconds(nowMs),
        commit.updated_at,
        30,
        120,
      )
      const expectedOutcome =
        expectedVerdict === "noCi"
          ? "no_ci"
          : expectedVerdict === "actionRequired"
            ? "action_required"
            : expectedVerdict
      expect(commit.outcome).toBe(expectedOutcome)
    }
  })
})
