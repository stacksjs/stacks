/**
 * Automatic logoff (stacksjs/stacks#3602).
 *
 * Three settings in config/auth.ts decide how a signed-in session ends on its
 * own: `idleTimeout`, `sessionLifetime` and `rememberMe`. A setting the app
 * left unset follows the compliance profile, so every reader goes through
 * the functions here. A reader of `config.auth.idleTimeout` itself would see
 * nothing under a profile, which is how the profile's 15 minutes would fail
 * to apply.
 */
import { complianceDefault, config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'

/**
 * A duration the app set, or `undefined` when it set none. Anything that is
 * not a number counts as unset, so a profile still applies; a negative one
 * means no limit, as it always has.
 */
function configuredDuration(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '')
    return undefined

  const milliseconds = Number(value)
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : undefined
}

/** The part of `config.auth` automatic logoff reads. Each function takes another for a caller holding one. */
export interface AutomaticLogoffSettings {
  idleTimeout?: unknown
  sessionLifetime?: unknown
  rememberMe?: unknown
}

/** How long a session may go unused, in milliseconds. 0 means no limit. */
export function idleTimeoutMs(auth: AutomaticLogoffSettings | undefined = config.auth): number {
  return complianceDefault('idleTimeout', configuredDuration(auth?.idleTimeout), 0)
}

/** How long a session may last from sign-in, however it is refreshed, in milliseconds. 0 means no limit. */
export function sessionLifetimeMs(auth: AutomaticLogoffSettings | undefined = config.auth): number {
  return complianceDefault('sessionLifetime', configuredDuration(auth?.sessionLifetime), 0)
}

/** Whether a remember-me cookie may sign a person back in once their session has ended. */
export function rememberMeAllowed(auth: AutomaticLogoffSettings | undefined = config.auth): boolean {
  const explicit = auth?.rememberMe
  return complianceDefault('rememberMe', typeof explicit === 'boolean' ? explicit : undefined, true)
}

/** Whether a credential last used at `lastUsed` has been idle for longer than the idle timeout. */
export function idleTooLong(lastUsed: Date | null | undefined, now: number = Date.now()): boolean {
  const idle = idleTimeoutMs()
  return idle > 0 && lastUsed != null && now - lastUsed.getTime() > idle
}

/**
 * The end of a session that started at `startedAt`, or `null` without a
 * session lifetime.
 */
export function sessionDeadline(startedAt: Date): Date | null {
  const lifetime = sessionLifetimeMs()
  return lifetime > 0 ? new Date(startedAt.getTime() + lifetime) : null
}

/** The earlier of `deadline` and the end of the session that started at `startedAt`. */
export function capAtSessionEnd(deadline: Date, startedAt: Date): Date {
  const end = sessionDeadline(startedAt)
  return end && end.getTime() < deadline.getTime() ? end : deadline
}

/** Why automatic logoff ended a session: it sat unused, or it reached its lifetime. */
export type SessionEnd = 'idle' | 'lifetime'

/** "15 minutes", "12 hours", "1 day": a configured duration the way a person says it. */
export function describeDuration(milliseconds: number): string {
  const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`
  const minutes = Math.round(milliseconds / 60_000)
  if (minutes < 1)
    return plural(Math.max(1, Math.round(milliseconds / 1000)), 'second')
  if (minutes < 60 || minutes % 60 !== 0)
    return plural(minutes, 'minute')

  const hours = minutes / 60
  return hours % 24 === 0 ? plural(hours / 24, 'day') : plural(hours, 'hour')
}

/** What to tell the person automatic logoff signed out. */
export function sessionEndedMessage(ended: SessionEnd): string {
  return ended === 'idle'
    ? `You were signed out after ${describeDuration(idleTimeoutMs())} without activity. Sign in again to continue.`
    : `Your session ended ${describeDuration(sessionLifetimeMs())} after you signed in. Sign in again to continue.`
}

/**
 * A 401 for a session automatic logoff ended. Its `details` reach the JSON
 * answer as `{ sessionEnded: 'idle' | 'lifetime' }`, which is how the browser
 * client knows to say why rather than just that it signed the person out.
 */
export class SessionEndedError extends HttpError {
  readonly ended: SessionEnd

  constructor(ended: SessionEnd) {
    super(401, sessionEndedMessage(ended), { sessionEnded: ended })
    this.ended = ended
  }
}
