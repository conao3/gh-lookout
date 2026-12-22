import { afterEach, describe, expect, it, vi } from "vite-plus/test"
import {
  GitHubError,
  appJwt,
  asGitHubError,
  clearGitHubCaches,
  exchangeCode,
  nextPage,
  refreshUserToken,
  repoInstallation,
  responseError,
} from "../src/github.ts"

const now = Date.parse("2026-11-30T12:00:00Z")

afterEach(() => {
  clearGitHubCaches()
  vi.unstubAllGlobals()
})

describe("github.ts error classification and pagination", () => {
  it("classifies 429 and rate-limited 403 responses with seconds, HTTP-date, and X-RateLimit-Reset headers", () => {
    const bySeconds = responseError(
      new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
      now,
    )
    expect(bySeconds.kind).toBe("rate")
    expect(bySeconds.retryAfterAt).toBe(now + 30_000)

    const dateTarget = now + 90_000
    const byDate = responseError(
      new Response(null, {
        status: 403,
        headers: { "Retry-After": new Date(dateTarget).toUTCString() },
      }),
      now,
    )
    expect(byDate.kind).toBe("rate")
    expect(byDate.retryAfterAt).toBe(dateTarget)

    const resetSeconds = Math.floor((now + 120_000) / 1000)
    const byReset = responseError(
      new Response(null, {
        status: 403,
        headers: {
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(resetSeconds),
        },
      }),
      now,
    )
    expect(byReset.kind).toBe("rate")
    expect(byReset.retryAfterAt).toBe(resetSeconds * 1000)

    expect(responseError(new Response(null, { status: 401 }), now).kind).toBe("auth")
    expect(responseError(new Response(null, { status: 403 }), now).kind).toBe("auth")
    expect(responseError(new Response(null, { status: 404 }), now).kind).toBe("auth")
    expect(responseError(new Response(null, { status: 502 }), now).kind).toBe("transient")

    // Verify RPC error round-trip reconstruction when prototype is stripped.
    const cloned = new Error(bySeconds.message)
    expect(asGitHubError(cloned)).toMatchObject({
      kind: "rate",
      status: 429,
      retryAfterAt: now + 30_000,
    })
  })

  it("advances pagination via Link headers, stops on partial pages or maxPages, and rejects invalid Link pages", () => {
    const withNext = new Response(null, {
      headers: {
        Link: '<https://api.github.com/user/installations?per_page=100&page=2>; rel="next", <https://api.github.com/user/installations?per_page=100&page=4>; rel="last"',
      },
    })
    expect(nextPage(withNext, 1, 400, 100)).toBe(2)

    const withoutNext = new Response(null, {
      headers: {
        Link: '<https://api.github.com/user/installations?per_page=100&page=1>; rel="prev"',
      },
    })
    expect(nextPage(withoutNext, 2, 200, 50)).toBeNull()

    // Fallback without Link header stops when itemCount < PAGE_SIZE even if total_count is larger.
    expect(nextPage(new Response(null), 1, 500, 40)).toBeNull()
    expect(nextPage(new Response(null), 1, 500, 100)).toBe(2)

    // Max page cap prevents infinite loops.
    expect(nextPage(withNext, 20, 5000, 100, 20)).toBeNull()

    // Backwards or malformed page numbers throw GitHubError("transient", 200).
    const backwards = new Response(null, {
      headers: { Link: '<https://api.github.com/items?page=1>; rel="next"' },
    })
    expect(() => nextPage(backwards, 2, 300)).toThrow(GitHubError)
  })
})

describe("github.ts installations, OAuth token exchange/refresh, and RS256 appJwt", () => {
  it("handles active, missing, and suspended installations and sends X-GitHub-Api-Version", async () => {
    const seenHeaders: Headers[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL, init?: RequestInit) => {
        seenHeaders.push(new Headers(init?.headers))
        if (url.pathname.includes("/Missing/")) return new Response(null, { status: 404 })
        if (url.pathname.includes("/Suspended/")) {
          return Response.json({ id: 77, suspended_at: "2026-11-30T00:00:00Z" })
        }
        return Response.json({ id: 55, suspended_at: null })
      }),
    )

    expect(await repoInstallation("Example/Active", "jwt-token")).toBe(55)
    expect(await repoInstallation("Example/Missing", "jwt-token")).toBeNull()
    expect(await repoInstallation("Example/Suspended", "jwt-token")).toBeNull()
    expect(seenHeaders[0]?.get("X-GitHub-Api-Version")).toBe("2022-11-28")
  })

  it("exchanges OAuth codes, refreshes tokens, and classifies bad_refresh_token and missing refresh tokens", async () => {
    const responses = [
      Response.json({
        access_token: "ghu_1",
        refresh_token: "ghr_1",
        expires_in: 28_800,
        refresh_token_expires_in: 15_897_600,
      }),
      Response.json({ error: "bad_refresh_token" }, { status: 200 }),
      Response.json({ access_token: "ghu_no_refresh" }, { status: 200 }),
      Response.json({ unexpected: true }, { status: 500 }),
    ]
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => responses.shift() ?? new Response(null, { status: 500 })),
    )

    const exchanged = await exchangeCode("cid", "csecret", "oauth-code", now)
    expect(exchanged).toEqual({
      accessToken: "ghu_1",
      refreshToken: "ghr_1",
      accessExpiresAt: now + 28_800_000,
      refreshExpiresAt: now + 15_897_600_000,
    })

    await expect(refreshUserToken("cid", "csecret", "expired-ghr", now)).rejects.toMatchObject({
      kind: "auth",
    })
    await expect(refreshUserToken("cid", "csecret", "ghr-missing-next", now)).rejects.toMatchObject(
      {
        kind: "auth",
        status: 200,
      },
    )
    await expect(exchangeCode("cid", "csecret", "broken", now)).rejects.toMatchObject({
      kind: "transient",
    })
  })

  it("signs verifiable RS256 app JWTs, caches keys/tokens safely, and guides PKCS#1 conversion", async () => {
    const rsaLabel = ["RSA", "PRIVATE", "KEY"].join(" ")
    const pkcs8Label = ["PRIVATE", "KEY"].join(" ")
    await expect(
      appJwt("12345", `-----BEGIN ${rsaLabel}-----\nMIIB...\n-----END ${rsaLabel}-----`, now),
    ).rejects.toThrow(/PKCS#1.*openssl pkcs8 -topk8/)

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
    const pkcs8 = new Uint8Array(exported)
    let bin = ""
    for (const byte of pkcs8) bin += String.fromCharCode(byte)
    const pem = `-----BEGIN ${pkcs8Label}-----\n${btoa(bin)}\n-----END ${pkcs8Label}-----`

    const jwt1 = await appJwt("98765", pem, now)
    const jwt2 = await appJwt("98765", pem, now + 60_000)
    expect(jwt2).toBe(jwt1)

    // Near expiration (<2 minutes left), appJwt mints a fresh token while reusing the cached CryptoKey.
    const jwt3 = await appJwt("98765", pem, now + 400_000)
    expect(jwt3).not.toBe(jwt1)

    const [headerB64, payloadB64, sigB64] = jwt1.split(".")
    if (!headerB64 || !payloadB64 || !sigB64) throw new Error("malformed JWT")
    const padded =
      sigB64.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((sigB64.length + 3) % 4)
    const rawSig = atob(padded)
    const sigBytes = new Uint8Array(new ArrayBuffer(rawSig.length))
    for (let i = 0; i < rawSig.length; i++) sigBytes[i] = rawSig.charCodeAt(i)
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      pair.publicKey,
      sigBytes,
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    )
    expect(valid).toBe(true)
  })
})
