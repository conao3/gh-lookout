import * as z from "zod"

const encoder = new TextEncoder()

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let text = ""
  for (const b of data) text += String.fromCharCode(b)
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function fromBase64url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((text.length + 3) % 4)
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))
}

/** A JWT that authenticates as the GitHub App; `pem` is a PKCS#8 private key. */
export async function appJwt(appId: string, pem: string, now = Date.now()): Promise<string> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) =>
    c.charCodeAt(0),
  )
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const iat = Math.floor(now / 1000) - 60
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))
  const claims = base64url(encoder.encode(JSON.stringify({ iat, exp: iat + 540, iss: appId })))
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(`${header}.${claims}`),
  )
  return `${header}.${claims}.${base64url(signature)}`
}

const headers = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "gh-lookout-relay",
})

/** An installation token for the App's installation on `account`. */
export async function installationToken(jwt: string, account: string): Promise<string> {
  const found = await fetch(`https://api.github.com/users/${account}/installation`, {
    headers: headers(jwt),
  })
  if (!found.ok) throw new Error(`no installation on ${account}: ${found.status}`)
  const { id } = z.object({ id: z.number() }).parse(await found.json())
  const created = await fetch(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: headers(jwt),
  })
  if (!created.ok) throw new Error(`no installation token: ${created.status}`)
  return z.object({ token: z.string() }).parse(await created.json()).token
}

/** Whether `login` publicly sponsors `maintainer`. */
export async function isSponsoredBy(
  token: string,
  maintainer: string,
  login: string,
): Promise<boolean> {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { ...headers(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      query:
        "query($maintainer: String!, $login: String!) { user(login: $maintainer) { isSponsoredBy(accountLogin: $login) } }",
      variables: { maintainer, login },
    }),
  })
  if (!response.ok) throw new Error(`GraphQL ${response.status}`)
  const result = z
    .object({ data: z.object({ user: z.object({ isSponsoredBy: z.boolean() }) }) })
    .safeParse(await response.json())
  return result.success && result.data.data.user.isSponsoredBy
}

async function sessionMac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(body)))
}

/** A tamper-proof token carrying `value`. */
export async function signSession(secret: string, value: unknown): Promise<string> {
  const body = base64url(encoder.encode(JSON.stringify(value)))
  return `${body}.${await sessionMac(secret, body)}`
}

/** The value of a token made by `signSession`, or null when it was changed. */
export async function readSession<T>(
  secret: string,
  token: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const [body, mac] = token.split(".")
  if (!body || !mac || (await sessionMac(secret, body)) !== mac) return null
  const parsed = schema.safeParse(JSON.parse(new TextDecoder().decode(fromBase64url(body))))
  return parsed.success ? parsed.data : null
}
