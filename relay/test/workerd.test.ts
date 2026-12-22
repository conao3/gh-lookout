import { describe, expect, it } from "vite-plus/test"
import { sign } from "../src/lib.ts"

interface FsLike {
  mkdtempSync(prefix: string): string
  readdirSync(
    dir: string,
    opts: { withFileTypes: true },
  ): Array<{
    name: string
    isDirectory(): boolean
  }>
  readFileSync(file: string, encoding?: string): string | Uint8Array<ArrayBuffer>
  rmSync(dir: string, opts: { recursive: boolean; force: boolean }): void
}

interface PathLike {
  dirname(p: string): string
  join(...parts: string[]): string
  relative(from: string, to: string): string
}

interface OsLike {
  tmpdir(): string
}

interface UrlLike {
  fileURLToPath(url: string): string
}

interface ChildProcessLike {
  execFileSync(cmd: string, args: string[], opts: { cwd: string; stdio: "ignore" }): void
}

interface ModuleLike {
  createRequire(url: string): {
    (id: string): unknown
    resolve(id: string): string
  }
}

interface WsClientInstance {
  on(event: "open", cb: () => void): void
  on(event: "message", cb: (data: unknown) => void): void
  on(event: "close", cb: (code: number) => void): void
  on(event: "error", cb: (err: Error) => void): void
  send(data: string): void
  close(): void
}

type WsClientCtor = new (url: string, opts: { headers: Record<string, string> }) => WsClientInstance

interface MiniflareResponse {
  status: number
  headers: Headers
  text(): Promise<string>
  json(): Promise<unknown>
}

interface MiniflareInstance {
  ready: Promise<URL>
  dispatchFetch(url: string, init?: Record<string, unknown>): Promise<MiniflareResponse>
  unsafeEvictDurableObject(
    scriptName: string,
    className: string,
    options: { name: string; webSockets?: "close" | "hibernate" },
  ): Promise<void>
  dispose(): Promise<void>
}

interface MiniflareModule {
  Miniflare: new (options: Record<string, unknown>) => MiniflareInstance
  Response: {
    json(data: unknown, init?: { status?: number }): unknown
  }
}

function loadNodeModule<T>(specifier: string): Promise<T> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return import(specifier) as Promise<T>
}

async function generatePkcs8Pem(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )
  if (!("privateKey" in pair)) throw new Error("expected CryptoKeyPair")
  const exported = await crypto.subtle.exportKey("pkcs8", pair.privateKey)
  if (!(exported instanceof ArrayBuffer)) throw new Error("expected ArrayBuffer")
  const bytes = new Uint8Array(exported)
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----`
}

function collectBundleModules(
  fs: FsLike,
  path: PathLike,
  root: string,
  current = root,
  out: Record<string, { type: "esm" | "data"; contents: string | Uint8Array<ArrayBuffer> }> = {},
) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name)
    if (entry.isDirectory()) {
      collectBundleModules(fs, path, root, full, out)
      continue
    }
    if (entry.name.endsWith(".map")) continue
    const rel = path.relative(root, full).replaceAll("\\", "/")
    if (rel === "index.js") {
      const text = fs.readFileSync(full, "utf8")
      if (typeof text !== "string") throw new Error("expected string ESM bundle")
      out[rel] = { type: "esm", contents: text }
    } else {
      const raw = fs.readFileSync(full)
      if (typeof raw === "string") throw new Error("expected binary data module")
      const copy = new Uint8Array(new ArrayBuffer(raw.byteLength))
      copy.set(raw)
      out[rel] = { type: "data", contents: copy }
    }
  }
  return out
}

async function openWaitSocket(
  WsClient: WsClientCtor,
  url: string,
  token: string,
): Promise<{
  send: (data: string) => void
  nextMessage: (index: number) => Promise<string>
  closedCode: Promise<number>
  close: () => void
}> {
  const inbox: string[] = []
  let notify: (() => void) | null = null
  const ws = new WsClient(url, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  })
  ws.on("message", (data) => {
    if (typeof data === "string") {
      inbox.push(data)
    } else if (data instanceof Uint8Array) {
      inbox.push(new TextDecoder().decode(data))
    } else {
      inbox.push(String(data))
    }
    notify?.()
  })
  const closedCode = new Promise<number>((resolve) => {
    ws.on("close", (code) => {
      notify?.()
      resolve(code)
    })
  })
  await new Promise<void>((resolve, reject) => {
    ws.on("open", () => resolve())
    ws.on("error", (err) => reject(err))
  })
  return {
    send: (data: string) => ws.send(data),
    close: () => ws.close(),
    closedCode,
    nextMessage: async (index: number) => {
      const deadline = Date.now() + 8000
      while (inbox.length <= index) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for message ${index}`)
        await new Promise<void>((resolve) => {
          notify = resolve
          setTimeout(resolve, 50)
        })
      }
      return inbox[index] ?? ""
    },
  }
}

describe("workerd integration: Owner WebSocket Hibernation, auto-response, and DO alarm", () => {
  it("hibernates active Owner WebSockets, answers ping with pong while evicted, and wakes on webhook and alarm", async () => {
    const fs = await loadNodeModule<FsLike>("node:fs")
    const os = await loadNodeModule<OsLike>("node:os")
    const path = await loadNodeModule<PathLike>("node:path")
    const nodeUrl = await loadNodeModule<UrlLike>("node:url")
    const cp = await loadNodeModule<ChildProcessLike>("node:child_process")
    const mod = await loadNodeModule<ModuleLike>("node:module")

    const relayDir = path.dirname(path.dirname(nodeUrl.fileURLToPath(import.meta.url)))
    const req = mod.createRequire(import.meta.url)
    const wranglerReq = mod.createRequire(req.resolve("wrangler"))
    const miniflarePath = wranglerReq.resolve("miniflare")
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const { Miniflare, Response: MfResponse } = wranglerReq("miniflare") as MiniflareModule
    const miniflareReq = mod.createRequire(miniflarePath)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const WsClient = miniflareReq("ws") as WsClientCtor

    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "lookout-workerd-"))
    let mf: MiniflareInstance | null = null
    try {
      cp.execFileSync(
        path.join(relayDir, "node_modules/.bin/wrangler"),
        ["deploy", "--dry-run", "--outdir", outdir],
        { cwd: relayDir, stdio: "ignore" },
      )
      const modules = collectBundleModules(fs, path, outdir)
      const appPrivateKey = await generatePkcs8Pem()
      const publicUrl = "https://lookout.test"
      const webhookSecret = "workerd-webhook-secret"

      mf = new Miniflare({
        host: "127.0.0.1",
        port: 0,
        enableDevRegistry: false,
        telemetry: { enabled: false },
        workers: [
          {
            dev: {
              outboundService: {
                type: "fetcher",
                handler: (request: { url: string }) => {
                  if (request.url.includes("/login/oauth/access_token")) {
                    return MfResponse.json({ access_token: "ghu_workerd" })
                  }
                  if (request.url.endsWith("/user")) {
                    return MfResponse.json({ id: 12, login: "octocat" })
                  }
                  if (request.url.includes("/user/installations")) {
                    return MfResponse.json({
                      total_count: 1,
                      installations: [
                        {
                          id: 55,
                          account: { id: 1, login: "Example" },
                          repository_selection: "all",
                        },
                      ],
                    })
                  }
                  if (request.url.endsWith("/repos/Example/Project/installation")) {
                    return MfResponse.json({ id: 55, suspended_at: null })
                  }
                  return MfResponse.json({ private: false })
                },
              },
            },
            config: {
              name: "gh-lookout-relay",
              compatibilityDate: "2026-11-13",
              manifest: {
                mainModule: "index.js",
                modulesRoot: outdir,
                modules,
              },
              exports: {
                Owner: { type: "durable-object", storage: "sqlite" },
                User: { type: "durable-object", storage: "sqlite" },
                Sponsors: { type: "durable-object", storage: "sqlite" },
              },
              env: {
                OWNERS: {
                  type: "durable-object",
                  worker: "gh-lookout-relay",
                  exportName: "Owner",
                },
                USERS: {
                  type: "durable-object",
                  worker: "gh-lookout-relay",
                  exportName: "User",
                },
                SPONSORS: {
                  type: "durable-object",
                  worker: "gh-lookout-relay",
                  exportName: "Sponsors",
                },
                FREE_COMPLETED_PER_WEEK: { type: "text", value: "500" },
                DELAY_SECONDS: { type: "text", value: "600" },
                MAINTAINER: { type: "text", value: "conao3" },
                PUBLIC_URL: { type: "text", value: publicUrl },
                APP_ID: { type: "text", value: "12345" },
                APP_PRIVATE_KEY: { type: "text", value: appPrivateKey },
                CLIENT_ID: { type: "text", value: "cid" },
                CLIENT_SECRET: { type: "text", value: "csecret" },
                WEBHOOK_SECRET: { type: "text", value: webhookSecret },
                SPONSORS_WEBHOOK_SECRET: { type: "text", value: "sponsors-secret" },
                SESSION_SECRET: { type: "text", value: "workerd-session-secret" },
              },
            },
          },
        ],
      })
      const runtimeUrl = await mf.ready

      // 1. Complete OAuth sign-in and device login in SQLite Durable Objects.
      const signin = await mf.dispatchFetch(`${publicUrl}/signin`, { redirect: "manual" })
      expect(signin.status).toBe(303)
      const stateCookie = signin.headers.get("Set-Cookie")?.split(";")[0] ?? ""
      const stateParam =
        new URL(signin.headers.get("Location") ?? "").searchParams.get("state") ?? ""

      const cb = await mf.dispatchFetch(
        `${publicUrl}/callback?code=workerd_code&state=${encodeURIComponent(stateParam)}`,
        {
          redirect: "manual",
          headers: { Cookie: stateCookie },
        },
      )
      expect(cb.status).toBe(303)
      const sessionCookie =
        cb.headers
          .getSetCookie()
          .find((c) => c.startsWith("lookout_session="))
          ?.split(";")[0] ?? ""
      expect(sessionCookie).toContain("lookout_session=")

      const startDevice = await mf.dispatchFetch(`${publicUrl}/api/cli/login/start`, {
        method: "POST",
        body: JSON.stringify({ label: "workerd-test" }),
      })
      expect(startDevice.status).toBe(200)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const { user_code: userCode, device_code: deviceCode } = (await startDevice.json()) as {
        user_code: string
        device_code: string
      }

      const verifyRes = await mf.dispatchFetch(`${publicUrl}/cli/verify`, {
        method: "POST",
        headers: {
          Cookie: sessionCookie,
          Origin: publicUrl,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code: userCode }).toString(),
      })
      expect(verifyRes.status).toBe(200)

      const pollRes = await mf.dispatchFetch(`${publicUrl}/api/cli/login/poll`, {
        method: "POST",
        body: JSON.stringify({ device_code: deviceCode }),
      })
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const { token } = (await pollRes.json()) as { token: string }
      expect(token).toMatch(/^lkt_12_/)

      const sendWebhook = async (headSha: string, status: string) => {
        const body = JSON.stringify({
          installation: { id: 55 },
          repository: {
            full_name: "Example/Project",
            private: false,
            owner: { login: "Example", id: 1 },
          },
          workflow_run: {
            id: 901,
            name: "CI",
            run_attempt: 1,
            status,
            conclusion: null,
            head_sha: headSha,
            head_branch: "main",
            event: "push",
            updated_at: new Date().toISOString(),
            html_url: "https://github.com/Example/Project/actions/runs/901",
          },
        })
        const res = await mf?.dispatchFetch(`${publicUrl}/github`, {
          method: "POST",
          body,
          headers: {
            "X-GitHub-Event": "workflow_run",
            "X-GitHub-Delivery": crypto.randomUUID(),
            "X-Hub-Signature-256": await sign(webhookSecret, body),
          },
        })
        expect(res?.status).toBe(202)
      }

      // 2. Connect real TCP WebSocket #1 (timeout=2s), hibernate Owner DO, verify ping->pong auto-response, and wake via real workerd alarm().
      const sha1 = "a".repeat(40)
      const ws1 = await openWaitSocket(
        WsClient,
        `ws://${runtimeUrl.host}/ws/wait?repo=Example/Project&sha=${sha1}&timeout=2`,
        token,
      )
      expect(JSON.parse(await ws1.nextMessage(0))).toMatchObject({
        type: "waiting",
        repo: "Example/Project",
        sha: sha1,
        mode: "webhook",
      })

      await sendWebhook(sha1, "in_progress")
      await mf.unsafeEvictDurableObject("gh-lookout-relay", "Owner", {
        name: "example",
        webSockets: "hibernate",
      })

      ws1.send("ping")
      expect(await ws1.nextMessage(1)).toBe("pong")

      expect(JSON.parse(await ws1.nextMessage(2))).toMatchObject({
        type: "result",
        commit: {
          repo: "Example/Project",
          sha: sha1,
          outcome: "timeout",
          runs: [expect.objectContaining({ run_id: 901, status: "in_progress" })],
        },
      })
      expect(await ws1.closedCode).toBe(1000)

      // 3. Connect WebSocket #2, hibernate Owner DO again, and verify a signed action_required webhook wakes the hibernated socket immediately.
      const sha2 = "b".repeat(40)
      const ws2 = await openWaitSocket(
        WsClient,
        `ws://${runtimeUrl.host}/ws/wait?repo=Example/Project&sha=${sha2}&timeout=60`,
        token,
      )
      expect(JSON.parse(await ws2.nextMessage(0))).toMatchObject({
        type: "waiting",
        sha: sha2,
      })

      await mf.unsafeEvictDurableObject("gh-lookout-relay", "Owner", {
        name: "example",
        webSockets: "hibernate",
      })
      await sendWebhook(sha2, "action_required")

      expect(JSON.parse(await ws2.nextMessage(1))).toMatchObject({
        type: "result",
        commit: {
          repo: "Example/Project",
          sha: sha2,
          outcome: "action_required",
        },
      })
      ws2.close()
    } finally {
      await mf?.dispose()
      fs.rmSync(outdir, { recursive: true, force: true })
    }
  }, 25_000)
})
