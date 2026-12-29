/**
 * Every message handed to a mail driver, and what the driver said.
 *
 * `Mail.send()` returned its result to one caller and told nobody else, so
 * nothing could list the mail a request sent. Published on a
 * `node:diagnostics_channel`: one property read per send while nothing is
 * subscribed, and a subscriber needs no import from this package.
 */
import type { EmailMessage, EmailResult } from '@stacksjs/types'
import { channel, subscribe, unsubscribe } from 'node:diagnostics_channel'
import type { EmailDriverName } from './mailable'

export const MAIL_SENT_CHANNEL = 'stacks:mail:sent'

export interface MailSent {
  /** The message as the driver received it, with the default sender applied. */
  message: EmailMessage
  result: EmailResult
  /** The driver that handled it: `ses`, `smtp`, `log`, ... */
  driver: EmailDriverName
  durationMs: number
}

// eslint-disable-next-line pickier/no-unused-vars
type MailSentListener = (sent: MailSent) => void

export const mailSentChannel: ReturnType<typeof channel> = channel(MAIL_SENT_CHANNEL)

/** Observe every send, delivered or refused. Returns a function that stops observing. */
export function onMailSent(listener: MailSentListener): () => void {
  const handle = (message: unknown): void => listener(message as MailSent)
  subscribe(MAIL_SENT_CHANNEL, handle)
  return () => { unsubscribe(MAIL_SENT_CHANNEL, handle) }
}
