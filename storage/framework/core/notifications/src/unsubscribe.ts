import process from 'node:process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import type { NotificationUnsubscribe } from './email-body'
import { type NotificationCategory, setNotificationPreference } from './preferences'

/**
 * Signed unsubscribe links for notification preferences.
 *
 * `@stacksjs/email` has its own unsubscribe tokens, which suppress an
 * address in `email_suppressions` for good. These are for the softer and
 * more common case: one person turning off one category on one channel
 * (marketing email, say), the same row a settings page writes. The token
 * names the user, channel and category and is signed with `APP_KEY`, so a
 * link can only ever switch off what it was minted for.
 *
 * The format is `base64url("{userId}:{channel}:{category}:{hmac-sha256 hex}")`.
 * It does not expire: an archived marketing email must still be able to
 * unsubscribe, and the worst a leaked link can do is stop marketing.
 */

export type UnsubscribeChannel = 'email' | 'sms'

export interface ParsedUnsubscribeToken {
  userId: number
  channel: UnsubscribeChannel
  category: NotificationCategory
}

const CHANNELS: readonly UnsubscribeChannel[] = ['email', 'sms']

let ephemeralDevKey: string | null = null

function appKey(): string {
  const key = process.env.APP_KEY || config?.app?.key
  if (typeof key === 'string' && key.length >= 16)
    return key
  // Fail closed when APP_ENV/NODE_ENV is unset or production/staging — only allow
  // an ephemeral dev key when the environment is explicitly local/development/test.
  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  const isExplicitLocalOrTest = env === 'local' || env === 'development' || env === 'dev' || env === 'test' || env === 'testing'
  if (!isExplicitLocalOrTest)
    throw new Error('[notifications/unsubscribe] APP_KEY is missing or too short (need at least 16 characters). Cannot sign unsubscribe links.')

  if (!ephemeralDevKey)
    ephemeralDevKey = randomBytes(32).toString('hex')
  return ephemeralDevKey
}

function previousAppKeys(): string[] {
  const raw = process.env.APP_PREVIOUS_KEYS

  if (raw !== undefined) {
    return raw
      .split(',')
      .map(key => key.trim())
      .filter(key => key.length >= 16)
  }

  const configured = (config?.app as { previousKeys?: string | string[] } | undefined)?.previousKeys
  if (Array.isArray(configured)) {
    return configured.map(key => String(key).trim()).filter(key => key.length >= 16)
  }

  if (typeof configured === 'string') {
    return configured.split(',').map(key => key.trim()).filter(key => key.length >= 16)
  }

  return []
}

function signWithKey(payload: string, key: string): string {
  return createHmac('sha256', key).update(payload).digest('hex')
}

function sign(payload: string): string {
  return signWithKey(payload, appKey())
}

/** A signed token that turns off `category` on `channel` for `userId`. */
export function notificationUnsubscribeToken(userId: number, channel: UnsubscribeChannel, category: NotificationCategory = 'marketing'): string {
  if (!Number.isSafeInteger(userId) || userId <= 0)
    throw new Error('An unsubscribe token needs a positive user id')
  if (!CHANNELS.includes(channel))
    throw new Error(`Unsupported unsubscribe channel: ${channel}`)
  // eslint-disable-next-line no-control-regex
  if (!category || !category.trim() || category.includes(':') || /[\u0000-\u001F\u007F]/.test(category))
    throw new Error('An unsubscribe category must be non-empty and contain no colon or control characters')

  const payload = `${userId}:${channel}:${category}`
  return Buffer.from(`${payload}:${sign(payload)}`).toString('base64url')
}

/**
 * Verify a token from {@link notificationUnsubscribeToken}. Null when it is
 * malformed, not canonical base64url, for an unsupported channel, or not
 * signed with this app's key. Signatures are compared in constant time.
 */
export function parseNotificationUnsubscribeToken(token: string): ParsedUnsubscribeToken | null {
  try {
    const decoded = Buffer.from(String(token ?? ''), 'base64url').toString('utf8')
    // Reject anything that does not round-trip, so one token has one spelling.
    if (!token || Buffer.from(decoded).toString('base64url') !== token)
      return null

    const parts = decoded.split(':')
    if (parts.length !== 4)
      return null

    const [rawUser, channel, category, supplied] = parts as [string, string, string, string]
    if (!rawUser || !category || !supplied || !CHANNELS.includes(channel as UnsubscribeChannel))
      return null

    const payload = `${rawUser}:${channel}:${category}`
    const suppliedBuf = Buffer.from(supplied)
    const keys = [appKey(), ...previousAppKeys()]
    const verified = keys.some((candidateKey) => {
      const expected = signWithKey(payload, candidateKey)
      return supplied.length === expected.length && timingSafeEqual(suppliedBuf, Buffer.from(expected))
    })
    if (!verified)
      return null

    const userId = Number(rawUser)
    return Number.isSafeInteger(userId) && userId > 0 && String(userId) === rawUser
      ? { userId, channel: channel as UnsubscribeChannel, category }
      : null
  }
  catch {
    return null
  }
}

export interface UnsubscribeLinkOptions {
  channel?: UnsubscribeChannel
  category?: NotificationCategory
  /** Defaults to `APP_URL`. */
  baseUrl?: string
  /** The page that asks first. Default `/unsubscribe`. */
  pagePath?: string
  /** The one-click endpoint. Default `/api/notifications/unsubscribe`. */
  endpointPath?: string
  /** Default `/settings`. Pass `false` to leave the link out. */
  preferencesPath?: string | false
  notice?: string
}

export interface UnsubscribeTokenRequest {
  url: string
  json?: () => Promise<unknown>
}

/**
 * The `payload.unsubscribe` for one person: the page link (`?token=`), the
 * one-click endpoint (`?token=`, so a mail client's form POST carries it),
 * and the preferences page.
 */
export function notificationUnsubscribeLinks(userId: number, options: UnsubscribeLinkOptions = {}): NotificationUnsubscribe {
  const rawBase = String(options.baseUrl || process.env.APP_URL || 'http://localhost').trim().replace(/\/+$/, '')
  const base = /^https?:\/\//i.test(rawBase) ? rawBase : `https://${rawBase}`
  const token = notificationUnsubscribeToken(userId, options.channel ?? 'email', options.category ?? 'marketing')
  const path = (value: string): string => value.startsWith('/') ? value : `/${value}`
  return {
    url: `${base}${path(options.pagePath ?? '/unsubscribe')}?token=${token}`,
    oneClickUrl: `${base}${path(options.endpointPath ?? '/api/notifications/unsubscribe')}?token=${token}`,
    ...(options.preferencesPath === false ? {} : { preferencesUrl: `${base}${path(options.preferencesPath ?? '/settings')}` }),
    ...(options.notice ? { notice: options.notice } : {}),
  }
}

/**
 * The token an unsubscribe request carries. A page posts `{ token }` as JSON;
 * a mail client's one-click button POSTs `List-Unsubscribe=One-Click` as a
 * form to the `List-Unsubscribe` URL, so there it is in the query string.
 */
export async function unsubscribeTokenFromRequest(request: UnsubscribeTokenRequest): Promise<string> {
  const query = new URL(request.url, 'http://localhost').searchParams.get('token')
  if (query)
    return query

  const body = await request.json?.().catch(() => ({})) as { token?: unknown } | null | undefined
  return String(body?.token || '')
}

/**
 * Verify a token and turn its preference off. Returns what was turned off,
 * or null for an invalid token (answer 422).
 *
 * A valid token for an account that no longer exists succeeds without
 * writing anything: nothing is sent to a deleted account, so the link has
 * done its job, and a preference row for it would break the foreign key.
 */
export async function unsubscribeWithToken(token: string): Promise<ParsedUnsubscribeToken | null> {
  const parsed = parseNotificationUnsubscribeToken(token)
  if (!parsed)
    return null

  const user = await db.selectFrom('users').select(['id']).where('id', '=', parsed.userId).executeTakeFirst()
  if (user)
    await setNotificationPreference(parsed.userId, parsed.channel, false, parsed.category)
  return parsed
}
