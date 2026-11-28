import {
  type Account,
  type PingResult,
  type Plan,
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
  owner: Account
  account: Account
  registeredAt: number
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

export interface Usage {
  week: string
  count: number
  free: number
  delaySeconds: number
  sponsor: boolean
  maintainer: boolean
  delayed: boolean
  hasSecret: boolean
}

export interface Overview {
  registration: { endpoint: string; owner: Account; registeredAt: number } | null
  queue: { size: number; nextAt: number | null }
  records: DeliveryRecord[]
}

export interface Owner {
  decide(run: RunRecord, now: number): Promise<Plan & { noticeText: string | null }>
  secret(): Promise<string | null>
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

function isRegistration(value: unknown): value is Registration {
  return typeof value === "object" && value !== null && "owner" in value && "endpoint" in value
}

export class UserCore {
  constructor(
    private store: Store,
    private settings: Settings,
    private isSponsor: (account: Account) => Promise<boolean>,
  ) {}

  async ensureSecret(account: Account): Promise<{ secret: string; created: boolean }> {
    await this.store.put("account", account)
    const existing = await this.store.get<string>("secret")
    if (existing) return { secret: existing, created: false }
    const secret = newSecret()
    await this.store.put("secret", secret)
    return { secret, created: true }
  }

  async rotate(account: Account): Promise<string> {
    await this.store.put("account", account)
    const secret = newSecret()
    await this.store.put("secret", secret)
    return secret
  }

  async secret(): Promise<string | null> {
    return (await this.store.get<string>("secret")) ?? null
  }

  async decide(run: RunRecord, now: number): Promise<Plan & { noticeText: string | null }> {
    const week = weekOf(now)
    const countBefore = (await this.store.get<number>(`count:${week}`)) ?? 0
    const noticed = (await this.store.get<boolean>(`noticed:${week}`)) ?? false
    const decided = plan({
      run,
      countBefore,
      sponsor: await this.paid(),
      free: this.settings.free,
      delaySeconds: this.settings.delaySeconds,
      noticed,
      now,
    })
    await this.store.put(`count:${week}`, decided.count)
    if (decided.notice) await this.store.put(`noticed:${week}`, true)
    return {
      ...decided,
      noticeText: decided.notice
        ? noticeText(this.settings.maintainer, this.settings.free, this.settings.delaySeconds)
        : null,
    }
  }

  async usage(account: Account, now: number): Promise<Usage> {
    await this.store.put("account", account)
    const week = weekOf(now)
    const count = (await this.store.get<number>(`count:${week}`)) ?? 0
    const maintainer = this.isMaintainer(account)
    const sponsor = maintainer || (await this.isSponsor(account))
    return {
      week,
      count,
      free: this.settings.free,
      delaySeconds: this.settings.delaySeconds,
      sponsor,
      maintainer,
      delayed: !sponsor && count > this.settings.free,
      hasSecret: (await this.store.get<string>("secret")) !== undefined,
    }
  }

  private async paid(): Promise<boolean> {
    const account = await this.store.get<Account>("account")
    if (!account) return false
    return this.isMaintainer(account) || (await this.isSponsor(account))
  }

  private isMaintainer(account: Account): boolean {
    return account.login.toLowerCase() === this.settings.maintainer.toLowerCase()
  }
}

/** One GitHub App installation: its endpoint, its owner, its queue and its records. */
export class InstallationCore {
  constructor(
    private store: Store,
    private owner: (account: Account) => Owner,
    private send: Send,
  ) {}

  async register(endpoint: string, owner: Account, account: Account, now: number): Promise<void> {
    await this.store.put("registration", {
      endpoint,
      owner,
      account,
      registeredAt: now,
    } satisfies Registration)
  }

  /** Change the endpoint. Return false when nothing is registered. */
  async setEndpoint(endpoint: string): Promise<boolean> {
    const registration = await this.registration()
    if (!registration) return false
    await this.store.put("registration", { ...registration, endpoint })
    return true
  }

  async unregister(): Promise<void> {
    await this.store.delete("registration")
    for (const prefix of ["q:", "r:"]) {
      for (const key of (await this.store.list({ prefix })).keys()) await this.store.delete(key)
    }
  }

  /** Queue a run for delivery. Return false when the installation has no endpoint. */
  async accept(delivery: string, run: RunRecord, now: number): Promise<boolean> {
    const registration = await this.registration()
    if (!registration) return false
    const decided = await this.owner(registration.owner).decide(run, now)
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
      delivery: { delivery, run, delayed: decided.delayed, notice: decided.noticeText },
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
    const registration = await this.registration()
    const secret = registration ? await this.owner(registration.owner).secret() : null
    const queued = await this.store.list<Queued>({ prefix: "q:" })
    let next: number | null = null
    for (const [key, item] of queued) {
      const dueAt = Number(key.split(":")[1])
      if (dueAt > now) {
        next = next === null ? dueAt : Math.min(next, dueAt)
        continue
      }
      await this.store.delete(key)
      if (!registration || secret === null) continue
      const body = JSON.stringify(item.delivery)
      const sent = await this.send(registration.endpoint, body, {
        "Content-Type": "application/json",
        "X-Lookout-Signature-256": await sign(secret, body),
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
    const registration = await this.registration()
    if (!registration) return { ok: false, status: null, reason: "nothing is registered" }
    const secret = await this.owner(registration.owner).secret()
    if (secret === null) return { ok: false, status: null, reason: "there is no relay secret" }
    const body = JSON.stringify({ delivery: `ping-${crypto.randomUUID()}` })
    const sent = await this.send(registration.endpoint, body, {
      "Content-Type": "application/json",
      "X-Lookout-Event": "ping",
      "X-Lookout-Signature-256": await sign(secret, body),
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

  async overview(): Promise<Overview> {
    const registration = await this.registration()
    const queued = await this.store.list<Queued>({ prefix: "q:" })
    const firstKey = queued.keys().next().value
    const records = [...(await this.store.list<DeliveryRecord>({ prefix: "r:" })).values()]
    return {
      registration: registration
        ? {
            endpoint: registration.endpoint,
            owner: registration.owner,
            registeredAt: registration.registeredAt,
          }
        : null,
      queue: {
        size: queued.size,
        nextAt: firstKey === undefined ? null : Number(firstKey.split(":")[1]),
      },
      records: records.toReversed(),
    }
  }

  private async registration(): Promise<Registration | null> {
    const value = await this.store.get<unknown>("registration")
    return isRegistration(value) ? value : null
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
