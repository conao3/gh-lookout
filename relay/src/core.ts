import {
  GitHubError,
  type OAuthTokens,
  type RepositoryPage,
  type StoredInstallation,
} from "./github.ts"
import {
  type Account,
  type ParsedWorkflowRun,
  type PingResult,
  type RelayDelivery,
  type RunRecord,
  keyTime,
  noticeText,
  plan,
  queueKey,
  recordKey,
  retryAfter,
  sign,
  timeKey,
  weekOf,
} from "./lib.ts"

export interface Store {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  list<T>(options: { prefix: string; limit?: number; reverse?: boolean }): Promise<Map<string, T>>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export interface TransactionalStore extends Store {
  transaction<T>(action: (store: Store) => Promise<T>): Promise<T>
}

export interface Registration {
  endpoint: string
  owner: Account
  account: Account
  registeredAt: number
}

export type SendResult = { status: number; body: string } | { error: string }

export type Send = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<SendResult>

export type DeliveryResult = "queued" | "delivered" | "retrying" | "dropped" | "cancelled"

interface LegacyRecord {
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

export interface LegacyQueue {
  delivery: RelayDelivery
  attempts: number
  firstAt: number
  record: string
}

export interface LegacyMigration extends Registration {
  installationId: number
  subVersion: number
  legacyQueue: [string, LegacyQueue][]
  legacyRecords: LegacyRecord[]
}

interface Provenance {
  installationId: number
  repoId: number | null
  isPrivate: boolean
  accountId: number
  subVersion: number
}

export interface DeliveryRecord extends LegacyRecord, Provenance {}

interface UserQueued extends RelayDelivery, Provenance {
  attempts: number
  firstAt: number
  recordKey: string
  charged: boolean
  heldForAuth: boolean
  heldForSync: boolean
  notBefore: number
  legacyPublicChecked?: boolean
}

interface EndpointConflict {
  existing: string
  incoming: string
  account: string
}

interface Access {
  repoIds: number[]
  verifiedAt: number
  lastMissRefreshAt: number
  authFailed: boolean
  retryAfterAt: number | null
}

interface Sync {
  page: number
  collected: number[]
  startedAt: number
  dueAt: number
  id: string
}

interface OAuth extends OAuthTokens {
  version: string
}

interface UserServices {
  send: Send
  isSponsor: (account: Account) => Promise<boolean>
  refreshToken: (token: string) => Promise<OAuthTokens>
  repositoriesPage: (
    token: string,
    installationId: number,
    page: number,
    now: number,
  ) => Promise<RepositoryPage>
  legacyRepository: (
    run: RunRecord,
    token: string | null,
    now: number,
  ) => Promise<{ repoId: number; isPrivate: boolean } | null>
  unsubscribe: (installationId: number, account: Account, version: number) => Promise<void>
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
  endpoint: string | null
  endpointConflict: EndpointConflict | null
  authFailed: boolean
  queue: { size: number; nextAt: number | null; failing: boolean }
  records: DeliveryRecord[]
}

export const RECORD_LIMIT = 50
const DAY = 86_400_000
const MAX_WAIT = 3 * DAY
const SEEN_TTL = 7 * DAY
const MISS_INTERVAL = 300_000
const RETRY_WAIT = 60_000

const accessKey = (id: number) => `access:${id}`
const syncKey = (id: number) => `sync:${id}`
const subVersionKey = (id: number) => `sub_ver:${id}`
const suspendedKey = (id: number) => `suspended:${id}`
const removedKey = (id: number) => `removed:${id}`
const seenKey = (id: number, delivery: string) => `seen:${id}:${delivery}`

const emptyAccess = (): Access => ({
  repoIds: [],
  verifiedAt: -Infinity,
  lastMissRefreshAt: -Infinity,
  authFailed: false,
  retryAfterAt: null,
})

function newSecret(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function schedule(store: Store, at: number): Promise<void> {
  const current = await store.getAlarm()
  if (current === null || at < current) await store.setAlarm(at)
}

async function rearm(store: Store, deadlines: Iterable<number>): Promise<void> {
  let next = Infinity
  for (const at of deadlines) next = Math.min(next, at)
  if (next === Infinity) await store.deleteAlarm()
  else await store.setAlarm(next)
}

async function removePrefix(store: Store, prefix: string): Promise<void> {
  for (const key of (await store.list({ prefix })).keys()) await store.delete(key)
}

async function trimRecords(store: Store): Promise<void> {
  const keys = [...(await store.list({ prefix: "r:" })).keys()]
  for (const key of keys.slice(0, Math.max(0, keys.length - RECORD_LIMIT))) await store.delete(key)
}

async function updateRecord(
  store: Store,
  key: string,
  change: Partial<DeliveryRecord>,
): Promise<void> {
  const record = await store.get<DeliveryRecord>(key)
  if (record) await store.put(key, { ...record, ...change })
}

type Authorization = "allow" | "deny" | "hold_auth" | "hold_sync"

type InstallationChange =
  | { kind: "delete" | "suspend" | "unsuspend" }
  | { kind: "removed" | "added"; repoIds: number[] }

export class UserCore {
  private refreshing: Promise<OAuth | undefined> | null = null
  private draining: Promise<void> | null = null
  private sending = new Set<string>()

  constructor(
    private store: TransactionalStore,
    private settings: Settings,
    private services: UserServices,
  ) {}

  async setEndpoint(
    account: Account,
    endpoint: string,
    now: number,
  ): Promise<{ secret: string; created: boolean }> {
    return this.store.transaction(async (store) => {
      await store.put("account", account)
      await store.put("endpoint", endpoint)
      if (await store.delete("endpointConflict")) await this.wakeHeld(store, now)
      const existing = await store.get<string>("secret")
      if (existing) return { secret: existing, created: false }
      const secret = newSecret()
      await store.put("secret", secret)
      return { secret, created: true }
    })
  }

  async rotate(account: Account): Promise<{ secret: string; endpoint: string | null }> {
    return this.store.transaction(async (store) => {
      await store.put("account", account)
      const secret = newSecret()
      await store.put("secret", secret)
      return { secret, endpoint: (await store.get<string>("endpoint")) ?? null }
    })
  }

  async signIn(
    account: Account,
    tokens: OAuthTokens,
    installations: StoredInstallation[],
    now: number,
  ): Promise<void> {
    await this.store.transaction(async (store) => {
      await store.put("account", account)
      await store.put("oauth", { ...tokens, version: crypto.randomUUID() } satisfies OAuth)
      await store.delete("authFailed")
      await store.delete("rateUntil")
      await store.put("installations", installations)
      await removePrefix(store, "access:")
      await removePrefix(store, "sync:")
      for (const { id } of installations) {
        if (!(await store.get<boolean>(suspendedKey(id)))) await this.startSync(store, id, now)
      }
      await this.wakeHeld(store, now)
    })
  }

  async installations(): Promise<StoredInstallation[] | null> {
    return (await this.store.get<StoredInstallation[]>("installations")) ?? null
  }

  async activateSubscription(
    installationId: number,
    version: number,
    now: number,
  ): Promise<boolean> {
    return this.store.transaction(async (store) => {
      const installations = await store.get<StoredInstallation[]>("installations")
      if (
        !installations?.some((entry) => entry.id === installationId) ||
        !(await store.get<string>("endpoint")) ||
        !(await store.get<OAuth>("oauth"))
      )
        return false
      await store.put(subVersionKey(installationId), version)
      await store.delete(suspendedKey(installationId))
      await this.cancel(
        store,
        (item) => item.installationId === installationId && item.subVersion !== version,
      )
      if (!(await store.get<Access>(accessKey(installationId))))
        await this.startSync(store, installationId, now)
      return true
    })
  }

  async revokeInstallation(installationId: number, version: number): Promise<void> {
    await this.store.transaction(async (store) => {
      if ((await store.get<number>(subVersionKey(installationId))) !== version) return
      await store.delete(subVersionKey(installationId))
      await store.delete(accessKey(installationId))
      await store.delete(syncKey(installationId))
      await store.delete(suspendedKey(installationId))
      await store.delete(removedKey(installationId))
      await this.cancel(store, (item) => item.installationId === installationId)
    })
  }

  async installationChanged(
    installationId: number,
    version: number,
    change: InstallationChange,
    now: number,
  ): Promise<void> {
    if (change.kind === "delete") return this.revokeInstallation(installationId, version)
    await this.store.transaction(async (store) => {
      if ((await store.get<number>(subVersionKey(installationId))) !== version) return
      if (change.kind === "suspend" || change.kind === "unsuspend") {
        await store.delete(accessKey(installationId))
        await store.delete(syncKey(installationId))
        if (change.kind === "suspend") {
          await store.put(suspendedKey(installationId), true)
          await this.cancel(
            store,
            (item) => item.installationId === installationId && item.isPrivate,
          )
        } else {
          await store.delete(suspendedKey(installationId))
          await this.startSync(store, installationId, now)
        }
      } else if ("repoIds" in change) {
        const ids = new Set(change.repoIds)
        const removed = new Set(await store.get<number[]>(removedKey(installationId)))
        for (const id of ids) {
          if (change.kind === "removed") removed.add(id)
          else removed.delete(id)
        }
        await store.put(removedKey(installationId), [...removed])
        const access = await store.get<Access>(accessKey(installationId))
        if (change.kind === "removed") {
          if (access) {
            await store.put(accessKey(installationId), {
              ...access,
              repoIds: access.repoIds.filter((id) => !ids.has(id)),
            })
          }
          await this.cancel(
            store,
            (item) =>
              item.installationId === installationId &&
              item.isPrivate &&
              (item.repoId === null || ids.has(item.repoId)),
          )
        }
        await store.delete(syncKey(installationId))
        await this.startSync(store, installationId, now)
      }
    })
  }

  async revokeAuthorization(): Promise<void> {
    await this.store.transaction(async (store) => {
      await this.clearAuthorization(store)
      await store.put("authFailed", true)
      await this.cancel(store, (item) => item.isPrivate)
    })
  }

  async disconnect(now: number): Promise<void> {
    await this.store.transaction(async (store) => {
      await store.put("disconnectedAt", now)
      await store.delete("endpoint")
      await store.delete("endpointConflict")
      await store.delete("authFailed")
      await this.clearAuthorization(store)
      for (const [key, version] of await store.list<number>({ prefix: "sub_ver:" })) {
        await store.delete(key)
        await store.put(`disconnect:${key.split(":")[1]}`, version)
      }
      await removePrefix(store, "suspended:")
      await removePrefix(store, "removed:")
      await this.cancel(store, () => true)
      if ((await store.list({ prefix: "disconnect:", limit: 1 })).size) await schedule(store, now)
    })
    await this.finishDisconnects()
  }

  private async finishDisconnects(): Promise<void> {
    const account = await this.store.get<Account>("account")
    if (!account) return
    const pending = await this.store.list<number>({ prefix: "disconnect:", limit: 10 })
    await Promise.all(
      [...pending].map(async ([key, version]) => {
        await this.services.unsubscribe(Number(key.split(":")[1]), account, version)
        await this.store.transaction(async (store) => {
          if ((await store.get<number>(key)) === version) await store.delete(key)
        })
      }),
    )
  }

  private async clearAuthorization(store: Store): Promise<void> {
    await store.delete("oauth")
    await store.delete("rateUntil")
    await removePrefix(store, "access:")
    await removePrefix(store, "sync:")
  }

  private async cancel(store: Store, matches: (item: UserQueued) => boolean): Promise<void> {
    for (const [key, item] of await store.list<UserQueued>({ prefix: "q:" })) {
      if (!matches(item)) continue
      await store.delete(key)
      await updateRecord(store, item.recordKey, { result: "cancelled" })
    }
  }

  async migrateFromLegacy(data: LegacyMigration, now: number): Promise<boolean> {
    return this.store.transaction(async (store) => {
      const { installationId, subVersion, endpoint, owner, account, legacyQueue, legacyRecords } =
        data
      if (((await store.get<number>("disconnectedAt")) ?? -Infinity) >= data.registeredAt)
        return false
      const migrated = `m:${installationId}`
      if (await store.get<boolean>(migrated)) return true
      if (!(await store.get<Account>("account"))) await store.put("account", owner)
      const existing = await store.get<string>("endpoint")
      if (!existing) await store.put("endpoint", endpoint)
      else if (existing !== endpoint) {
        await store.put("endpointConflict", {
          existing,
          incoming: endpoint,
          account: account.login,
        } satisfies EndpointConflict)
      }
      if (!(await store.get<string>("secret"))) await store.put("secret", newSecret())
      await store.put(subVersionKey(installationId), subVersion)
      const provenance = {
        installationId,
        repoId: null,
        isPrivate: true,
        accountId: account.id,
        subVersion,
      }
      for (const record of legacyRecords) {
        const key = recordKey(record.receivedAt, installationId, record.delivery)
        await store.put(key, { ...record, ...provenance })
        await this.markSeen(store, installationId, record.delivery, record.receivedAt, now)
      }
      for (const [key, item] of legacyQueue) {
        const dueAt = keyTime(key)
        const delivery = item.delivery.delivery
        const { attempts, firstAt } = item
        await store.put(queueKey(dueAt, installationId, delivery), {
          ...item.delivery,
          ...provenance,
          attempts,
          firstAt,
          recordKey: recordKey(keyTime(item.record), installationId, delivery),
          charged: true,
          heldForAuth: account.id !== owner.id && !(await store.get<OAuth>("oauth")),
          heldForSync: false,
          notBefore: attempts > 0 ? firstAt : dueAt,
        } satisfies UserQueued)
        await this.markSeen(store, installationId, delivery, firstAt, now)
        await schedule(store, dueAt)
      }
      await trimRecords(store)
      await store.put(migrated, true)
      return true
    })
  }

  private async markSeen(
    store: Store,
    installationId: number,
    delivery: string,
    at: number,
    now: number,
  ): Promise<void> {
    if (at + SEEN_TTL <= now) return
    const key = seenKey(installationId, delivery)
    const current = await store.get<number>(key)
    if (current !== undefined && current >= at) return
    await store.put(key, at)
    await store.put(`expiry:${timeKey(at + SEEN_TTL)}:${key}`, key)
    await schedule(store, at + SEEN_TTL)
  }

  private async startSync(store: Store, id: number, now: number): Promise<void> {
    if ((await store.get<Sync>(syncKey(id))) || !(await store.get<OAuth>("oauth"))) return
    const access = await store.get<Access>(accessKey(id))
    const dueAt = Math.max(
      now,
      access?.retryAfterAt ?? now,
      (await store.get<number>("rateUntil")) ?? now,
    )
    await store.put(syncKey(id), {
      page: 1,
      collected: [],
      startedAt: now,
      dueAt,
      id: crypto.randomUUID(),
    } satisfies Sync)
    await schedule(store, dueAt)
  }

  private async authorize(store: Store, item: Provenance, now: number): Promise<Authorization> {
    if ((await store.get<number>(subVersionKey(item.installationId))) !== item.subVersion)
      return "deny"
    if (!item.isPrivate) return "allow"
    if (await store.get<boolean>(suspendedKey(item.installationId))) return "deny"
    const access = await store.get<Access>(accessKey(item.installationId))
    const repoId = item.repoId
    const removed = (await store.get<number[]>(removedKey(item.installationId))) ?? []
    if (repoId !== null && removed.includes(repoId)) return "deny"
    if (repoId === null && removed.length > 0) return "deny"
    if (await store.get<boolean>("authFailed")) return "hold_auth"
    if (item.accountId === (await store.get<Account>("account"))?.id) return "allow"
    if (access?.authFailed || !(await store.get<OAuth>("oauth"))) return "hold_auth"
    const installations = await store.get<StoredInstallation[]>("installations")
    if (installations && !installations.some((entry) => entry.id === item.installationId))
      return "deny"
    if (repoId === null) return "hold_sync"
    const fresh = access !== undefined && now - access.verifiedAt < DAY
    if (fresh && access.repoIds.includes(repoId)) return "allow"
    if (
      !fresh ||
      (await store.get<Sync>(syncKey(item.installationId))) ||
      now - access.lastMissRefreshAt >= MISS_INTERVAL
    ) {
      await this.startSync(store, item.installationId, now)
      return "hold_sync"
    }
    return "deny"
  }

  private async paid(account: Account): Promise<boolean> {
    return this.isMaintainer(account) || (await this.services.isSponsor(account))
  }

  private isMaintainer(account: Account): boolean {
    return account.login.toLowerCase() === this.settings.maintainer.toLowerCase()
  }

  async usage(account: Account, now: number): Promise<Usage> {
    const sponsor = await this.paid(account)
    const week = weekOf(now)
    const count = (await this.store.get<number>(`count:${week}`)) ?? 0
    return {
      week,
      count,
      sponsor,
      free: this.settings.free,
      delaySeconds: this.settings.delaySeconds,
      maintainer: this.isMaintainer(account),
      delayed: !sponsor && count > this.settings.free,
      hasSecret: (await this.store.get<string>("secret")) !== undefined,
    }
  }

  private async charge(store: Store, run: RunRecord, now: number, sponsor: boolean) {
    const week = weekOf(now)
    const countKey = `count:${week}`
    const noticedKey = `noticed:${week}`
    const countBefore = (await store.get<number>(countKey)) ?? 0
    const noticed = (await store.get<boolean>(noticedKey)) ?? false
    const { count, dueAt, delayed, notice } = plan({
      run,
      countBefore,
      sponsor,
      ...this.settings,
      noticed,
      now,
    })
    if (count !== countBefore) await store.put(countKey, count)
    if (notice) await store.put(noticedKey, true)
    return {
      dueAt,
      delayed,
      notice: notice
        ? noticeText(this.settings.maintainer, this.settings.free, this.settings.delaySeconds)
        : null,
    }
  }

  async acceptFromInstallation(
    delivery: string,
    parsed: ParsedWorkflowRun,
    subVersion: number,
    now: number,
  ): Promise<void> {
    const provenance: Provenance = {
      installationId: parsed.installation,
      repoId: parsed.repoId,
      isPrivate: parsed.isPrivate,
      accountId: parsed.account.id,
      subVersion,
    }
    const { installationId } = provenance
    const { run } = parsed
    const eligible = async (store: Store) => {
      if (
        !(await store.get<string>("endpoint")) ||
        !(await store.get<string>("secret")) ||
        (await store.get("endpointConflict"))
      )
        return false
      const seen = await store.get<number>(seenKey(installationId, delivery))
      return (
        (seen === undefined || now - seen >= SEEN_TTL) &&
        (await store.get<number>(subVersionKey(installationId))) === subVersion
      )
    }
    const account = await this.store.get<Account>("account")
    if (!account || !(await eligible(this.store))) return
    const sponsor = await this.paid(account)
    await this.store.transaction(async (store) => {
      if (!(await eligible(store))) return
      const authorized = await this.authorize(store, provenance, now)
      if (authorized === "deny") return
      const charged = authorized === "allow"
      const { dueAt, delayed, notice } = charged
        ? await this.charge(store, run, now, sponsor)
        : { dueAt: now, delayed: false, notice: null }
      const record = recordKey(now, installationId, delivery)
      const heldForAuth = authorized === "hold_auth"
      const heldForSync = authorized === "hold_sync"
      await this.markSeen(store, installationId, delivery, now, now)
      await store.put(record, {
        ...provenance,
        delivery,
        receivedAt: now,
        repo: run.repo,
        sha: run.head_sha,
        workflow: run.workflow,
        status: run.status,
        delayed,
        attempts: 0,
        result: "queued",
        dueAt,
        httpStatus: null,
      } satisfies DeliveryRecord)
      await store.put(queueKey(dueAt, installationId, delivery), {
        ...provenance,
        delivery,
        run,
        delayed,
        notice,
        attempts: 0,
        firstAt: now,
        recordKey: record,
        charged,
        heldForAuth,
        heldForSync,
        notBefore: dueAt,
      } satisfies UserQueued)
      await trimRecords(store)
      await schedule(store, dueAt)
    })
  }

  async refreshOAuth(oauth: OAuth, now: number): Promise<OAuth | undefined> {
    if (this.refreshing) return this.refreshing
    this.refreshing = this.rotateOAuth(oauth, now)
    try {
      return await this.refreshing
    } finally {
      this.refreshing = null
    }
  }

  private async rotateOAuth(oauth: OAuth, now: number): Promise<OAuth | undefined> {
    const saved = await this.store.get<OAuth>("oauth")
    if (saved?.version !== oauth.version) return saved
    if (!oauth.refreshToken || (oauth.refreshExpiresAt !== null && oauth.refreshExpiresAt <= now)) {
      throw new GitHubError("auth", 401)
    }
    const tokens = await this.services.refreshToken(oauth.refreshToken)
    return this.store.transaction(async (store) => {
      const current = await store.get<OAuth>("oauth")
      if (current?.version !== oauth.version) return current
      const updated = { ...tokens, version: crypto.randomUUID() }
      await store.put("oauth", updated)
      return updated
    })
  }

  private async syncRepositories(now: number): Promise<void> {
    const jobs = await this.store.list<Sync>({ prefix: "sync:" })
    let pages = 0
    for (const [key, initial] of jobs) {
      if (initial.dueAt > now) continue
      const id = Number(key.split(":")[1])
      for (let job: Sync | null = initial; job && pages < 10;) {
        const rateUntil = await this.store.get<number>("rateUntil")
        if (rateUntil !== undefined && rateUntil > now) return
        let oauth = await this.store.get<OAuth>("oauth")
        if (!oauth || (await this.store.get<Sync>(key))?.id !== job.id) break
        const activeJob: Sync = job
        try {
          if (oauth.accessExpiresAt !== null && oauth.accessExpiresAt <= now) {
            oauth = await this.refreshOAuth(oauth, now)
            if (!oauth) break
          }
          if ((await this.store.get<Sync>(key))?.id !== activeJob.id) break
          const expectedVersion = oauth.version
          const result = await this.services.repositoriesPage(
            oauth.accessToken,
            id,
            activeJob.page,
            now,
          )
          pages++
          job = await this.store.transaction(async (store) => {
            if (
              (await store.get<Sync>(key))?.id !== activeJob.id ||
              (await store.get<OAuth>("oauth"))?.version !== expectedVersion
            )
              return null
            const collected = activeJob.collected.concat(result.repositories.map((repo) => repo.id))
            if (result.nextPage !== null) {
              const updated = { ...activeJob, page: result.nextPage, collected }
              await store.put(key, updated)
              return updated
            }
            const removed = new Set(await store.get<number[]>(removedKey(id)))
            await store.put(accessKey(id), {
              repoIds: [...new Set(collected)].filter((repoId) => !removed.has(repoId)),
              verifiedAt: now,
              lastMissRefreshAt: now,
              authFailed: false,
              retryAfterAt: null,
            } satisfies Access)
            await store.delete(key)
            await this.wakeHeld(store, now, id)
            return null
          })
        } catch (error) {
          pages++
          await this.deferSync(key, id, activeJob, oauth, error, now)
          break
        }
      }
      if (pages >= 10) break
    }
  }

  private async deferSync(
    key: string,
    id: number,
    job: Sync,
    oauth: OAuth | undefined,
    error: unknown,
    now: number,
  ): Promise<void> {
    await this.store.transaction(async (store) => {
      if (
        (await store.get<Sync>(key))?.id !== job.id ||
        (await store.get<OAuth>("oauth"))?.version !== oauth?.version
      )
        return
      const access = (await store.get<Access>(accessKey(id))) ?? emptyAccess()
      if (error instanceof GitHubError && error.kind === "auth") {
        if (
          error.status === 401 ||
          (oauth?.accessExpiresAt !== null &&
            oauth?.accessExpiresAt !== undefined &&
            oauth.accessExpiresAt <= now)
        ) {
          await this.clearAuthorization(store)
          await store.put("authFailed", true)
          await this.wakeHeld(store, now)
        } else {
          await store.put(accessKey(id), { ...emptyAccess(), authFailed: true })
          await store.delete(key)
          await this.wakeHeld(store, now, id)
        }
        return
      }
      const dueAt =
        error instanceof GitHubError ? (error.retryAfterAt ?? now + RETRY_WAIT) : now + RETRY_WAIT
      if (error instanceof GitHubError && error.kind === "rate") await store.put("rateUntil", dueAt)
      await store.put(accessKey(id), { ...access, retryAfterAt: dueAt })
      await store.put(key, { ...job, dueAt })
    })
  }

  private async wakeHeld(store: Store, now: number, id?: number): Promise<void> {
    for (const [key, item] of await store.list<UserQueued>({ prefix: "q:" })) {
      if (id !== undefined && item.installationId !== id) continue
      const readyAt = Math.max(now, item.notBefore)
      if (!(item.heldForAuth || item.heldForSync) || keyTime(key) <= readyAt) continue
      await this.move(store, key, item, readyAt)
    }
  }

  private async move(store: Store, key: string, item: UserQueued, dueAt: number): Promise<void> {
    const next = queueKey(dueAt, item.installationId, item.delivery)
    if (next !== key) await store.delete(key)
    await store.put(next, item)
    await updateRecord(store, item.recordKey, { dueAt, delayed: item.delayed })
    await schedule(store, dueAt)
  }

  private async finish(
    store: Store,
    key: string,
    item: UserQueued,
    change: Partial<DeliveryRecord>,
  ): Promise<void> {
    await store.delete(key)
    await updateRecord(store, item.recordKey, change)
  }

  private async prepare(store: Store, key: string, now: number, sponsor: boolean | null) {
    const item = await store.get<UserQueued>(key)
    if (!item) return null
    const endpoint = await store.get<string>("endpoint")
    const secret = await store.get<string>("secret")
    if (!endpoint || !secret) {
      await this.finish(store, key, item, { result: "cancelled" })
      return null
    }
    if (now >= item.firstAt + MAX_WAIT) {
      await this.finish(store, key, item, { result: "dropped" })
      return null
    }
    const authorized = await this.authorize(store, item, now)
    if (authorized === "deny") {
      await this.finish(store, key, item, { result: "cancelled" })
      return null
    }
    const conflict = await store.get("endpointConflict")
    if (authorized !== "allow" || conflict) {
      const expiry = item.firstAt + MAX_WAIT
      const rateUntil = await store.get<number>("rateUntil")
      const retryAt =
        authorized === "hold_sync" && !conflict
          ? Math.max(now + RETRY_WAIT, rateUntil ?? now)
          : expiry
      await this.move(
        store,
        key,
        {
          ...item,
          heldForAuth: authorized === "hold_auth",
          heldForSync: authorized === "hold_sync" || Boolean(conflict),
        },
        Math.min(retryAt, expiry),
      )
      return null
    }
    if (!item.charged) {
      if (sponsor === null) return null
      const { dueAt, delayed, notice } = await this.charge(store, item.run, now, sponsor)
      Object.assign(item, {
        charged: true,
        delayed,
        notice,
        heldForAuth: false,
        heldForSync: false,
        notBefore: dueAt,
      })
      if (dueAt > now) {
        await this.move(store, key, item, dueAt)
        return null
      }
      await store.put(key, item)
    } else if (item.heldForAuth || item.heldForSync) {
      item.heldForAuth = false
      item.heldForSync = false
      await store.put(key, item)
    }
    return { item, endpoint, secret }
  }

  private async resolveLegacy(key: string, item: UserQueued, now: number): Promise<void> {
    if (item.repoId !== null || now >= item.firstAt + MAX_WAIT) return
    if (item.accountId === (await this.store.get<Account>("account"))?.id) return
    if ((await this.store.get("endpointConflict")) || (await this.store.get<boolean>("authFailed")))
      return
    let oauth = await this.store.get<OAuth>("oauth")
    if (!oauth && item.legacyPublicChecked) return
    const rateUntil = await this.store.get<number>("rateUntil")
    if (rateUntil !== undefined && rateUntil > now) return
    try {
      if (oauth?.accessExpiresAt != null && oauth.accessExpiresAt <= now) {
        oauth = await this.refreshOAuth(oauth, now)
        if (!oauth) return
      }
      const repository = await this.services.legacyRepository(
        item.run,
        oauth?.accessToken ?? null,
        now,
      )
      await this.store.transaction(async (store) => {
        if ((await store.get<OAuth>("oauth"))?.version !== oauth?.version) return
        const current = await store.get<UserQueued>(key)
        if (!current || current.repoId !== null) return
        if (repository) {
          await store.put(key, { ...current, ...repository })
          await updateRecord(store, current.recordKey, repository)
        } else if (oauth) {
          await this.finish(store, key, current, { result: "cancelled" })
        } else {
          await store.put(key, { ...current, legacyPublicChecked: true })
        }
      })
    } catch (error) {
      await this.store.transaction(async (store) => {
        if ((await store.get<OAuth>("oauth"))?.version !== oauth?.version) return
        const current = await store.get<UserQueued>(key)
        if (!current) return
        if (oauth && error instanceof GitHubError && error.kind === "auth") {
          if (
            error.status === 401 ||
            (oauth.accessExpiresAt !== null && oauth.accessExpiresAt <= now)
          ) {
            await this.clearAuthorization(store)
            await store.put("authFailed", true)
            return
          }
          await this.finish(store, key, current, { result: "cancelled" })
          return
        }
        const retryAt =
          error instanceof GitHubError ? (error.retryAfterAt ?? now + RETRY_WAIT) : now + RETRY_WAIT
        if (oauth && error instanceof GitHubError && error.kind === "rate")
          await store.put("rateUntil", retryAt)
        await this.move(
          store,
          key,
          { ...current, heldForSync: true },
          Math.min(retryAt, item.firstAt + MAX_WAIT),
        )
      })
    }
  }

  drain(now: number, clock = () => now): Promise<void> {
    this.draining ??= this.drainWork(now, clock).finally(() => {
      this.draining = null
    })
    return this.draining
  }

  private async drainWork(now: number, clock: () => number): Promise<void> {
    try {
      await this.finishDisconnects()
      await this.syncRepositories(now)
      const dueBy = clock()
      const queued = await this.store.list<UserQueued>({ prefix: "q:", limit: 10 })
      await Promise.all(
        [...queued]
          .filter(([key]) => keyTime(key) <= dueBy)
          .map(([key, item]) => this.deliver(key, item, clock)),
      )
    } finally {
      await this.store.transaction(async (store) => {
        const deadlines: number[] = []
        const firstQueue = (await store.list({ prefix: "q:", limit: 1 })).keys().next().value
        if (firstQueue !== undefined) deadlines.push(keyTime(firstQueue))
        const rateUntil = await store.get<number>("rateUntil")
        if (rateUntil !== undefined && rateUntil <= now) await store.delete("rateUntil")
        for (const sync of (await store.list<Sync>({ prefix: "sync:" })).values()) {
          deadlines.push(Math.max(sync.dueAt, rateUntil ?? now))
        }
        for (const [key, access] of await store.list<Access>({ prefix: "access:" })) {
          if (access.retryAfterAt === null) continue
          if (access.retryAfterAt <= now) await store.put(key, { ...access, retryAfterAt: null })
          else deadlines.push(access.retryAfterAt)
        }
        for (const [key, seen] of await store.list<string>({ prefix: "expiry:", limit: 100 })) {
          if (keyTime(key) > now) break
          const at = await store.get<number>(seen)
          if (at !== undefined && at + SEEN_TTL <= now) await store.delete(seen)
          await store.delete(key)
        }
        const expiry = (await store.list({ prefix: "expiry:", limit: 1 })).keys().next().value
        if (expiry !== undefined) deadlines.push(keyTime(expiry))
        if ((await store.list({ prefix: "disconnect:", limit: 1 })).size)
          deadlines.push(now + RETRY_WAIT)
        await rearm(store, deadlines)
      })
    }
  }

  private async deliver(key: string, snapshot: UserQueued, clock: () => number): Promise<void> {
    this.sending.add(key)
    try {
      await this.resolveLegacy(key, snapshot, clock())
      const account = snapshot.charged ? undefined : await this.store.get<Account>("account")
      const sponsor = account ? await this.paid(account) : null
      const prepared = await this.store.transaction((store) =>
        this.prepare(store, key, clock(), sponsor),
      )
      if (!prepared) return
      const { item, endpoint, secret } = prepared
      const { delivery, run, delayed, notice } = item
      const body = JSON.stringify({ delivery, run, delayed, notice } satisfies RelayDelivery)
      const signature = await sign(secret, body)
      const checked = await this.store.transaction((store) =>
        this.prepare(store, key, clock(), null),
      )
      if (!checked || checked.endpoint !== endpoint || checked.secret !== secret) return
      const sent = await this.services.send(endpoint, body, {
        "Content-Type": "application/json",
        "X-Lookout-Signature-256": signature,
      })
      await this.store.transaction(async (store) => {
        if (!(await store.get<UserQueued>(key))) return
        const attempts = item.attempts + 1
        const httpStatus = "status" in sent ? sent.status : null
        if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
          await this.finish(store, key, item, { attempts, result: "delivered", httpStatus })
          return
        }
        const now = clock()
        const wait = retryAfter(attempts, item.firstAt, now)
        if (wait === null) {
          await this.finish(store, key, item, { attempts, result: "dropped", httpStatus })
          return
        }
        const dueAt = Math.min(now + wait * 1000, item.firstAt + MAX_WAIT)
        await this.move(store, key, { ...item, attempts }, dueAt)
        await updateRecord(store, item.recordKey, { attempts, result: "retrying", httpStatus })
      })
    } finally {
      this.sending.delete(key)
    }
  }

  async retryNow(now: number): Promise<number> {
    return this.store.transaction(async (store) => {
      let moved = 0
      if (await store.get("endpointConflict")) return moved
      for (const [key, item] of await store.list<UserQueued>({ prefix: "q:" })) {
        if (item.attempts === 0 || item.heldForAuth || item.heldForSync || this.sending.has(key))
          continue
        await this.move(store, key, item, now)
        moved++
      }
      return moved
    })
  }

  async ping(): Promise<PingResult> {
    const endpoint = await this.store.get<string>("endpoint")
    if (!endpoint) return { ok: false, status: null, reason: "no endpoint is set" }
    const secret = await this.store.get<string>("secret")
    if (!secret) return { ok: false, status: null, reason: "there is no relay secret" }
    const body = JSON.stringify({ delivery: `ping-${crypto.randomUUID()}` })
    const sent = await this.services.send(endpoint, body, {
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

  async overview(now: number): Promise<Overview> {
    return this.store.transaction(async (store) => {
      const records: DeliveryRecord[] = []
      for (const record of (
        await store.list<DeliveryRecord>({ prefix: "r:", reverse: true })
      ).values()) {
        if (!record.isPrivate || (await this.authorize(store, record, now)) === "allow")
          records.push(record)
      }
      const queued = await store.list<UserQueued>({ prefix: "q:" })
      const first = queued.keys().next().value
      const endpointConflict = (await store.get<EndpointConflict>("endpointConflict")) ?? null
      const pending = [...queued.values()]
      return {
        endpoint: (await store.get<string>("endpoint")) ?? null,
        endpointConflict,
        authFailed:
          (await store.get<boolean>("authFailed")) === true ||
          pending.some((item) => item.heldForAuth) ||
          [...(await store.list<Access>({ prefix: "access:" })).values()].some(
            (access) => access.authFailed,
          ),
        queue: {
          size: queued.size,
          nextAt: first === undefined ? null : keyTime(first),
          failing:
            !endpointConflict &&
            pending.some((item) => item.attempts > 0 && !item.heldForAuth && !item.heldForSync),
        },
        records,
      }
    })
  }
}

type InstallationState = "active" | "suspended" | "deleted"

interface Subscription {
  user: Account
  version: number
  subscribedAt: number
}

type Recipient = Pick<Subscription, "user" | "version">

interface FanoutRecipient extends Recipient {
  attempts: number
  dueAt: number
}

interface FanoutJob {
  delivery: string
  parsed: ParsedWorkflowRun
  recipients: FanoutRecipient[]
  createdAt: number
  dueAt: number
}

interface PendingChange {
  change: InstallationChange
  recipients: Recipient[]
  dueAt: number
}

type InstallationUser = Pick<
  UserCore,
  | "activateSubscription"
  | "acceptFromInstallation"
  | "revokeInstallation"
  | "installationChanged"
  | "migrateFromLegacy"
>

export class InstallationCore {
  private tail = Promise.resolve()

  constructor(
    private store: TransactionalStore,
    private installationId: number,
    private user: (id: number) => InstallationUser,
  ) {}

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.tail.then(action)
    this.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  ensureMigrated(now: number): Promise<void> {
    return this.serial(() => this.migrate(now))
  }

  private async migrate(now: number): Promise<void> {
    if (await this.store.get<boolean>("m:done")) return
    const registration = await this.store.get<Registration>("registration")
    if (!registration || !registration.owner || !registration.account) {
      await this.store.put("m:done", true)
      return
    }
    const legacyQueue = [...(await this.store.list<LegacyQueue>({ prefix: "q:" }))]
    const records = await this.store.list<LegacyRecord>({ prefix: "r:" })
    const subscription = {
      user: registration.owner,
      version: 1,
      subscribedAt: registration.registeredAt,
    }
    const adopted = await this.user(registration.owner.id).migrateFromLegacy(
      {
        ...registration,
        installationId: this.installationId,
        subVersion: subscription.version,
        legacyQueue,
        legacyRecords: [...records.values()],
      },
      now,
    )
    await this.store.transaction(async (store) => {
      if (adopted) {
        await store.put(`sub:${registration.owner.id}`, subscription)
        await store.put("subVersion", subscription.version)
      }
      await store.put("account", registration.account)
      for (const [key] of legacyQueue) await store.delete(key)
      for (const key of records.keys()) await store.delete(key)
      await store.delete("registration")
      await store.put("m:done", true)
    })
  }

  subscribe(user: Account, account: Account, now: number): Promise<number | null> {
    return this.serial(async () => {
      await this.migrate(now)
      if ((await this.state()) !== "active" || (await this.store.get<PendingChange>("change")))
        return null
      const version = ((await this.store.get<number>("subVersion")) ?? 0) + 1
      await this.store.put("subVersion", version)
      if (!(await this.user(user.id).activateSubscription(this.installationId, version, now)))
        return null
      await this.store.transaction(async (store) => {
        await store.put("account", account)
        await store.put(`sub:${user.id}`, {
          user,
          version,
          subscribedAt: now,
        } satisfies Subscription)
      })
      return version
    })
  }

  unsubscribe(userId: number, now: number, version?: number): Promise<void> {
    return this.serial(async () => {
      await this.migrate(now)
      const key = `sub:${userId}`
      const sub = await this.store.get<Subscription>(key)
      if (!sub || (version !== undefined && version !== sub.version)) return
      if (version === undefined)
        await this.user(userId).revokeInstallation(this.installationId, sub.version)
      await this.store.delete(key)
    })
  }

  isSubscribed(
    userId: number,
    now: number,
  ): Promise<{ state: InstallationState; version: number | null }> {
    return this.serial(async () => {
      await this.migrate(now)
      const state = await this.state()
      const sub =
        state === "deleted" ? undefined : await this.store.get<Subscription>(`sub:${userId}`)
      return { state, version: sub?.version ?? null }
    })
  }

  private async state(store: Store = this.store): Promise<InstallationState> {
    return (await store.get<InstallationState>("state")) ?? "active"
  }

  enqueueFanout(delivery: string, parsed: ParsedWorkflowRun, now: number): Promise<boolean> {
    return this.serial(async () => {
      await this.migrate(now)
      return this.store.transaction(async (store) => {
        if ((await this.state(store)) !== "active" || (await store.get(`removed:${parsed.repoId}`)))
          return false
        const seen = await store.get<number>(`seen:${delivery}`)
        if (seen !== undefined && now - seen < SEEN_TTL) return false
        await store.put(`seen:${delivery}`, now)
        await store.put(`expiry:${timeKey(now + SEEN_TTL)}:${delivery}`, delivery)
        await schedule(store, now + SEEN_TTL)
        const subscriptions = await store.list<Subscription>({ prefix: "sub:" })
        const recipients = [...subscriptions.values()].map(({ user, version }) => ({
          user,
          version,
          dueAt: now,
          attempts: 0,
        }))
        if (recipients.length === 0) return false
        await store.put("account", parsed.account)
        await store.put(`f:${timeKey(now)}:${delivery}`, {
          delivery,
          parsed,
          recipients,
          createdAt: now,
          dueAt: now,
        } satisfies FanoutJob)
        await schedule(store, now)
        return true
      })
    })
  }

  deleteInstallation(now: number): Promise<void> {
    return this.change({ kind: "delete" }, now)
  }

  suspend(now: number): Promise<void> {
    return this.change({ kind: "suspend" }, now)
  }

  unsuspend(now: number): Promise<void> {
    return this.change({ kind: "unsuspend" }, now)
  }

  removeRepositories(repoIds: number[], now: number): Promise<void> {
    return this.change({ kind: "removed", repoIds }, now)
  }

  addRepositories(repoIds: number[], now: number): Promise<void> {
    return this.change({ kind: "added", repoIds }, now)
  }

  private change(change: InstallationChange, now: number): Promise<void> {
    return this.serial(async () => {
      await this.migrate(now)
      while (await this.store.get<PendingChange>("change")) {
        if (!(await this.processChange(now))) throw new Error("Installation change still pending")
      }
      await this.store.transaction(async (store) => {
        if ((await this.state(store)) === "deleted") return
        if (change.kind === "delete" || change.kind === "suspend") {
          await store.put("state", change.kind === "delete" ? "deleted" : "suspended")
          await removePrefix(store, "f:")
        } else if ("repoIds" in change) {
          for (const id of change.repoIds) {
            if (change.kind === "removed") await store.put(`removed:${id}`, true)
            else await store.delete(`removed:${id}`)
          }
          if (change.kind === "removed") {
            const ids = new Set(change.repoIds)
            for (const [key, job] of await store.list<FanoutJob>({ prefix: "f:" })) {
              if (ids.has(job.parsed.repoId)) await store.delete(key)
            }
          }
        }
        const recipients = [...(await store.list<Subscription>({ prefix: "sub:" })).values()].map(
          ({ user, version }) => ({ user, version }),
        )
        await store.put("change", { change, recipients, dueAt: now } satisfies PendingChange)
        await schedule(store, now)
      })
      while (await this.store.get<PendingChange>("change")) {
        if (!(await this.processChange(now))) break
      }
    })
  }

  private async processChange(now: number): Promise<boolean> {
    const pending = await this.store.get<PendingChange>("change")
    if (!pending) return true
    const batch = pending.recipients.slice(0, 10)
    const results = await Promise.allSettled(
      batch.map(({ user, version }) =>
        this.user(user.id).installationChanged(this.installationId, version, pending.change, now),
      ),
    )
    const failures = batch.filter((_, index) => results[index]?.status === "rejected")
    await this.store.transaction(async (store) => {
      const recipients = pending.recipients.slice(10).concat(failures)
      if (recipients.length) {
        const dueAt = failures.length ? now + RETRY_WAIT : now
        await store.put("change", { ...pending, recipients, dueAt })
        await schedule(store, dueAt)
        return
      }
      if (pending.change.kind === "delete") await removePrefix(store, "sub:")
      if (pending.change.kind === "unsuspend") await store.put("state", "active")
      await store.delete("change")
    })
    return failures.length === 0
  }

  drainFanout(now: number): Promise<void> {
    return this.serial(async () => {
      await this.migrate(now)
      try {
        const change = await this.store.get<PendingChange>("change")
        if (change && change.dueAt <= now) await this.processChange(now)
        if ((await this.state()) !== "active" || (await this.store.get<PendingChange>("change")))
          return
        let remaining = 10
        for (const [key, job] of await this.store.list<FanoutJob>({ prefix: "f:" })) {
          if (job.dueAt > now) continue
          const due = job.recipients
            .filter((recipient) => recipient.dueAt <= now)
            .slice(0, remaining)
          const results = await Promise.allSettled(
            due.map(async ({ user, version }) => {
              if (now >= job.createdAt + MAX_WAIT) return
              const current = await this.store.get<Subscription>(`sub:${user.id}`)
              if (current?.version === version) {
                await this.user(user.id).acceptFromInstallation(
                  job.delivery,
                  job.parsed,
                  version,
                  now,
                )
              }
            }),
          )
          const handled = new Map(
            due.map((recipient, index) => [recipient.user.id, results[index]]),
          )
          const recipients = job.recipients.flatMap((recipient) => {
            const result = handled.get(recipient.user.id)
            if (!result) return [recipient]
            if (result.status === "fulfilled") return []
            const attempts = recipient.attempts + 1
            const retry = retryAfter(attempts, job.createdAt, now)
            return retry === null
              ? []
              : [
                  {
                    ...recipient,
                    attempts,
                    dueAt: Math.min(now + retry * 1000, job.createdAt + MAX_WAIT),
                  },
                ]
          })
          if (recipients.length)
            await this.store.put(key, {
              ...job,
              recipients,
              dueAt: recipients.reduce((earliest, r) => Math.min(earliest, r.dueAt), Infinity),
            })
          else await this.store.delete(key)
          remaining -= due.length
          if (remaining === 0) break
        }
      } finally {
        await this.store.transaction(async (store) => {
          const pending = await store.get<PendingChange>("change")
          const deadlines = pending
            ? [pending.dueAt]
            : [...(await store.list<FanoutJob>({ prefix: "f:" })).values()].map((job) => job.dueAt)
          for (const [key, delivery] of await store.list<string>({
            prefix: "expiry:",
            limit: 100,
          })) {
            if (keyTime(key) > now) break
            const at = await store.get<number>(`seen:${delivery}`)
            if (at !== undefined && at + SEEN_TTL <= now) await store.delete(`seen:${delivery}`)
            await store.delete(key)
          }
          const expiry = (await store.list({ prefix: "expiry:", limit: 1 })).keys().next().value
          if (expiry !== undefined) deadlines.push(keyTime(expiry))
          await rearm(store, deadlines)
        })
      }
    })
  }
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
