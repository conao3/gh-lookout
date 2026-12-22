import type { Account } from "./lib.ts"

export interface Store {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string | string[]): Promise<boolean | number>
  list<T>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export const DELETE_BATCH_SIZE = 128

export async function deleteKeys(store: Store, keys: readonly string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    const chunk = keys.slice(i, i + DELETE_BATCH_SIZE)
    if (chunk.length === 1 && chunk[0] !== undefined) {
      await store.delete(chunk[0])
    } else if (chunk.length > 1) {
      await store.delete(chunk)
    }
  }
}

export interface TransactionalStore extends Store {
  transaction<T>(action: (store: Store) => Promise<T>): Promise<T>
}

const SPONSOR_TTL = 24 * 3600 * 1000

interface SponsorEntry {
  value: boolean
  at: number
}

export class SponsorsCore {
  constructor(
    private store: Store,
    private check: (account: Account) => Promise<boolean>,
  ) {}

  async record(account: Account, active: boolean, now = Date.now()): Promise<void> {
    await this.store.put(`sponsor:${account.id}`, { value: active, at: now } satisfies SponsorEntry)
    await this.store.delete(`check:${account.id}`)
  }

  async isSponsor(account: Account, now: number): Promise<boolean> {
    const sponsorKey = `sponsor:${account.id}`
    const rawRecorded = await this.store.get<boolean | SponsorEntry>(sponsorKey)
    let recorded: SponsorEntry | undefined
    if (typeof rawRecorded === "boolean") {
      recorded = { value: rawRecorded, at: now }
      await this.store.put(sponsorKey, recorded)
      return recorded.value
    }
    if (rawRecorded !== undefined) {
      recorded = rawRecorded
      if (now - recorded.at < SPONSOR_TTL) return recorded.value
    }
    const cached = await this.store.get<SponsorEntry>(`check:${account.id}`)
    if (cached && (!recorded || cached.at >= recorded.at) && now - cached.at < SPONSOR_TTL) {
      return cached.value
    }
    const fallback =
      recorded && cached
        ? recorded.at >= cached.at
          ? recorded.value
          : cached.value
        : (recorded?.value ?? cached?.value ?? false)
    let value: boolean
    try {
      value = await this.check(account)
    } catch {
      return fallback
    }
    await this.store.put(`check:${account.id}`, { value, at: now } satisfies SponsorEntry)
    if (recorded && now - recorded.at >= SPONSOR_TTL) {
      await this.store.delete(sponsorKey)
    }
    return value
  }
}
