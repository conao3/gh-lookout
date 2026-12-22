import { latest, passedConclusion, verdict, type Run } from "./_lean/Lookout/Model.ts"
import { deleteKeys, type Store, type TransactionalStore } from "./core.ts"
import {
  NOT_FOUND_OR_PRIVATE_MESSAGE,
  asGitHubError,
  hasActiveWorkflows,
  repoAccess,
  resolveSha,
  workflowRuns,
} from "./github.ts"
import {
  DAY,
  type CommitState,
  type Outcome,
  type RepoState,
  type RunRecord,
  type WaitQuery,
  RequestError,
  randomHex,
  seconds,
} from "./lib.ts"

const SETTLE = 30
const NO_CI = 120
const CACHE_TTL = 600_000
const POLL_START = 15_000
const POLL_MAX = 60_000
const MINUTE = 60_000
const MAX_STATUS_REPO_CHECKS = 10
const MAX_PENDING_DEVICES = 1000
const MAX_PENDING_DEVICES_PER_IP = 10
const PRUNABLE_PREFIXES = [
  "run:",
  "commit:",
  "seen:",
  "workflows:",
  "repo:",
  "installation:",
] as const

export interface WaitIdentity {
  userId: number
  tokenId: string
}

interface Waiter extends WaitIdentity {
  repo: string
  repoLower: string
  sha: string
  waitStart: number
  deadline: number
  nextAt: number
  delaySeconds: number
  quotaRecorded?: boolean
  quotaAt?: number
  delayUntil?: number
  notice?: boolean
  mode: "webhook" | "poll"
}

interface SavedCommit {
  repo: string
  sha: string
  updatedAt: number
  etag?: string
  noCiUntil?: number
  noCi?: boolean
}

interface Poll {
  nextAt: number
  interval: number
}

interface Device {
  code: string
  label: string
  expiresAt: number
  ipHash?: string
  approval?: { token: string; login: string }
}

type InstallationRecord = boolean | { active: boolean; at: number }

interface Socket {
  readyState: number
  deserializeAttachment(): unknown
  serializeAttachment(value: unknown): void
  send(value: string): void
  close(code: number, reason?: string): void
}

export interface OwnerHost {
  sockets(tag?: string): Socket[]
  upgrade(tag: string, waiter: Waiter): { socket: Socket; response: Response }
}

export interface OwnerServices {
  installation(repo: string): Promise<number | null>
  canAccessRepo(userId: number, repo: string, now: number): Promise<boolean>
  hasToken(identity: WaitIdentity): Promise<boolean>
  userToken(userId: number, now: number): Promise<string | null>
  recordWaitCompleted(userId: number, runs: RunRecord[], now: number): Promise<number>
  takeNotice(userId: number, now: number): Promise<string | null>
  createToken(userId: number, label: string): Promise<{ token: string; login: string } | null>
}

const commitKey = (repo: string, sha: string) => `commit:${repo.toLowerCase()}:${sha}`
const runPrefix = (repo: string, sha: string) => `run:${repo.toLowerCase()}:${sha}:`
const runKey = (run: RunRecord) =>
  `${runPrefix(run.repo, run.head_sha)}${run.run_id}:${run.run_attempt}`
const pollKey = (repo: string, sha: string) => `poll:${repo.toLowerCase()}:${sha}`
const tag = (repo: string, sha: string) => `wait:${repo.toLowerCase()}:${sha}`
const repoKey = (repo: string) => `repo:${repo.toLowerCase()}`

function statusRank(status: string): number {
  if (status === "completed") return 2
  if (status === "waiting" || status === "in_progress" || status === "action_required") return 1
  return 0
}

function isInstallationDisabled(record: InstallationRecord | undefined): boolean {
  return record === false || (typeof record === "object" && !record.active)
}

function rateLimitError(retryAfterAt: number | null, now: number): RequestError {
  const retrySeconds = Math.max(1, Math.ceil(((retryAfterAt ?? now + 60_000) - now) / 1000))
  return new RequestError(429, "GitHub API rate limit exceeded", {
    "Retry-After": String(retrySeconds),
  })
}

function leanRun(run: RunRecord): Run {
  return {
    id: BigInt(run.run_id),
    attempt: BigInt(run.run_attempt),
    completed: run.status === "completed",
    passed: passedConclusion(run.conclusion ?? ""),
    actionRequired: run.status === "action_required" || run.conclusion === "action_required",
  }
}

function outcome(value: ReturnType<typeof verdict>): Outcome {
  if (value === "noCi") return "no_ci"
  if (value === "actionRequired") return "action_required"
  return value
}

export class OwnerCore {
  private tail = Promise.resolve()
  private pollInFlight = new Map<string, Promise<void>>()

  constructor(
    private store: TransactionalStore,
    private host: OwnerHost,
    private services: OwnerServices,
    private clock: () => number = Date.now,
  ) {}

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const work = this.tail.then(action)
    this.tail = work.then(
      () => {},
      () => {},
    )
    return work
  }

  private waiters(socketTag?: string): [Socket, Waiter][] {
    return this.host.sockets(socketTag).flatMap((socket) => {
      // Attachments come from acceptWebSocket and the updates in wake().
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const waiter = socket.deserializeAttachment() as Waiter | null
      return socket.readyState === 1 && waiter ? [[socket, waiter]] : []
    })
  }

  private async settings(repo: string, now: number): Promise<RepoState> {
    const key = repoKey(repo)
    const cached = await this.store.get<RepoState>(key)
    if (cached && (cached.installed || cached.at + CACHE_TTL > now)) return cached
    const installationId = await this.services.installation(repo)
    const resolvedAt = this.clock()
    if (installationId === null) {
      if (!cached) return { installed: false, at: resolvedAt }
      return this.serial(async () => {
        const latestCached = await this.store.get<RepoState>(key)
        if (!latestCached) return { installed: false, at: resolvedAt }
        if (latestCached.installed && latestCached.at > now) return latestCached
        const state: RepoState = { ...latestCached, installed: false, at: resolvedAt }
        await this.store.put(key, state)
        return state
      })
    }
    return this.serial(async () => {
      const latestCached = await this.store.get<RepoState>(key)
      const state: RepoState = {
        installed: true,
        installationId,
        isPrivate: latestCached?.isPrivate,
        visibilityAt: latestCached?.visibilityAt,
        at: resolvedAt,
      }
      await this.store.put(key, state)
      return state
    })
  }

  private async saveRun(run: RunRecord, store: Store = this.store): Promise<boolean> {
    const key = runKey(run)
    const previous = await store.get<RunRecord>(key)
    if (
      previous &&
      (previous.updated_at > run.updated_at ||
        (previous.updated_at === run.updated_at &&
          statusRank(previous.status) > statusRank(run.status)) ||
        (previous.status === run.status &&
          previous.conclusion === run.conclusion &&
          previous.updated_at === run.updated_at &&
          previous.workflow === run.workflow))
    )
      return false
    await store.put(key, run)
    return true
  }

  workflow(delivery: string, run: RunRecord, installationId: number, isPrivate: boolean) {
    return this.serial(async () => {
      const now = this.clock()
      const installed = await this.store.transaction(async (store) => {
        const seenKey = `seen:${delivery}`
        const seen = await store.get<number>(seenKey)
        const installation = await store.get<InstallationRecord>(`installation:${installationId}`)
        const repo = await store.get<RepoState>(repoKey(run.repo))
        if (
          isInstallationDisabled(installation) ||
          (repo?.installationId === installationId && !repo.installed && repo.at + CACHE_TTL > now)
        )
          return false
        if (seen !== undefined && seen + 7 * DAY > now) return repo?.installed === true
        const key = commitKey(run.repo, run.head_sha)
        const existingRuns = [
          ...(await store.list<RunRecord>({ prefix: runPrefix(run.repo, run.head_sha) })).values(),
        ]
        const superseded = existingRuns.some(
          (existing) => existing.run_id === run.run_id && existing.run_attempt > run.run_attempt,
        )
        const saved = await this.saveRun(run, store)
        const existingCommit = await store.get<SavedCommit>(key)
        if (!existingCommit || (saved && !superseded)) {
          await store.put(key, {
            repo: run.repo,
            sha: run.head_sha,
            updatedAt: now,
          } satisfies SavedCommit)
        }
        await store.put(repoKey(run.repo), {
          installed: true,
          installationId,
          isPrivate,
          visibilityAt: now,
          at: now,
        } satisfies RepoState)
        await store.put(seenKey, now)
        return true
      })
      if (!installed) return
      const repo = run.repo.toLowerCase()
      const matching = [
        run.head_sha,
        ...Array.from({ length: 33 }, (_, i) => run.head_sha.slice(0, i + 7)),
      ].flatMap((prefix) => this.waiters(tag(repo, prefix)))
      for (const [socket, waiter] of matching) {
        if (waiter.repoLower !== repo || !run.head_sha.startsWith(waiter.sha)) continue
        if (waiter.mode === "webhook") {
          try {
            await this.wake(socket, waiter, now)
          } catch {
            this.close(socket, 1011, "Wait evaluation failed")
          }
        }
      }
      await this.rearm(now)
    })
  }

  changeInstallation(
    installationId: number,
    action: string,
    repositories: { full_name: string; private?: boolean }[],
  ) {
    return this.serial(async () => {
      const now = this.clock()
      const installed = ["created", "unsuspend", "added"].includes(action)
      const named = new Set(repositories.map((repo) => repo.full_name.toLowerCase()))
      if (["created", "unsuspend", "deleted", "suspend"].includes(action)) {
        await this.store.put(`installation:${installationId}`, {
          active: installed,
          at: now,
        } satisfies InstallationRecord)
      }
      const toDelete: string[] = []
      for (const [key, repo] of await this.store.list<RepoState>({ prefix: "repo:" })) {
        if (repo.installationId !== installationId || action === "added" || action === "removed")
          continue
        named.add(key.slice(5))
        if (installed) toDelete.push(key)
        else await this.store.put(key, { ...repo, installed, at: now })
      }
      await deleteKeys(this.store, toDelete)
      for (const repo of repositories) {
        const key = repoKey(repo.full_name)
        const existing = await this.store.get<RepoState>(key)
        await this.store.put(key, {
          installed,
          installationId,
          isPrivate: repo.private ?? existing?.isPrivate,
          visibilityAt: repo.private === undefined ? existing?.visibilityAt : now,
          at: now,
        } satisfies RepoState)
      }
      for (const [socket, waiter] of this.waiters()) {
        if (named.has(waiter.repoLower)) this.close(socket, 1012, "GitHub App installation changed")
      }
      await this.rearm(now)
    })
  }

  private isRecentlyPublic(config: RepoState | undefined, now: number): boolean {
    return config?.isPrivate === false && (config.visibilityAt ?? config.at) + CACHE_TTL > now
  }

  private async allowed(userId: number, repo: string, config: RepoState | undefined, now: number) {
    if (this.isRecentlyPublic(config, now)) return true
    return this.services.canAccessRepo(userId, repo, now)
  }

  private async pollToken(userId: number, now: number) {
    const token = await this.services.userToken(userId, now)
    if (!token)
      throw new RequestError(403, "Sign in with GitHub again to wait on a public repository")
    return token
  }

  private async publicRepo(repo: string, token: string, now: number) {
    const key = repoKey(repo)
    const config = await this.store.get<RepoState>(key)
    if (config && !config.installed && this.isRecentlyPublic(config, now)) return
    let access: { private: boolean } | null
    try {
      access = await repoAccess(repo, token, now)
    } catch (error) {
      const gh = asGitHubError(error)
      if (gh?.status === 401) {
        throw new RequestError(403, "Sign in with GitHub again to wait on a public repository")
      }
      throw error
    }
    const checkedAt = this.clock()
    if (!access) {
      if (config) await this.serial(() => this.store.delete(key))
      throw new RequestError(404, NOT_FOUND_OR_PRIVATE_MESSAGE)
    }
    await this.serial(async () => {
      const latestConfig = await this.store.get<RepoState>(key)
      if (latestConfig?.installed) return
      await this.store.put(key, {
        installed: false,
        isPrivate: access.private,
        visibilityAt: checkedAt,
        at: checkedAt,
      } satisfies RepoState)
    })
    if (access.private)
      throw new RequestError(403, "Install the GitHub App to wait on a private repository")
  }

  private runPoll(
    repo: string,
    sha: string,
    token: string,
    now: number,
    interval: number,
  ): Promise<void> {
    const pKey = pollKey(repo, sha)
    const inflight = this.pollInFlight.get(pKey)
    if (inflight) return inflight
    const work = this.executePoll(repo, sha, token, now, interval).finally(() => {
      if (this.pollInFlight.get(pKey) === work) this.pollInFlight.delete(pKey)
    })
    this.pollInFlight.set(pKey, work)
    return work
  }

  private async executePoll(
    repo: string,
    sha: string,
    token: string,
    _startedAt: number,
    interval: number,
  ) {
    const key = commitKey(repo, sha)
    const previous = await this.store.get<SavedCommit>(key)
    const response = await workflowRuns(repo, sha, token, previous?.etag)
    let fetchedWorkflows: { active: boolean; at: number } | undefined
    if (
      (response?.runs.length ?? 0) === 0 &&
      !(await this.store.list({ prefix: runPrefix(repo, sha), limit: 1 })).size
    ) {
      const workflowKey = `workflows:${repo.toLowerCase()}`
      const cache = await this.store.get<{ active: boolean; at: number }>(workflowKey)
      if (!cache || cache.at + CACHE_TTL <= this.clock()) {
        fetchedWorkflows = { active: await hasActiveWorkflows(repo, token), at: this.clock() }
      }
    }
    await this.serial(async () => {
      const commitNow = this.clock()
      const current = await this.store.get<SavedCommit>(key)
      let changed = false
      if (response) {
        for (const run of response.runs) {
          if (await this.saveRun(run)) changed = true
        }
      }
      const storedRuns = await this.store.list<RunRecord>({ prefix: runPrefix(repo, sha) })
      let noCiUntil = current?.noCiUntil
      let noCi = current?.noCi
      if ((response?.runs.length ?? 0) === 0 && storedRuns.size === 0) {
        const workflowKey = `workflows:${repo.toLowerCase()}`
        let cache = await this.store.get<{ active: boolean; at: number }>(workflowKey)
        if ((!cache || cache.at + CACHE_TTL <= commitNow) && fetchedWorkflows) {
          cache = fetchedWorkflows
          await this.store.put(workflowKey, cache)
        }
        if (cache) {
          noCiUntil = cache.active ? undefined : cache.at + CACHE_TTL
          noCi = cache.active ? undefined : true
        }
      } else {
        noCiUntil = undefined
        noCi = undefined
      }
      let updatedAt =
        changed || current?.noCiUntil !== noCiUntil ? commitNow : (current?.updatedAt ?? commitNow)
      if (!current && storedRuns.size > 0) {
        const latestRuns = await this.runs({ repo, sha, updatedAt: commitNow })
        if (latestRuns.length > 0 && latestRuns.every((run) => run.status === "completed")) {
          updatedAt = Math.min(
            commitNow,
            Math.max(...latestRuns.map((run) => run.updated_at * 1000)),
          )
        }
      }
      await this.store.put(key, {
        repo,
        sha,
        etag: response ? response.etag : current?.etag,
        noCiUntil,
        ...(noCi ? { noCi: true } : {}),
        updatedAt,
      } satisfies SavedCommit)
      const next = changed ? POLL_START : Math.min(interval * 2, POLL_MAX)
      await this.store.put(pollKey(repo, sha), {
        interval: next,
        nextAt: commitNow + next,
      } satisfies Poll)
    })
  }

  private async runs(commit: SavedCommit) {
    const records = [
      ...(
        await this.store.list<RunRecord>({ prefix: runPrefix(commit.repo, commit.sha) })
      ).values(),
    ]
    const attempts = new Set(latest(records.map(leanRun)).map((run) => `${run.id}:${run.attempt}`))
    return records.filter((run) => attempts.has(`${run.run_id}:${run.run_attempt}`))
  }

  private async commits(repo?: string, sha?: string): Promise<SavedCommit[]> {
    return [
      ...(
        await this.store.list<SavedCommit>({
          prefix: repo ? commitKey(repo, sha ?? "") : "commit:",
        })
      ).values(),
    ].toSorted((a, b) => b.updatedAt - a.updatedAt || a.sha.localeCompare(b.sha))
  }

  private async state(commit: SavedCommit, waitStart: number, now: number): Promise<CommitState> {
    const runs = await this.runs(commit)
    return {
      repo: commit.repo,
      sha: commit.sha,
      runs,
      updated_at: seconds(commit.updatedAt),
      outcome: outcome(
        verdict(
          runs.map(leanRun),
          seconds(now),
          waitStart,
          seconds(commit.updatedAt),
          SETTLE,
          commit.noCi || (commit.noCiUntil ?? 0) > now ? 0 : NO_CI,
        ),
      ),
    }
  }

  private async current(waiter: Waiter, now: number): Promise<CommitState> {
    const key = commitKey(waiter.repo, waiter.sha)
    const commit =
      (await this.store.get<SavedCommit>(key)) ??
      (waiter.sha.length < 40 ? (await this.commits(waiter.repo, waiter.sha))[0] : undefined)
    return this.state(
      commit ?? { repo: waiter.repo, sha: waiter.sha, updatedAt: 0 },
      waiter.waitStart,
      now,
    )
  }

  private async evaluate(waiter: Waiter, now: number): Promise<CommitState | null> {
    const state = await this.current(waiter, now)
    waiter.nextAt = waiter.deadline
    if (state.outcome === "pending") {
      const checkAt =
        state.runs.length === 0
          ? (waiter.waitStart + NO_CI) * 1000
          : state.runs.every((run) => run.status === "completed")
            ? (state.updated_at + SETTLE) * 1000
            : 0
      if (checkAt > now) waiter.nextAt = Math.min(waiter.nextAt, checkAt)
    } else if (state.outcome !== "no_ci") {
      if (!waiter.quotaRecorded) {
        waiter.delaySeconds = await this.services.recordWaitCompleted(
          waiter.userId,
          state.runs,
          now,
        )
        const completedAt = Math.max(0, ...state.runs.map((run) => run.updated_at))
        waiter.delayUntil = (completedAt + waiter.delaySeconds) * 1000
        waiter.notice = waiter.delaySeconds > 0
        waiter.quotaRecorded = true
        waiter.quotaAt = now
      }
      const until = waiter.delayUntil ?? 0
      if (waiter.notice && until > now) {
        waiter.nextAt = Math.min(waiter.nextAt, until)
      } else {
        if (waiter.notice) {
          const notice = await this.services.takeNotice(waiter.userId, waiter.quotaAt ?? now)
          if (notice) state.notice = notice
        }
        return state
      }
    } else {
      if (waiter.sha.length === 40) {
        const key = commitKey(waiter.repo, waiter.sha)
        const existing = await this.store.get<SavedCommit>(key)
        if (existing && !existing.noCi) {
          await this.store.put(key, { ...existing, noCi: true } satisfies SavedCommit)
        }
      }
      return state
    }
    if (waiter.deadline <= now) {
      if (waiter.notice) return { ...state, runs: [], outcome: "timeout" }
      return { ...state, outcome: "timeout" }
    }
    return null
  }

  async wait(identity: WaitIdentity, query: WaitQuery, acceptedAt: number): Promise<Response> {
    const { repo } = query
    let { sha } = query
    if (!(await this.services.hasToken(identity))) throw new RequestError(401, "Invalid CLI token")
    let config: RepoState
    try {
      config = await this.settings(repo, this.clock())
    } catch (error) {
      const gh = asGitHubError(error)
      if (gh?.kind === "rate") throw rateLimitError(gh.retryAfterAt, this.clock())
      throw error
    }
    if (config.installed) {
      let ok: boolean
      try {
        ok = await this.allowed(identity.userId, repo, config, this.clock())
      } catch (error) {
        const gh = asGitHubError(error)
        if (gh?.kind === "rate") throw rateLimitError(gh.retryAfterAt, this.clock())
        throw error
      }
      if (!ok) throw new RequestError(404, NOT_FOUND_OR_PRIVATE_MESSAGE)
    } else {
      const token = await this.pollToken(identity.userId, this.clock())
      try {
        await this.publicRepo(repo, token, this.clock())
        if (sha.length < 40) {
          sha = await resolveSha(repo, sha, token, this.clock())
        }
        const pollNow = this.clock()
        const inflight = this.pollInFlight.get(pollKey(repo, sha))
        if (inflight) {
          await inflight
        } else {
          const existing = await this.store.get<Poll>(pollKey(repo, sha))
          const previous = await this.store.get<SavedCommit>(commitKey(repo, sha))
          if (
            !existing ||
            existing.nextAt <= pollNow ||
            (previous &&
              (await this.state(previous, query.since, pollNow)).outcome === "action_required")
          ) {
            await this.runPoll(repo, sha, token, pollNow, existing?.interval ?? POLL_START / 2)
          }
        }
      } catch (error) {
        const gh = asGitHubError(error)
        if (gh?.kind === "auth") {
          throw new RequestError(
            gh.status === 401 ? 403 : 404,
            gh.status === 401
              ? "Sign in with GitHub again to wait on a public repository"
              : NOT_FOUND_OR_PRIVATE_MESSAGE,
          )
        }
        if (gh?.kind === "rate") {
          const fallbackNow = this.clock()
          const knownConfig = await this.store.get<RepoState>(repoKey(repo))
          const matchedCommit =
            (await this.store.get<SavedCommit>(commitKey(repo, sha))) ??
            (sha.length < 40 ? (await this.commits(repo, sha))[0] : undefined)
          const resolvedSha = matchedCommit?.sha ?? sha
          const existingPoll =
            resolvedSha.length === 40
              ? await this.store.get<Poll>(pollKey(repo, resolvedSha))
              : undefined
          if (knownConfig?.isPrivate === false && (existingPoll || matchedCommit)) {
            sha = resolvedSha
            const interval = Math.min((existingPoll?.interval ?? POLL_START / 2) * 2, POLL_MAX)
            const nextAt = Math.max(fallbackNow + interval, gh.retryAfterAt ?? 0)
            if (!existingPoll || existingPoll.nextAt < nextAt) {
              await this.serial(() =>
                this.store.put(pollKey(repo, sha), { interval, nextAt } satisfies Poll),
              )
            }
          } else {
            throw rateLimitError(gh.retryAfterAt, fallbackNow)
          }
        } else {
          throw error
        }
      }
    }
    return this.serial(async () => {
      const now = this.clock()
      const hasRuns = (await this.store.list({ prefix: runPrefix(repo, sha), limit: 1 })).size > 0
      const savedCommit = await this.store.get<SavedCommit>(commitKey(repo, sha))
      const waitStart =
        hasRuns || savedCommit?.noCi || (savedCommit?.noCiUntil ?? 0) > now
          ? query.since
          : Math.max(query.since, seconds(now) - (NO_CI - SETTLE))
      const waiter: Waiter = {
        ...identity,
        repo,
        repoLower: repo.toLowerCase(),
        sha,
        waitStart,
        deadline: acceptedAt + query.timeout * 1000,
        nextAt: 0,
        delaySeconds: 0,
        mode: config.installed ? "webhook" : "poll",
      }
      const result = await this.evaluate(waiter, this.clock())
      const { response, socket } = this.host.upgrade(tag(repo, sha), waiter)
      if (result) {
        this.result(socket, result)
      } else {
        this.send(socket, {
          type: "waiting",
          repo,
          sha,
          mode: waiter.mode,
          since: waiter.waitStart,
        })
      }
      await this.rearm(this.clock())
      return response
    })
  }

  async status(userId: number, repo?: string, sha?: string): Promise<CommitState[]> {
    const now = this.clock()
    if (repo) {
      const config = await this.store.get<RepoState>(repoKey(repo))
      if (!(await this.allowed(userId, repo, config, now))) {
        throw new RequestError(404, NOT_FOUND_OR_PRIVATE_MESSAGE)
      }
      const result: CommitState[] = []
      for (const commit of await this.commits(repo, sha)) {
        result.push(await this.state(commit, seconds(now), now))
        if (result.length === (sha ? 1 : 20)) break
      }
      return result
    }
    const result: CommitState[] = []
    const access = new Map<string, boolean>()
    let remoteChecks = 0
    for (const commit of await this.commits()) {
      const key = repoKey(commit.repo)
      if (!access.has(key)) {
        const config = await this.store.get<RepoState>(key)
        if (this.isRecentlyPublic(config, now)) {
          access.set(key, true)
        } else if (remoteChecks >= MAX_STATUS_REPO_CHECKS) {
          access.set(key, false)
        } else {
          remoteChecks++
          access.set(key, await this.allowed(userId, commit.repo, config, now))
        }
      }
      if (!access.get(key)) continue
      result.push(await this.state(commit, seconds(now), now))
      if (result.length === 20) break
    }
    return result
  }

  private send(socket: Socket, message: unknown) {
    try {
      socket.send(JSON.stringify(message))
    } catch {
      this.close(socket, 1011, "WebSocket send failed")
    }
  }

  private close(socket: Socket, code: number, reason?: string) {
    try {
      socket.serializeAttachment(null)
      socket.close(code, reason)
    } catch {
      // The peer may already have disconnected.
    }
  }

  private result(socket: Socket, commit: CommitState) {
    this.send(socket, { type: "result", commit })
    this.close(socket, 1000)
  }

  private async wake(socket: Socket, waiter: Waiter, now: number) {
    if (!(await this.services.hasToken(waiter))) {
      this.send(socket, { type: "error", message: "CLI token was revoked" })
      this.close(socket, 1008)
      return
    }
    if (
      waiter.mode === "webhook" &&
      !(await this.allowed(
        waiter.userId,
        waiter.repo,
        await this.store.get(repoKey(waiter.repo)),
        now,
      ))
    ) {
      this.send(socket, {
        type: "error",
        message: NOT_FOUND_OR_PRIVATE_MESSAGE,
      })
      this.close(socket, 1008)
      return
    }
    const result = await this.evaluate(waiter, now)
    if (result) this.result(socket, result)
    else socket.serializeAttachment(waiter)
  }

  closeSocket(socket: Socket) {
    this.close(socket, 1000)
    return this.serial(() => this.rearm(this.clock()))
  }

  async alarm() {
    const duePolls = new Set<string>()
    try {
      const polls = await this.store.list<Poll>({ prefix: "poll:" })
      const pollTasks: Promise<void>[] = []
      for (const [key, poll] of polls) {
        const now = this.clock()
        if (poll.nextAt > now) continue
        const [, repo, sha] = key.split(":")
        if (!repo || !sha) continue
        const waiting = this.waiters(tag(repo, sha)).filter(([, waiter]) => waiter.deadline > now)
        duePolls.add(key)
        pollTasks.push(this.alarmPoll(key, poll, waiting, now))
      }
      await Promise.all(pollTasks)
      await this.serial(async () => {
        for (const [socket, waiter] of this.waiters()) {
          const now = this.clock()
          if (
            waiter.nextAt <= now ||
            (waiter.mode === "poll" && duePolls.has(pollKey(waiter.repo, waiter.sha)))
          ) {
            try {
              await this.wake(socket, waiter, now)
            } catch {
              // Close this connection so a transient RPC failure doesn't block unrelated waiters.
              this.close(socket, 1011, "Wait evaluation failed")
            }
          }
        }
        await this.prune(this.clock())
      })
    } finally {
      await this.serial(() => this.rearm(this.clock()))
    }
  }

  private async alarmPoll(key: string, poll: Poll, waiting: [Socket, Waiter][], now: number) {
    const rateLimitedUsers = new Set<number>()
    let minRetryAt = Infinity
    let shouldBackoff = false
    for (const [socket, waiter] of waiting) {
      if (rateLimitedUsers.has(waiter.userId)) continue
      try {
        if ((await this.settings(waiter.repo, this.clock())).installed) {
          for (const [connected] of waiting) this.close(connected, 1012, "GitHub App is installed")
          return
        }
        if (!(await this.services.hasToken(waiter))) continue
        const currentNow = this.clock()
        const token = await this.pollToken(waiter.userId, currentNow)
        await this.publicRepo(waiter.repo, token, currentNow)
        await this.runPoll(waiter.repo, waiter.sha, token, now, poll.interval)
        return
      } catch (error) {
        const gh = asGitHubError(error)
        if (error instanceof RequestError || gh?.kind === "auth") {
          this.send(socket, {
            type: "error",
            message:
              error instanceof RequestError
                ? error.message
                : "GitHub denied access to workflow runs",
          })
          this.close(socket, 1008)
          continue
        }
        if (gh?.kind === "rate") {
          rateLimitedUsers.add(waiter.userId)
          shouldBackoff = true
          if (gh.retryAfterAt !== null) minRetryAt = Math.min(minRetryAt, gh.retryAfterAt)
          continue
        }
        shouldBackoff = true
        if (gh?.retryAfterAt !== null && gh?.retryAfterAt !== undefined) {
          minRetryAt = Math.min(minRetryAt, gh.retryAfterAt)
        }
        break
      }
    }
    if (shouldBackoff) {
      const interval = Math.min(poll.interval * 2, POLL_MAX)
      const retryAt = Number.isFinite(minRetryAt) ? minRetryAt : 0
      await this.serial(async () => {
        await this.store.put(key, {
          interval,
          nextAt: Math.max(this.clock() + interval, retryAt),
        } satisfies Poll)
      })
    }
  }

  private async prune(now: number) {
    const pruneAt = await this.store.get<number>("pruneAt")
    if (pruneAt !== undefined && pruneAt <= now) {
      const expired: string[] = []
      for (const [key, run] of await this.store.list<RunRecord>({ prefix: "run:" })) {
        if (run.updated_at * 1000 + 14 * DAY <= now) expired.push(key)
      }
      for (const [key, commit] of await this.store.list<SavedCommit>({ prefix: "commit:" })) {
        if (commit.updatedAt + 14 * DAY <= now) expired.push(key)
      }
      for (const [key, at] of await this.store.list<number>({ prefix: "seen:" })) {
        if (at + 7 * DAY <= now) expired.push(key)
      }
      for (const [key, cache] of await this.store.list<{ active: boolean; at: number }>({
        prefix: "workflows:",
      })) {
        if (cache.at + CACHE_TTL <= now) expired.push(key)
      }
      for (const [key, repo] of await this.store.list<RepoState>({ prefix: "repo:" })) {
        if (repo.at + (repo.installed ? 30 * DAY : DAY) <= now) expired.push(key)
      }
      for (const [key, record] of await this.store.list<InstallationRecord>({
        prefix: "installation:",
      })) {
        if (typeof record === "boolean") {
          await this.store.put(key, { active: record, at: now } satisfies InstallationRecord)
        } else if (record.at + (record.active ? 30 * DAY : 14 * DAY) <= now) {
          expired.push(key)
        }
      }
      expired.push("pruneAt")
      await deleteKeys(this.store, expired)
    }
    const expiredDevices: string[] = []
    for (const [key, device] of await this.store.list<Device>({ prefix: "cli_dev:" })) {
      if (device.expiresAt <= now) {
        expiredDevices.push(key, `cli_code:${device.code}`)
      }
    }
    await deleteKeys(this.store, expiredDevices)
  }

  private async rearm(now: number) {
    const waiting = this.waiters()
    const polling = new Set(
      waiting
        .filter(([, waiter]) => waiter.mode === "poll")
        .map(([, waiter]) => pollKey(waiter.repoLower, waiter.sha)),
    )
    let next = Math.min(Infinity, ...waiting.map(([, waiter]) => waiter.nextAt))
    const orphanPolls: string[] = []
    for (const [key, poll] of await this.store.list<Poll>({ prefix: "poll:" })) {
      if (polling.has(key)) next = Math.min(next, poll.nextAt)
      else orphanPolls.push(key)
    }
    await deleteKeys(this.store, orphanPolls)
    const devices = await this.store.list<Device>({ prefix: "cli_dev:" })
    for (const device of devices.values()) next = Math.min(next, device.expiresAt)
    let pruneAt = await this.store.get<number>("pruneAt")
    if (pruneAt === undefined) {
      let hasPrunable = false
      for (const prefix of PRUNABLE_PREFIXES) {
        if ((await this.store.list({ prefix, limit: 1 })).size > 0) {
          hasPrunable = true
          break
        }
      }
      if (hasPrunable) {
        pruneAt = now + DAY
        await this.store.put("pruneAt", pruneAt)
      }
    }
    if (pruneAt !== undefined) next = Math.min(next, pruneAt)
    const old = await this.store.getAlarm()
    if (Number.isFinite(next)) {
      const scheduled = Math.max(now + 1, next)
      if (old !== scheduled) await this.store.setAlarm(scheduled)
    } else if (old !== null) {
      await this.store.deleteAlarm()
    }
  }

  startDevice(label: string, ipHash?: string) {
    return this.serial(async () => {
      const now = this.clock()
      await this.prune(now)
      // Limit outstanding requests globally and per client IP to keep storage and alarm work bounded.
      const devices = await this.store.list<Device>({
        prefix: "cli_dev:",
        limit: MAX_PENDING_DEVICES,
      })
      if (devices.size >= MAX_PENDING_DEVICES) return null
      if (ipHash) {
        let pendingForIp = 0
        for (const device of devices.values()) {
          if (device.ipHash === ipHash && !device.approval && device.expiresAt > now) {
            pendingForIp++
            if (pendingForIp >= MAX_PENDING_DEVICES_PER_IP) return null
          }
        }
      }
      const deviceCode = randomHex(32)
      let code: string
      do {
        const value = randomHex(4).toUpperCase()
        code = `${value.slice(0, 4)}-${value.slice(4)}`
      } while (await this.store.get(`cli_code:${code}`))
      await this.store.transaction(async (store) => {
        await store.put(`cli_dev:${deviceCode}`, {
          code,
          label,
          expiresAt: now + 10 * MINUTE,
          ...(ipHash ? { ipHash } : {}),
        } satisfies Device)
        await store.put(`cli_code:${code}`, deviceCode)
      })
      await this.rearm(now)
      return { device_code: deviceCode, user_code: code, expires_in: 600, interval: 5 }
    })
  }

  async deviceInfo(code: string) {
    const key = await this.store.get<string>(`cli_code:${code}`)
    const device = key && (await this.store.get<Device>(`cli_dev:${key}`))
    return device && device.expiresAt > this.clock() && !device.approval
      ? { label: device.label }
      : null
  }

  approveDevice(code: string, userId: number) {
    return this.serial(async () => {
      const key = await this.store.get<string>(`cli_code:${code}`)
      if (!key) return false
      const device = await this.store.get<Device>(`cli_dev:${key}`)
      if (!device || device.expiresAt <= this.clock() || device.approval) return false
      const approval = await this.services.createToken(userId, device.label)
      if (!approval) return false
      await this.store.put(`cli_dev:${key}`, { ...device, approval })
      return true
    })
  }

  pollDevice(deviceCode: string) {
    return this.serial(async () => {
      const key = `cli_dev:${deviceCode}`
      const device = await this.store.get<Device>(key)
      if (!device || device.expiresAt <= this.clock()) return { status: "expired" }
      if (!device.approval) return { status: "pending" }
      await this.store.transaction(async (store) => {
        await store.delete([key, `cli_code:${device.code}`])
      })
      await this.rearm(this.clock())
      return { status: "approved", ...device.approval }
    })
  }
}
