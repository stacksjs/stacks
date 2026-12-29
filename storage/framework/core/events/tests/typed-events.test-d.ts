/**
 * Model events, typed.
 *
 * `storage/framework/types/events.ts` carried a banner saying it defined "the
 * event types emitted by models" and was written by nothing, so it drifted in
 * three directions at once: every payload was `Record<string, any>` - with its
 * own docblock telling you to "cast to your model's attribute type at the
 * listener site", the type declining to do the one thing it exists for - it
 * listed three events per model where models emit eight, and it listed whatever
 * models existed when somebody last edited it.
 *
 * `buddy generate:types` writes the real map now, as an augmentation of
 * `AppEvents`. Checked by `bun run typecheck`; nothing here executes.
 */

import { createEmitter, defineListener, Event, events, listen, off, once, scope, scopedEvents } from '../src'

// ── after-events carry the row ────────────────────────────────────────────

listen('user:created', (user) => {
  const email: string = user.email
  void email
})

listen('user:updated', (user) => { void user.name })

// `:saved` fires for both insert and update, and was not a known event at all.
listen('user:saved', (user) => { void user.email })

listen('user:deleted', (user) => { void user.id })

export function unknownColumns(): void {
  listen('user:created', (user) => {
    // @ts-expect-error there is no such column on a User row
    void user.emial
  })
}

// ── before-events carry the model object, and can cancel ──────────────────

listen('user:saving', (model) => {
  // Established by `toEventPayload` reading `model?.attributes`.
  void model.attributes.email
})

// Returning `false` cancels the write. The handler type said `void`, so the
// documented way to refuse a save did not compile.
listen('user:creating', () => false)
listen('user:updating', () => false)
listen('user:deleting', () => false)

// ── the framework's own auth events still resolve ─────────────────────────

listen('user:registered', (user) => { void user.email })
listen('user:logged-in', (user) => { void user.id })

// ── security events (stacksjs/stacks#3608) ────────────────────────────────

listen('user:login-failed', (attempt) => {
  const id: number | string | null = attempt.id
  const email: string | null = attempt.email
  const reason: 'invalid-credentials' | 'locked' | 'invalid-two-factor-code' | 'disabled' = attempt.reason
  void [id, email, reason]
})

listen('user:role-assigned', (change) => {
  const scope: string | undefined = change.scope
  void [change.id, change.role, change.guard, scope]
})
listen('user:role-removed', (change) => { void [change.id, change.role] })
listen('user:permission-granted', (change) => { void [change.id, change.permission, change.guard] })
listen('user:permission-revoked', (change) => { void [change.id, change.permission] })
listen('role:permission-granted', (change) => { void [change.role, change.permission, change.guard] })
listen('role:permission-revoked', (change) => { void [change.role, change.permission] })

listen('user:token-created', (token) => { void [token.id, token.tokenId, token.name] })
listen('user:token-revoked', (token) => { void [token.id, token.tokenId] })

listen('api-key:created', (key) => {
  const owner: { type: string, id: number | string } = key.owner
  void [key.keyId, key.name, owner]
})
listen('api-key:revoked', (key) => { void [key.keyId, key.owner.type] })

// ── disabled accounts (stacksjs/stacks#3605) ──────────────────────────────

listen('user:disabled', (account) => {
  const id: number | string = account.id
  void id
})
listen('user:enabled', (account) => { void account.id })

export function securityEventPayloads(): void {
  // @ts-expect-error a failed sign-in says why it failed
  listen('user:login-failed', attempt => attempt.reason === 'wrong-password')
  // @ts-expect-error disabling names the account, and nothing else
  listen('user:disabled', account => account.email)
}

// ── glob patterns stay legal, misspelled exact event names fail ───────────

events.on('user:*', (type, payload) => {
  void [type, payload]
})

listen('team:member-*', (type, payload) => {
  const teamId: number = payload.teamId
  void [type, teamId]
})

Event.on('*', (type, payload) => {
  void [type, payload]
})

once('team:member-*', (type, payload) => {
  const teamId: number = payload.teamId
  void [type, teamId]
})

off('team:member-*')

// ── optional payloads on emitAsync / emitAndCollect / scoped emitters ─────

const customBus = createEmitter<{
  'app:ready': undefined
  'app:ping': { at: number }
}>()

void customBus.emit('app:ready')
void customBus.emitAsync('app:ready')
void customBus.emitAndCollect('app:ready')
void customBus.emitAndCollectInPlace('app:ready')

const scopedApp = scope(customBus, 'app')
void scopedApp.emit('ready')
void scopedApp.emitAsync('ready')
void scopedApp.emitAndCollect('ready')

export function missingRequiredPayload(): void {
  // @ts-expect-error payload is required for app:ping
  void customBus.emitAsync('app:ping')
  // @ts-expect-error payload is required for app:ping
  void customBus.emitAndCollect('app:ping')
  // @ts-expect-error payload is required for scoped ping
  void scopedApp.emitAsync('ping')
}

// ── readonly defer lists accept known event names ─────────────────────────

void Event.defer(() => 'ok', ['user:created', 'team:member-removed'] as const)
void customBus.defer(() => 'ok', ['app:ready'] as const)

export function unknownExactEvent(): void {
  // @ts-expect-error non-glob unknown event name is rejected
  events.on('user:nonexistent', () => {})
  // @ts-expect-error non-glob unknown event name is rejected on listen too
  listen('user:nonexistent', () => {})
}

// ── scopedEvents narrows to events under the literal prefix ───────────────

const userEvents = scopedEvents('user')
userEvents.on('created', (user) => {
  const email: string = user.email
  void email
})

export function unknownScopedEvent(): void {
  // @ts-expect-error `nonexistent` is not a `user:*` event
  userEvents.on('nonexistent', () => {})
}

// ── defineListener accepts readonly backoff and veto return (`false`) ─────

const vetoListener = defineListener({
  listensTo: 'user:creating',
  backoff: [5, 15, 60] as const,
  handle: () => false,
})
void vetoListener

export const ok = true
