import type { RequestInstance } from '@stacksjs/types'
import { config } from '@stacksjs/config'
import { inboxMailboxPath, InvalidInboxMailboxError } from '@stacksjs/email'
import { isLocalDeployment } from '@stacksjs/env'
import { response } from '@stacksjs/router'
import { defaultMailbox } from './mail-preference'

function configuredMailDomain(): string {
  const email = config?.email || {}
  const fromAddress = String(email.from?.address || '').trim()
  const fromDomain = fromAddress.includes('@') ? fromAddress.split('@').at(-1) : ''
  return String(email.domain || fromDomain || 'stacksjs.com').trim().toLowerCase()
}

export function dashboardMailbox(request: RequestInstance): string {
  const value = request.get('mailbox')
  if (value !== null && value !== undefined && typeof value !== 'string')
    throw new InvalidInboxMailboxError()

  return inboxMailboxPath(value?.trim() || defaultMailbox(), configuredMailDomain()).address
}

/**
 * Recognizes an unprovisioned S3 inbound mailbox bucket (e.g. local dev or a
 * project whose SES/S3 email bucket has not been deployed yet) so read endpoints
 * can return a clean empty/not-found state instead of HTTP 503.
 */
export function isUnprovisionedInboxError(error: unknown): boolean {
  const code = typeof (error as { code?: unknown })?.code === 'string'
    ? (error as { code: string }).code
    : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (code === 'NoSuchBucket' || message.includes('NoSuchBucket'))
    return true
  if (isLocalDeployment() && /credentials|aws_access_key|could not load credentials/i.test(message))
    return true

  return false
}

export function inboxActionError(error: unknown, fallback: string): Response {
  if (error instanceof InvalidInboxMailboxError) {
    return response.json({
      message: 'Enter a mailbox on the configured email domain.',
      fields: { mailbox: 'Enter a mailbox on the configured email domain.' },
    }, 422)
  }

  return response.json({
    message: fallback,
  }, 503)
}
