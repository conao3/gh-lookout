import type { Account } from "./lib.ts"

export interface Store {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  list<T>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export interface TransactionalStore extends Store {
  transaction<T>(action: (store: Store) => Promise<T>): Promise<T>
}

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
