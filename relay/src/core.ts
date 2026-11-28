import {
  type Account,
  type PingResult,
  type RelayDelivery,
  type RunRecord,
  weekOf,
  noticeText,
  plan,
  queueKey,
  retryAfter,
  sign,
} from "./lib.ts"

/** The part of Durable Object storage the cores use. */
export interface Store {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  list<T>(options: { prefix: string; limit?: number; reverse?: boolean }): Promise<Map<string, T>>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
}

export interface Registration {
  endpoint: string
  secret: string
  account: Account
  registeredAt?: number
}

/** What a POST to the daemon returned: its HTTP status and body, or why it could not be sent. */
export type SendResult = { status: number; body: string } | { error: string }

export type Send = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<SendResult>

interface Queued {
  delivery: RelayDelivery
  attempts: number
  firstAt: number
  record: string
}

export type DeliveryResult = "queued" | "delivered" | "retrying" | "dropped"

/** One forwarded run, as the account page lists it. */
export interface DeliveryRecord {
  delivery: string
  receivedAt: number
  repo: string
  sha: string
  workflow: string
  status: string
  delayed: boolean
  attempts: number
  result: DeliveryResult
  dueAt: number
  httpStatus: number | null
}

export interface Settings {
  free: number
  delaySeconds: number
  maintainer: string
}

/** Everything the account page shows for one installation. */
export interface Overview {
  registration: { endpoint: string; registeredAt: number | null } | null
  week: string
  count: number
  free: number
  delaySeconds: number
  sponsor: boolean
  maintainer: boolean
  delayed: boolean
  queue: { size: number; nextAt: number | null }
  records: DeliveryRecord[]
}

/** How many delivery records an installation keeps. */
export const RECORD_LIMIT = 50

const recordKey = (receivedAt: number, delivery: string) =>
  `r:${String(receivedAt).padStart(15, "0")}:${delivery}`

function newSecret(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** One GitHub App installation: its endpoint, its weekly count, its queue and its records. */
export class InstallationCore {
  constructor(
    private store: Store,
    private settings: Settings,
    private isSponsor: (account: Account) => Promise<boolean>,
    private send: Send,
  ) {}

  async register(endpoint: string, account: Account, now = Date.now()): Promise<string> {
    const secret = newSecret()
    await this.store.put("registration", {
      endpoint,
      secret,
      account,
      registeredAt: now,
    } satisfies Registration)
    return secret
  }

  /** Change the endpoint and keep the secret. Return false when nothing is registered. */
  async setEndpoint(endpoint: string): Promise<boolean> {
    const registration = await this.store.get<Registration>("registration")
    if (!registration) return false
    await this.store.put("registration", { ...registration, endpoint })
    return true
  }

  /** Replace the secret; the old one stops working at once. Return null when nothing is registered. */
  async rotate(): Promise<string | null> {
    const registration = await this.store.get<Registration>("registration")
    if (!registration) return null
    const secret = newSecret()
    await this.store.put("registration", { ...registration, secret })
    return secret
  }

  async unregister(): Promise<void> {
    await this.store.delete("registration")
    for (const prefix of ["q:", "r:"]) {
      for (const key of (await this.store.list({ prefix })).keys()) await this.store.delete(key)
    }
  }

  /** Queue a run for delivery. Return false when the installation has no endpoint. */
  async accept(delivery: string, run: RunRecord, account: Account, now: number): Promise<boolean> {
    const registration = await this.store.get<Registration>("registration")
    if (!registration) return false
    const week = weekOf(now)
    const countBefore = (await this.store.get<number>(`count:${week}`)) ?? 0
    const sponsor = this.isMaintainer(account) || (await this.isSponsor(account))
    const noticed = (await this.store.get<boolean>(`noticed:${week}`)) ?? false
    const decided = plan({
      run,
      countBefore,
      sponsor,
      free: this.settings.free,
      delaySeconds: this.settings.delaySeconds,
      noticed,
      now,
    })
    await this.store.put(`count:${week}`, decided.count)
    if (decided.notice) await this.store.put(`noticed:${week}`, true)
    const record = recordKey(now, delivery)
    await this.store.put(record, {
      delivery,
      receivedAt: now,
      repo: run.repo,
      sha: run.head_sha,
      workflow: run.workflow,
      status: run.status,
      delayed: decided.delayed,
      attempts: 0,
      result: "queued",
      dueAt: decided.dueAt,
      httpStatus: null,
    } satisfies DeliveryRecord)
    await this.trimRecords()
    const item: Queued = {
      delivery: {
        delivery,
        run,
        delayed: decided.delayed,
        notice: decided.notice
          ? noticeText(this.settings.maintainer, this.settings.free, this.settings.delaySeconds)
          : null,
      },
      attempts: 0,
      firstAt: now,
      record,
    }
    await this.store.put(queueKey(decided.dueAt, delivery), item)
    await this.schedule(decided.dueAt)
    return true
  }

  /** Deliver every queued run that is due, and schedule the next one. */
  async drain(now: number): Promise<void> {
    const registration = await this.store.get<Registration>("registration")
    const queued = await this.store.list<Queued>({ prefix: "q:" })
    let next: number | null = null
    for (const [key, item] of queued) {
      const dueAt = Number(key.split(":")[1])
      if (dueAt > now) {
        next = next === null ? dueAt : Math.min(next, dueAt)
        continue
      }
      await this.store.delete(key)
      if (!registration) continue
      const body = JSON.stringify(item.delivery)
      const sent = await this.send(registration.endpoint, body, {
        "Content-Type": "application/json",
        "X-Lookout-Signature-256": await sign(registration.secret, body),
      })
      const attempts = item.attempts + 1
      const httpStatus = "status" in sent ? sent.status : null
      if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
        await this.updateRecord(item.record, { attempts, result: "delivered", httpStatus })
        continue
      }
      const wait = retryAfter(attempts, item.firstAt, now)
      if (wait === null) {
        await this.updateRecord(item.record, { attempts, result: "dropped", httpStatus })
        continue
      }
      const retryAt = now + wait * 1000
      await this.updateRecord(item.record, {
        attempts,
        result: "retrying",
        httpStatus,
        dueAt: retryAt,
      })
      await this.store.put(queueKey(retryAt, item.delivery.delivery), { ...item, attempts })
      next = next === null ? retryAt : Math.min(next, retryAt)
    }
    if (next !== null) await this.store.setAlarm(next)
  }

  /** Send the deliveries that failed before at once; delayed ones keep their time. Return how many. */
  async retryNow(now: number): Promise<number> {
    const queued = await this.store.list<Queued>({ prefix: "q:" })
    let moved = 0
    for (const [key, item] of queued) {
      if (item.attempts === 0) continue
      moved++
      await this.store.delete(key)
      await this.store.put(queueKey(now, item.delivery.delivery), item)
      await this.updateRecord(item.record, { dueAt: now })
    }
    if (moved > 0) await this.store.setAlarm(now)
    return moved
  }

  /** Send a signed test delivery to the daemon and report what it answered. */
  async ping(): Promise<PingResult> {
    const registration = await this.store.get<Registration>("registration")
    if (!registration) return { ok: false, status: null, reason: "nothing is registered" }
    const body = JSON.stringify({ delivery: `ping-${crypto.randomUUID()}` })
    const sent = await this.send(registration.endpoint, body, {
      "Content-Type": "application/json",
      "X-Lookout-Event": "ping",
      "X-Lookout-Signature-256": await sign(registration.secret, body),
    })
    if ("error" in sent) return { ok: false, status: null, reason: sent.error }
    if (sent.status === 200) {
      try {
        const answer: unknown = JSON.parse(sent.body)
        if (
          typeof answer === "object" &&
          answer !== null &&
          "version" in answer &&
          typeof answer.version === "string"
        ) {
          return { ok: true, version: answer.version }
        }
      } catch {}
    }
    return { ok: false, status: sent.status, reason: `HTTP ${sent.status}` }
  }

  async overview(now: number): Promise<Overview> {
    const registration = await this.store.get<Registration>("registration")
    const week = weekOf(now)
    const count = (await this.store.get<number>(`count:${week}`)) ?? 0
    const maintainer = registration ? this.isMaintainer(registration.account) : false
    const sponsor = registration
      ? maintainer || (await this.isSponsor(registration.account))
      : false
    const queued = await this.store.list<Queued>({ prefix: "q:" })
    const firstKey = queued.keys().next().value
    const records = [...(await this.store.list<DeliveryRecord>({ prefix: "r:" })).values()]
    return {
      registration: registration
        ? { endpoint: registration.endpoint, registeredAt: registration.registeredAt ?? null }
        : null,
      week,
      count,
      free: this.settings.free,
      delaySeconds: this.settings.delaySeconds,
      sponsor,
      maintainer,
      delayed: !sponsor && count > this.settings.free,
      queue: {
        size: queued.size,
        nextAt: firstKey === undefined ? null : Number(firstKey.split(":")[1]),
      },
      records: records.toReversed(),
    }
  }

  private isMaintainer(account: Account): boolean {
    return account.login.toLowerCase() === this.settings.maintainer.toLowerCase()
  }

  private async updateRecord(key: string, change: Partial<DeliveryRecord>): Promise<void> {
    const record = await this.store.get<DeliveryRecord>(key)
    if (record) await this.store.put(key, { ...record, ...change })
  }

  private async trimRecords(): Promise<void> {
    const keys = [...(await this.store.list({ prefix: "r:" })).keys()]
    for (const key of keys.slice(0, Math.max(0, keys.length - RECORD_LIMIT))) {
      await this.store.delete(key)
    }
  }

  private async schedule(at: number): Promise<void> {
    const current = await this.store.getAlarm()
    if (current === null || at < current) await this.store.setAlarm(at)
  }
}

/** Who sponsors the maintainer, from the Sponsors webhook and a cached GitHub check. */
export class SponsorsCore {
  constructor(
    private store: Store,
    private check: (account: Account) => Promise<boolean>,
  ) {}

  async record(account: Account, active: boolean): Promise<void> {
    await this.store.put(`sponsor:${account.id}`, active)
  }

  async isSponsor(account: Account, now: number): Promise<boolean> {
    const recorded = await this.store.get<boolean>(`sponsor:${account.id}`)
    if (recorded !== undefined) return recorded
    const cached = await this.store.get<{ value: boolean; at: number }>(`check:${account.id}`)
    if (cached && now - cached.at < 24 * 3600 * 1000) return cached.value
    let value = false
    try {
      value = await this.check(account)
    } catch {
      return cached?.value ?? false
    }
    await this.store.put(`check:${account.id}`, { value, at: now })
    return value
  }
}
