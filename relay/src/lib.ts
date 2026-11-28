import * as z from "zod"

/** A workflow run in the shape the gh-lookout daemon reads on `POST /relay`. */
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

/** The body of `POST /relay`. */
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

/** `sha256=<hex>` of `body` signed with `secret`, as GitHub and the daemon expect. */
export async function sign(secret: string, body: string): Promise<string> {
  return `sha256=${hex(await hmac(secret, body))}`
}

/** Check a `sha256=<hex>` signature in constant time. */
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
    full_name: z.string(),
    owner: z.object({ id: z.number(), login: z.string() }),
  }),
  installation: z.object({ id: z.number() }),
})

/** Parse a `workflow_run` webhook body into the fields the relay keeps. */
export function parseWorkflowRun(
  body: string,
): { installation: number; account: Account; run: RunRecord } | null {
  const parsed = WorkflowRunPayload.safeParse(JSON.parse(body))
  if (!parsed.success) return null
  const { workflow_run: wr, repository, installation } = parsed.data
  return {
    installation: installation.id,
    account: { id: repository.owner.id, login: repository.owner.login },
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

/** The week a time falls in, as the date (`YYYY-MM-DD`) of its Monday in UTC. */
export function weekOf(ms: number): string {
  const day = new Date(ms).getUTCDay()
  const monday = Math.floor(ms / 86_400_000) - ((day + 6) % 7)
  return new Date(monday * 86_400_000).toISOString().slice(0, 10)
}

export interface Plan {
  /** Completed runs counted this week after this run. */
  count: number
  /** When to deliver, in milliseconds since the epoch. */
  dueAt: number
  delayed: boolean
  /** Whether this delivery carries the weekly notice. */
  notice: boolean
}

/**
 * Decide how to deliver a run. Only completed runs count toward the free quota. A sponsor's
 * runs are never delayed; others' runs are delayed once the week's completed runs exceed `free`.
 */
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

/** Seconds to wait before retrying a delivery after `attempts` failures; null to give up. */
export function retryAfter(attempts: number, firstAt: number, now: number): number | null {
  if (now - firstAt > 3 * 24 * 3600 * 1000) return null
  const steps = [60, 300, 1800]
  return steps[Math.min(attempts - 1, steps.length - 1)] ?? 1800
}

/** A storage key that sorts by due time. */
export function queueKey(dueAt: number, delivery: string): string {
  return `q:${String(dueAt).padStart(15, "0")}:${delivery}`
}

export function noticeText(maintainer: string, free: number, delaySeconds: number): string {
  return (
    `gh-lookout relay: this installation passed ${free} completed runs this week, ` +
    `so notifications are delayed by ${Math.round(delaySeconds / 60)} minutes. ` +
    `Sponsor https://github.com/sponsors/${maintainer} to remove the delay.`
  )
}

/** What the daemon answered to a test delivery. */
export type PingResult =
  | { ok: true; version: string }
  | { ok: false; status: number | null; reason: string }

/** The sentence the account page shows for a test delivery's result. */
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
