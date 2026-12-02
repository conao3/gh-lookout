import * as z from "zod"
import { type StoredInstallation, readSession, signSession } from "./github.ts"

import { AccountSchema } from "./lib.ts"

export const COOKIE = "lookout_session"

export const SESSION_SECONDS = 8 * 3600

export const SessionSchema = z.object({
  login: z.string(),
  userId: z.number(),
  exp: z.number(),
})

export type Session = z.infer<typeof SessionSchema>

export function cookieValue(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=")
    if (key === name) return rest.join("=")
  }
  return null
}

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

export async function sessionCookie(secret: string, session: Session): Promise<string> {
  const token = await signSession(secret, SessionSchema.parse(session))
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}`
}

export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`

export function sameOrigin(request: Request, publicUrl: string): boolean {
  return request.headers.get("Origin") === new URL(publicUrl).origin
}

const LegacySessionSchema = SessionSchema.extend({
  installations: z.array(
    z.object({ id: z.number(), account: AccountSchema, allRepositories: z.boolean() }),
  ),
})

export async function readLegacyInstallations(
  request: Request,
  secret: string,
  now: number,
): Promise<StoredInstallation[]> {
  const token = cookieValue(request, COOKIE)
  const session = token ? await readSession(secret, token, LegacySessionSchema) : null
  return session && session.exp > now ? session.installations : []
}
