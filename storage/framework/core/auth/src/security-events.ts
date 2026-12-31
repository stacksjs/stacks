/**
 * Security events (stacksjs/stacks#3608).
 *
 * Sign-ins and failed sign-ins, sign-outs, password resets and changes, MFA
 * turned on or off, sign-in providers connected or disconnected, roles and permissions granted or revoked, tokens and API
 * keys created or revoked, and accounts disabled or enabled
 * (stacksjs/stacks#3605) are dispatched as events where they happen, so
 * an app's own listeners hear them. The listener registered here records each
 * one in `security_events`, with the account, who acted, the IP address, the
 * user agent and the request id, when `auth.securityEvents` is on. A
 * compliance profile turns it on; without one it stays off.
 *
 * The table is a hash chain (stacksjs/stacks#3611). Every record is written
 * through `appendToAuditChain()`, never a plain insert, so `buddy
 * audit-log:verify` shows a record that was changed or deleted, and the daily
 * audit prune keeps them for `logging.auditRetentionDays`.
 *
 * SOC 2 CC7.2 asks for monitoring that detects anomalies; HIPAA for audit
 * controls (164.312(b)) and for monitoring log-in attempts
 * (164.308(a)(5)(ii)(C)).
 */
import type { StacksEvents } from '@stacksjs/events'
import { complianceDefault, config } from '@stacksjs/config'
import { appendToAuditChain, enqueueAfterCommit, enqueueAfterTransaction, sqlDateTime, tableExists } from '@stacksjs/database/runtime'
import { dispatch, listen } from '@stacksjs/events'
import { log } from '@stacksjs/logging'
import { resolveTrailActorId } from '@stacksjs/orm/traits/actor'
import { getCurrentRequest, getTraceId } from '@stacksjs/router/request-context'
import { clientAddress } from '@stacksjs/router/security-settings'

/** The events recorded in `security_events`. */
export const SECURITY_EVENTS: readonly [
  'user:logged-in',
  'user:login-failed',
  'user:logged-out',
  'user:password-reset',
  'user:password-changed',
  'user:email-changed',
  'user:two-factor-enabled',
  'user:two-factor-disabled',
  'user:recovery-codes-regenerated',
  'user:passkey-added',
  'user:passkey-removed',
  'user:social-linked',
  'user:social-unlinked',
  'user:role-assigned',
  'user:role-removed',
  'user:permission-granted',
  'user:permission-revoked',
  'role:permission-granted',
  'role:permission-revoked',
  'user:token-created',
  'user:token-revoked',
  'api-key:created',
  'api-key:revoked',
  'user:disabled',
  'user:enabled',
] = Object.freeze([
  'user:logged-in',
  'user:login-failed',
  'user:logged-out',
  'user:password-reset',
  'user:password-changed',
  'user:email-changed',
  'user:two-factor-enabled',
  'user:two-factor-disabled',
  'user:recovery-codes-regenerated',
  'user:passkey-added',
  'user:passkey-removed',
  'user:social-linked',
  'user:social-unlinked',
  'user:role-assigned',
  'user:role-removed',
  'user:permission-granted',
  'user:permission-revoked',
  'role:permission-granted',
  'role:permission-revoked',
  'user:token-created',
  'user:token-revoked',
  'api-key:created',
  'api-key:revoked',
  'user:disabled',
  'user:enabled',
] as const satisfies ReadonlyArray<keyof StacksEvents>)

export type SecurityEventName = typeof SECURITY_EVENTS[number]

const TABLE = 'security_events'

/** Events the account takes for itself: with nobody signed in, the account acted. */
const SELF_ACTED: ReadonlySet<string> = new Set(['user:logged-in', 'user:logged-out', 'user:password-reset'])

/**
 * Whether security events are recorded: `auth.securityEvents` when the app
 * set it, otherwise the compliance profile's answer, and off without one.
 * The events are dispatched either way.
 */
export function securityEventsEnabled(): boolean {
  const explicit = (config.auth as { securityEvents?: unknown } | undefined)?.securityEvents
  return complianceDefault('securityEvents', typeof explicit === 'boolean' ? explicit : undefined, false)
}

/**
 * Dispatch a security event from the place it happened.
 *
 * A change made in a transaction is dispatched once the transaction commits,
 * and not at all if it rolls back, because then it never happened. A refused
 * sign-in is dispatched whatever the transaction around it does: it was
 * refused either way. Outside a transaction the event is dispatched now.
 *
 * Registers the recorder first, so a command or a queue worker that never
 * booted the server records what it does too.
 */
export function announceSecurityEvent<K extends SecurityEventName>(event: K, payload: StacksEvents[K]): void {
  registerSecurityEventRecorder()
  const send = (): void => {
    dispatch(event, payload)
  }
  const deferred = event === 'user:login-failed' ? enqueueAfterTransaction(send) : enqueueAfterCommit(send)
  if (!deferred)
    send()
}

const RECORDER_SLOT = Symbol.for('stacks.auth.securityEventRecorder')

/**
 * Listen for every security event and record it. Once per process, however
 * often it is called: the server calls it at boot, and
 * {@link announceSecurityEvent} before its first dispatch.
 */
export function registerSecurityEventRecorder(): void {
  const host = globalThis as unknown as Record<symbol, boolean | undefined>
  if (host[RECORDER_SLOT])
    return

  host[RECORDER_SLOT] = true
  for (const event of SECURITY_EVENTS)
    listen(event, ((payload: unknown) => recordSecurityEvent(event, payload)) as never)
}

interface Captured {
  at: Date
  actor: Promise<number | string | null>
  ip: string | null
  userAgent: string | null
  requestId: string | null
}

/** Records still being written. */
const writing = new Set<Promise<void>>()

/**
 * Wait for every record started so far. A script that calls
 * `process.exit()` right after a change awaits this first, or the record
 * of the change can be lost with the process.
 */
export async function securityEventsSettled(): Promise<void> {
  while (writing.size > 0)
    await Promise.allSettled([...writing])
}

function recordSecurityEvent(event: SecurityEventName, payload: unknown): Promise<void> | undefined {
  if (!securityEventsEnabled())
    return undefined

  // Read now. By the time the record is written the request may have moved
  // on: a sign-out clears the user it signed out.
  const request = getCurrentRequest() as (Request & { headers?: Headers }) | undefined
  const captured: Captured = {
    at: new Date(),
    actor: resolveTrailActorId(),
    ip: request ? clientAddress(request) : null,
    userAgent: request?.headers?.get?.('user-agent') || null,
    requestId: getTraceId() ?? null,
  }

  const write = (): Promise<void> => {
    const pending = persist(event, payload, captured)
    writing.add(pending)
    void pending.finally(() => writing.delete(pending))
    return pending
  }
  // An app may dispatch inside a transaction of its own. Wait for it as
  // announceSecurityEvent does.
  const deferred = event === 'user:login-failed' ? enqueueAfterTransaction(write) : enqueueAfterCommit(write)
  return deferred ? undefined : write()
}

let tableReady = false
let warnedMissing = false

async function persist(event: SecurityEventName, payload: unknown, captured: Captured): Promise<void> {
  try {
    if (!tableReady && !(tableReady = await tableExists(TABLE))) {
      if (!warnedMissing) {
        warnedMissing = true
        log.warn(`[auth] ${TABLE} is missing - run \`buddy migrate\`. Security events are not recorded until it exists.`)
      }

      return
    }

    const subject = subjectOf(event, payload)
    const actor = (await captured.actor) ?? (SELF_ACTED.has(event) ? subject : null)
    await appendToAuditChain(TABLE, {
      id: crypto.randomUUID(),
      event,
      user_id: subject,
      actor_id: actor === null ? null : String(actor).slice(0, 64),
      ip_address: captured.ip?.slice(0, 45) ?? null,
      user_agent: captured.userAgent?.slice(0, 512) ?? null,
      request_id: captured.requestId?.slice(0, 100) ?? null,
      details: JSON.stringify(detailsOf(event, payload)),
      created_at: sqlDateTime(captured.at),
    })
  }
  catch (error) {
    // The change itself has happened; failing the request now would not undo it.
    log.error(`[auth] The ${event} security event could not be recorded: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** The account an event is about, or null when it is about none: a role, or a team's key. */
function subjectOf(event: SecurityEventName, payload: unknown): string | null {
  const fields = (payload ?? {}) as { id?: unknown, owner?: { type?: unknown, id?: unknown } }
  if (event === 'api-key:created' || event === 'api-key:revoked')
    return String(fields.owner?.type ?? '').toLowerCase() === 'user' && fields.owner?.id != null ? String(fields.owner.id).slice(0, 64) : null
  if (fields.id === null || fields.id === undefined)
    return null

  return String(fields.id).slice(0, 64)
}

/**
 * What else the event says. The account's own address is in `users`, so it
 * is left out, except where the address is the point: the one a refused
 * sign-in typed, and an email change.
 */
function detailsOf(event: SecurityEventName, payload: unknown): Record<string, unknown> {
  const details: Record<string, unknown> = { ...(payload as Record<string, unknown> | undefined) }
  delete details.id
  if (event !== 'user:login-failed' && event !== 'user:email-changed')
    delete details.email
  return details
}
