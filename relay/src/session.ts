import * as z from "zod"
import { readSession, signSession } from "./github.ts"

export const COOKIE = "lookout_session"

/** How long a sign-in lasts. */
export const SESSION_SECONDS = 8 * 3600

const AccountSchema = z.object({ id: z.number(), login: z.string() })

export const SessionSchema = z.object({
  login: z.string(),
  userId: z.number(),
  installations: z.array(
    z.object({ id: z.number(), account: AccountSchema, allRepositories: z.boolean() }),
  ),
  exp: z.number(),
})

export type Session = z.infer<typeof SessionSchema>
export type SessionInstallation = Session["installations"][number]

function cookieValue(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=")
    if (key === name) return rest.join("=")
  }
  return null
}

/** The signed-in session carried by the request, or null when absent, changed or expired. */
export async function readCookieSession(
  request: Request,
  secret: string,
  now: number,
): Promise<Session | null> {
  const token = cookieValue(request, COOKIE)
  if (!token) return null
  const session = await readSession(secret, token, SessionSchema)
  return session && session.exp > now ? session : null
}

/** A `Set-Cookie` value that signs `session` in. */
export async function sessionCookie(secret: string, session: Session): Promise<string> {
  const token = await signSession(secret, session)
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}`
}

/** A `Set-Cookie` value that signs out. */
export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`

/** Whether a POST comes from this site's own pages. */
export function sameOrigin(request: Request, publicUrl: string): boolean {
  return request.headers.get("Origin") === new URL(publicUrl).origin
}
