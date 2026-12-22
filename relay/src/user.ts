import { type OAuthTokens, type StoredInstallation, asGitHubError } from "./github.ts"
import {
  type Account,
  type RunRecord,
  DAY,
  RequestError,
  randomHex,
  tokenHash,
  weekOf,
} from "./lib.ts"
import { deleteKeys, type Store, type TransactionalStore } from "./core.ts"

interface OAuth extends OAuthTokens {
  version: string
}

export interface CliToken {
  label: string
  createdAt: number
  lastUsedAt: number | null
}

interface SavedToken extends CliToken {
  hash: string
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
}

interface UserServices {
  isSponsor(account: Account): Promise<boolean>
  refreshToken(token: string): Promise<OAuthTokens>
  repoAccess(repo: string, token: string): Promise<{ private: boolean } | null>
  installations(token: string): Promise<StoredInstallation[]>
}

async function clearPrefix(store: Store, prefix: string) {
  await deleteKeys(store, [...(await store.list({ prefix })).keys()])
}

async function pruneExpiredAccess(store: Store, version: string | undefined, now: number) {
  const entries = await store.list<{ at: number; allowed: boolean; version: string }>({
    prefix: "access:repo:",
  })
  const expired: string[] = []
  for (const [key, entry] of entries) {
    if (
      !version ||
      entry.version !== version ||
      now - entry.at >= (entry.allowed ? DAY : 600_000)
    ) {
      expired.push(key)
    }
  }
  await deleteKeys(store, expired)
}

export class UserCore {
  private refreshing: Promise<OAuth | undefined> | undefined

  constructor(
    private store: TransactionalStore,
    private settings: Settings,
    private services: UserServices,
  ) {}

  async signIn(
    account: Account,
    tokens: OAuthTokens,
    installations: StoredInstallation[],
    now: number,
  ) {
    await this.store.transaction(async (store) => {
      await store.put("account", account)
      await store.put("oauth", { ...tokens, version: crypto.randomUUID() } satisfies OAuth)
      await store.put("installations", installations)
      await store.put("installationsAt", now)
      await clearPrefix(store, "access:")
    })
  }

  async createToken(label: string, now: number) {
    const account = await this.store.get<Account>("account")
    if (!account || !(await this.store.get("oauth"))) return null
    const id = randomHex(8)
    const token = `lkt_${account.id}_${id}_${randomHex(32)}`
    const hash = await tokenHash(token)
    return this.store.transaction(async (store) => {
      if (!(await store.get("oauth"))) return null
      const tokens = await store.list<SavedToken>({ prefix: "tok:" })
      if (tokens.size >= 20) return null
      await store.put(`tok:${id}`, {
        hash,
        label,
        createdAt: now,
        lastUsedAt: null,
      } satisfies SavedToken)
      return { token, login: account.login, id }
    })
  }

  async verifyToken(id: string, token: string, now: number): Promise<Account | undefined> {
    const hash = await tokenHash(token)
    return this.store.transaction(async (store) => {
      const key = `tok:${id}`
      const saved = await store.get<SavedToken>(key)
      if (!saved) return undefined
      let difference = 0
      for (let i = 0; i < hash.length; i++)
        difference |= hash.charCodeAt(i) ^ saved.hash.charCodeAt(i)
      if (difference !== 0) return undefined
      if (saved.lastUsedAt === null || now - saved.lastUsedAt >= 60_000) {
        await store.put(key, { ...saved, lastUsedAt: now })
      }
      return store.get<Account>("account")
    })
  }

  async hasToken(id: string): Promise<boolean> {
    return (await this.store.get(`tok:${id}`)) !== undefined
  }

  async listTokens() {
    const tokens = await this.store.list<SavedToken>({ prefix: "tok:" })
    return [...tokens]
      .map(([key, { label, createdAt, lastUsedAt }]) => ({
        id: key.slice(4),
        label,
        createdAt,
        lastUsedAt,
      }))
      .toSorted((a, b) => b.createdAt - a.createdAt)
  }

  async revokeToken(id: string) {
    await this.store.delete(`tok:${id}`)
  }

  async revokeAllTokens() {
    await this.store.transaction((store) => clearPrefix(store, "tok:"))
  }

  async revokeAuthorization() {
    await this.store.transaction((store) => this.clearAuthorization(store))
  }

  async disconnect() {
    await this.store.transaction(async (store) => {
      await this.clearAuthorization(store)
      await clearPrefix(store, "tok:")
      await store.delete("watchedOwners")
    })
  }

  private async clearAuthorization(store: Store) {
    await store.delete("oauth")
    await store.delete("installations")
    await store.delete("installationsAt")
    await clearPrefix(store, "access:")
  }

  async getFreshUserToken(now: number): Promise<string | null> {
    const oauth = await this.store.get<OAuth>("oauth")
    if (!oauth) return null
    if (oauth.accessExpiresAt === null || oauth.accessExpiresAt > now + 60_000)
      return oauth.accessToken
    if (!oauth.refreshToken || (oauth.refreshExpiresAt !== null && oauth.refreshExpiresAt <= now))
      return null
    this.refreshing ??= this.refresh(oauth).finally(() => {
      this.refreshing = undefined
    })
    return (await this.refreshing)?.accessToken ?? null
  }

  private async refresh(oauth: OAuth): Promise<OAuth | undefined> {
    if (!oauth.refreshToken) return undefined
    let tokens: OAuthTokens
    try {
      tokens = await this.services.refreshToken(oauth.refreshToken)
    } catch (error) {
      const gh = asGitHubError(error)
      if (!gh || gh.kind !== "auth") throw error
      return this.store.transaction(async (store) => {
        const current = await store.get<OAuth>("oauth")
        if (current?.version !== oauth.version) return current
        await this.clearAuthorization(store)
        return undefined
      })
    }
    return this.store.transaction(async (store) => {
      const current = await store.get<OAuth>("oauth")
      if (current?.version !== oauth.version) return current
      const updated = { ...tokens, version: crypto.randomUUID() }
      await store.put("oauth", updated)
      return updated
    })
  }

  async canAccessRepo(repo: string, now: number): Promise<boolean> {
    const key = `access:repo:${repo.toLowerCase()}`
    let lastAllowed = false
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getFreshUserToken(now)
      const oauth = await this.store.get<OAuth>("oauth")
      if (!token) return false
      if (!oauth || oauth.accessToken !== token) {
        if (attempt === 0 && oauth) continue
        return false
      }
      const cached = await this.store.get<{ at: number; allowed: boolean; version: string }>(key)
      if (cached?.version === oauth.version && now - cached.at < (cached.allowed ? DAY : 600_000)) {
        return cached.allowed
      }
      let allowed: boolean
      try {
        allowed = (await this.services.repoAccess(repo, token)) !== null
      } catch (error) {
        const gh = asGitHubError(error)
        if (gh?.status === 401) {
          if (
            attempt === 0 &&
            oauth.refreshToken &&
            (oauth.refreshExpiresAt === null || oauth.refreshExpiresAt > now)
          ) {
            this.refreshing ??= this.refresh(oauth).finally(() => {
              this.refreshing = undefined
            })
            if (await this.refreshing) continue
          }
          await this.store.transaction(async (store) => {
            if ((await store.get<OAuth>("oauth"))?.version === oauth.version) {
              await this.clearAuthorization(store)
            }
          })
          return false
        }
        throw error
      }
      lastAllowed = allowed
      const saved = await this.store.transaction(async (store) => {
        const current = await store.get<OAuth>("oauth")
        if (!current) return false
        if (current.version !== oauth.version) return null
        await pruneExpiredAccess(store, oauth.version, now)
        await store.put(key, { allowed, at: now, version: oauth.version })
        return allowed
      })
      if (saved !== null) return saved
    }
    return (await this.store.get<OAuth>("oauth")) ? lastAllowed : false
  }

  async recordWatchedOwner(owner: string) {
    await this.store.transaction(async (store) => {
      const previous = (await store.get<string[]>("watchedOwners")) ?? []
      await store.put(
        "watchedOwners",
        [owner, ...previous.filter((name) => name !== owner)].slice(0, 10),
      )
    })
  }

  async statusOwners(now: number): Promise<string[]> {
    let installations = (await this.store.get<StoredInstallation[]>("installations")) ?? []
    const checked = (await this.store.get<number>("installationsAt")) ?? 0
    if (now - checked >= DAY) {
      try {
        const token = await this.getFreshUserToken(now)
        if (token) {
          installations = await this.services.installations(token)
          await this.store.transaction(async (store) => {
            if ((await store.get<OAuth>("oauth"))?.accessToken !== token) return
            await store.put("installations", installations)
            await store.put("installationsAt", now)
          })
        }
      } catch {
        // Keep using the last owner list. Each private repository has its own access check.
      }
    }
    const watched = (await this.store.get<string[]>("watchedOwners")) ?? []
    return [
      ...new Set([...watched, ...installations.map(({ account }) => account.login.toLowerCase())]),
    ].slice(0, 10)
  }

  async recordWaitCompleted(runs: RunRecord[], now: number): Promise<number> {
    const account = await this.store.get<Account>("account")
    if (!account) throw new RequestError(401, "Sign in again")
    const week = weekOf(now)
    const completed = runs.filter((run) => run.status === "completed")
    const overQuota = await this.store.transaction(async (store) => {
      const previous = await store.get<{
        week: string
        count: number
        noticed: boolean
        carryNoticeWeek?: string
      }>("usage")
      const carryNoticeWeek =
        previous &&
        previous.week !== week &&
        !previous.noticed &&
        previous.count > this.settings.free
          ? previous.week
          : previous?.week === week
            ? previous.carryNoticeWeek
            : undefined
      const usage =
        previous?.week === week
          ? previous
          : { week, count: 0, noticed: false, ...(carryNoticeWeek ? { carryNoticeWeek } : {}) }
      if (previous && previous.week !== week) {
        await clearPrefix(store, "completed:")
        const oauth = await store.get<OAuth>("oauth")
        await pruneExpiredAccess(store, oauth?.version, now)
      }
      let delayed = false
      for (const run of completed) {
        const key = `completed:${run.repo.toLowerCase()}:${run.run_id}:${run.run_attempt}`
        let ordinal = await store.get<number>(key)
        if (ordinal === undefined) {
          ordinal = ++usage.count
          await store.put(key, ordinal)
        }
        delayed ||= ordinal > this.settings.free
      }
      if (completed.length) await store.put("usage", usage)
      return delayed
    })
    if (!overQuota || account.login.toLowerCase() === this.settings.maintainer.toLowerCase())
      return 0
    return (await this.services.isSponsor(account)) ? 0 : this.settings.delaySeconds
  }

  async takeNotice(now: number): Promise<string | null> {
    const message = `Your account passed ${this.settings.free} completed runs this week. Results are delayed by ${Math.round(this.settings.delaySeconds / 60)} minutes. Sponsor https://github.com/sponsors/${this.settings.maintainer} to remove the delay.`
    return this.store.transaction(async (store) => {
      const usage = await store.get<{
        week: string
        count: number
        noticed: boolean
        carryNoticeWeek?: string
      }>("usage")
      if (!usage) return null
      const targetWeek = weekOf(now)
      if (usage.week === targetWeek && !usage.noticed) {
        await store.put("usage", { ...usage, noticed: true })
        return message
      }
      if (usage.carryNoticeWeek === targetWeek) {
        const { carryNoticeWeek: _, ...rest } = usage
        await store.put("usage", rest)
        return message
      }
      return null
    })
  }

  async usage(now: number): Promise<Usage> {
    const account = await this.store.get<Account>("account")
    const week = weekOf(now)
    const saved = await this.store.get<{ week: string; count: number; noticed: boolean }>("usage")
    const count = saved?.week === week ? saved.count : 0
    const maintainer =
      account !== undefined &&
      account.login.toLowerCase() === this.settings.maintainer.toLowerCase()
    const sponsor =
      maintainer || (account !== undefined && (await this.services.isSponsor(account)))
    return {
      week,
      count,
      free: this.settings.free,
      delaySeconds: this.settings.delaySeconds,
      sponsor,
      maintainer,
      delayed: !sponsor && count > this.settings.free,
    }
  }
}
