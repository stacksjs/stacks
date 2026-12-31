import { config } from '@stacksjs/config'
import { PasskeyError } from '@stacksjs/auth'
import { authLinkBase } from '@stacksjs/auth/link-url'
/**
 * The relying party, or null while `auth.passkeys.enabled` is off. Without an
 * explicit `origin` it is the app's own: APP_URL is often a bare host
 * (`example.com`), which is not an origin, so it goes through the same
 * normalisation as emailed links rather than failing every ceremony.
 */
export function passkeyParty() {
  return config.auth.passkeys?.enabled ? relyingParty() : null
}
/** The same, for the email-first routes, which are there whatever `enabled` says. */
export function relyingParty() {
  const options = config.auth.passkeys
  return { origin: new URL(options?.origin || authLinkBase()).origin, name: options?.name || config.app.name || 'Stacks' }
}

export function passkeyFailure(error: unknown): Response {
  if (!(error instanceof PasskeyError)) throw error

  return Response.json({ error: error.message }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
}

export function passkeyJSON(value: unknown): Response {
  return Response.json(value, { headers: { 'Cache-Control': 'no-store' } })
}
