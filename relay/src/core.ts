import {
  type Account,
  type RelayDelivery,
  type RunRecord,
  monthOf,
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
  list<T>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
}

export interface Registration {
  endpoint: string
  secret: string
  account: Account
}

interface Queued {
  delivery: RelayDelivery
  attempts: number
  firstAt: number
}

export interface Settings {
  free: number
  delaySeconds: number
  maintainer: string
}

/** One GitHub App installation: its endpoint, its monthly count and its delivery queue. */
export class InstallationCore {
  constructor(
    private store: Store,
    private settings: Settings,
    private isSponsor: (account: Account) => Promise<boolean>,
    private post: (url: string, body: string, signature: string) => Promise<boolean>,
  ) {}

  async register(endpoint: string, account: Account): Promise<string> {
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    const secret = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
    await this.store.put("registration", { endpoint, secret, account } satisfies Registration)
    return secret
  }

  async unregister(): Promise<void> {
    await this.store.delete("registration")
    for (const key of (await this.store.list({ prefix: "q:" })).keys()) await this.store.delete(key)
  }

  /** Queue a run for delivery. Return false when the installation has no endpoint. */
  async accept(delivery: string, run: RunRecord, account: Account, now: number): Promise<boolean> {
    const registration = await this.store.get<Registration>("registration")
    if (!registration) return false
    const month = monthOf(now)
    const countBefore = (await this.store.get<number>(`count:${month}`)) ?? 0
    const sponsor = await this.isSponsor(account)
    const noticed = (await this.store.get<boolean>(`noticed:${month}`)) ?? false
    const decided = plan({
      run,
      countBefore,
      sponsor,
      free: this.settings.free,
      delaySeconds: this.settings.delaySeconds,
      noticed,
      now,
    })
    await this.store.put(`count:${month}`, decided.count)
    if (decided.notice) await this.store.put(`noticed:${month}`, true)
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
      const ok = await this.post(registration.endpoint, body, await sign(registration.secret, body))
      if (ok) continue
      const attempts = item.attempts + 1
      const wait = retryAfter(attempts, item.firstAt, now)
      if (wait === null) continue
      const retryAt = now + wait * 1000
      await this.store.put(queueKey(retryAt, item.delivery.delivery), { ...item, attempts })
      next = next === null ? retryAt : Math.min(next, retryAt)
    }
    if (next !== null) await this.store.setAlarm(next)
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
