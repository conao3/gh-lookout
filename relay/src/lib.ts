import * as z from "zod"

export interface RunRecord {
  repo: string
  run_id: number
  run_attempt: number
  head_sha: string
  head_branch: string
  workflow: string
  event: string
  status: string
  conclusion: string | null
  html_url: string
  updated_at: number
}

export interface Account {
  id: number
  login: string
}

export const AccountSchema = z.object({ id: z.number(), login: z.string() })

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return null
  }
}

const encoder = new TextEncoder()

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function hmac(secret: string, body: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return crypto.subtle.sign("HMAC", key, encoder.encode(body))
}

export async function sign(secret: string, body: string): Promise<string> {
  return `sha256=${hex(await hmac(secret, body))}`
}

function fromHex(text: string): Uint8Array<ArrayBuffer> | null {
  if (text.length % 2 !== 0 || !/^[a-f\d]+$/i.test(text)) return null
  const out = new Uint8Array(new ArrayBuffer(text.length / 2))
  for (let i = 0; i < text.length; i += 2) {
    out[i / 2] = Number.parseInt(text.slice(i, i + 2), 16)
  }
  return out
}

export async function verify(
  secret: string,
  body: string,
  header: string | null,
): Promise<boolean> {
  if (!secret || header === null || !header.startsWith("sha256=")) return false
  const signature = fromHex(header.slice(7))
  if (!signature || signature.byteLength !== 32) return false
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  )
  return crypto.subtle.verify("HMAC", key, signature, encoder.encode(body))
}

export function weekOf(ms: number): string {
  const day = new Date(ms).getUTCDay()
  const monday = Math.floor(ms / 86_400_000) - ((day + 6) % 7)
  return new Date(monday * 86_400_000).toISOString().slice(0, 10)
}

export const REPO = /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/i
export const SHA = /^[a-f\d]{7,40}$/i
export const USER_CODE = /^[A-F\d]{4}-[A-F\d]{4}$/
export const DAY = 86_400_000
export const seconds = (ms: number) => Math.floor(ms / 1000)

export function validRepo(repo: string): boolean {
  return REPO.test(repo) && !repo.endsWith("/.") && !repo.endsWith("/..")
}

export function randomHex(length: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(length)).buffer)
}

export async function tokenHash(token: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(token)))
}

export const GitHubRun = z.object({
  id: z.number().int().nonnegative(),
  run_attempt: z.number().int().nonnegative().nullish(),
  name: z.string().nullish(),
  head_sha: z.string().regex(/^[a-f\d]{40}$/i),
  head_branch: z.string().nullish(),
  event: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  html_url: z.string(),
  updated_at: z.string().refine((value) => Number.isFinite(Date.parse(value))),
})

export function runRecord(repo: string, run: z.infer<typeof GitHubRun>): RunRecord {
  return {
    repo,
    run_id: run.id,
    run_attempt: run.run_attempt ?? 1,
    head_sha: run.head_sha.toLowerCase(),
    head_branch: run.head_branch ?? "",
    workflow: run.name ?? "",
    event: run.event,
    status: run.status ?? "requested",
    conclusion: run.conclusion ?? null,
    html_url: run.html_url,
    updated_at: Math.max(0, seconds(Date.parse(run.updated_at))),
  }
}

const Installation = z.object({ id: z.number(), account: AccountSchema })

export const WorkflowEvent = z.object({
  workflow_run: GitHubRun,
  repository: z.object({
    full_name: z.string().refine(validRepo),
    private: z.boolean(),
    owner: AccountSchema,
  }),
  installation: z.object({ id: z.number() }),
})

const Repository = z.object({
  full_name: z.string().refine(validRepo),
  private: z.boolean().optional(),
})
export const InstallationEvent = z.object({
  action: z.enum(["created", "deleted", "suspend", "unsuspend", "added", "removed"]),
  installation: Installation,
  repositories: z.array(Repository).optional(),
  repositories_added: z.array(Repository).optional(),
  repositories_removed: z.array(Repository).optional(),
})

export interface RepoState {
  installed: boolean
  isPrivate?: boolean
  visibilityAt?: number
  installationId?: number
  at: number
}

export type Outcome = "pending" | "succeeded" | "failed" | "no_ci" | "action_required" | "timeout"
export interface CommitState {
  repo: string
  sha: string
  outcome: Outcome
  updated_at: number
  runs: RunRecord[]
  notice?: string
}

export interface WaitQuery {
  repo: string
  sha: string
  timeout: number
  since: number
}

export const MAX_WAIT_TIMEOUT = 7200

export function waitQuery(params: URLSearchParams, now: number): WaitQuery | null {
  const repo = params.get("repo") ?? ""
  const sha = params.get("sha") ?? ""
  const timeout = params.get("timeout") ?? ""
  const rawSince = params.get("since")
  const nowSeconds = seconds(now)
  if (!validRepo(repo) || !SHA.test(sha) || !/^\d+$/.test(timeout)) return null
  if (rawSince !== null && (!/^\d+$/.test(rawSince) || !Number.isSafeInteger(Number(rawSince))))
    return null
  const timeoutSeconds = Number(timeout)
  if (timeoutSeconds < 1 || timeoutSeconds > MAX_WAIT_TIMEOUT) return null
  const minSince = Math.max(0, nowSeconds - MAX_WAIT_TIMEOUT)
  const since =
    rawSince === null ? nowSeconds : Math.max(minSince, Math.min(nowSeconds, Number(rawSince)))
  return {
    repo,
    sha: sha.toLowerCase(),
    timeout: timeoutSeconds,
    since,
  }
}

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message)
  }
}
