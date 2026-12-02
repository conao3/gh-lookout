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

export interface RelayDelivery {
  delivery: string
  run: RunRecord
  delayed: boolean
  notice: string | null
}

export interface Account {
  id: number
  login: string
}

export const AccountSchema = z.object({ id: z.number(), login: z.string() })

const InstallationId = z.object({ id: z.number() })

export const InstallationEvent = z.object({
  action: z.enum(["deleted", "suspend", "unsuspend"]),
  installation: InstallationId,
})

export const InstallationRepositoriesEvent = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("removed"),
    installation: InstallationId,
    repositories_removed: z.array(InstallationId),
  }),
  z.object({
    action: z.literal("added"),
    installation: InstallationId,
    repositories_added: z.array(InstallationId),
  }),
])

export const AuthorizationEvent = z.object({
  action: z.literal("revoked"),
  sender: AccountSchema,
})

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

export async function verify(
  secret: string,
  body: string,
  header: string | null,
): Promise<boolean> {
  if (header === null || !header.startsWith("sha256=")) return false
  const expected = await sign(secret, body)
  if (expected.length !== header.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i)
  return diff === 0
}

const WorkflowRunPayload = z.object({
  workflow_run: z.object({
    id: z.number(),
    run_attempt: z.number().optional(),
    name: z.string().nullish(),
    head_sha: z.string(),
    head_branch: z.string().nullish(),
    event: z.string(),
    status: z.string().nullish(),
    conclusion: z.string().nullish(),
    html_url: z.string(),
    updated_at: z.string(),
  }),
  repository: z.object({
    id: z.number(),
    private: z.boolean(),
    full_name: z.string(),
    owner: z.object({ id: z.number(), login: z.string() }),
  }),
  installation: InstallationId,
})

export interface ParsedWorkflowRun {
  installation: number
  account: Account
  repoId: number
  isPrivate: boolean
  run: RunRecord
}

export function parseWorkflowRun(body: string): ParsedWorkflowRun | null {
  const parsed = WorkflowRunPayload.safeParse(parseJson(body))
  if (!parsed.success) return null
  const { workflow_run: wr, repository, installation } = parsed.data
  return {
    installation: installation.id,
    account: repository.owner,
    repoId: repository.id,
    isPrivate: repository.private,
    run: {
      repo: repository.full_name,
      run_id: wr.id,
      run_attempt: wr.run_attempt ?? 1,
      head_sha: wr.head_sha,
      head_branch: wr.head_branch ?? "",
      workflow: wr.name ?? "",
      event: wr.event,
      status: wr.status ?? "requested",
      conclusion: wr.conclusion ?? null,
      html_url: wr.html_url,
      updated_at: Math.max(0, Math.floor(Date.parse(wr.updated_at) / 1000)),
    },
  }
}

export function weekOf(ms: number): string {
  const day = new Date(ms).getUTCDay()
  const monday = Math.floor(ms / 86_400_000) - ((day + 6) % 7)
  return new Date(monday * 86_400_000).toISOString().slice(0, 10)
}

export interface Plan {
  count: number
  dueAt: number
  delayed: boolean
  notice: boolean
}

export function plan(args: {
  run: RunRecord
  countBefore: number
  sponsor: boolean
  free: number
  delaySeconds: number
  noticed: boolean
  now: number
}): Plan {
  const count = args.countBefore + (args.run.status === "completed" ? 1 : 0)
  const delayed = !args.sponsor && count > args.free
  return {
    count,
    dueAt: args.now + (delayed ? args.delaySeconds * 1000 : 0),
    delayed,
    notice: delayed && !args.noticed,
  }
}

export function retryAfter(attempts: number, firstAt: number, now: number): number | null {
  if (now - firstAt >= 3 * 24 * 3600 * 1000) return null
  const steps = [60, 300, 1800]
  return steps[Math.min(attempts - 1, steps.length - 1)] ?? 1800
}

export const timeKey = (at: number) => String(at).padStart(15, "0")
export const keyTime = (key: string) => Number(key.split(":")[1])

export const queueKey = (dueAt: number, installationId: number, delivery: string) =>
  `q:${timeKey(dueAt)}:${installationId}:${delivery}`

export const recordKey = (receivedAt: number, installationId: number, delivery: string) =>
  `r:${timeKey(receivedAt)}:${installationId}:${delivery}`

export function noticeText(maintainer: string, free: number, delaySeconds: number): string {
  return (
    `gh-lookout relay: your account passed ${free} completed runs this week, ` +
    `so notifications are delayed by ${Math.round(delaySeconds / 60)} minutes. ` +
    `Sponsor https://github.com/sponsors/${maintainer} to remove the delay.`
  )
}

export type PingResult =
  | { ok: true; version: string }
  | { ok: false; status: number | null; reason: string }

export function pingMessage(result: PingResult): { tone: "ok" | "bad"; text: string } {
  if (result.ok) return { tone: "ok", text: `Your daemon answered (gh-lookout ${result.version}).` }
  switch (result.status) {
    case 401:
      return {
        tone: "bad",
        text: "Your daemon has a different secret. Save the secret again and restart it.",
      }
    case 404:
      return {
        tone: "bad",
        text: "Your daemon has no relay secret. Add [relay] secret_file and restart it.",
      }
    case 400:
      return { tone: "bad", text: "Your daemon is older than 0.1.3. Update gh-lookout." }
    default:
      return { tone: "bad", text: `Could not reach your daemon: ${result.reason}.` }
  }
}
