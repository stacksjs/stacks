import type { Collector } from '../collectors'
import type { MailEntry } from '../types'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { redactString } from '../redact'

// `MAIL_SENT_CHANNEL` in @stacksjs/email. Named here instead of imported so
// a process that sends no mail does not load the mail drivers.
const MAIL_SENT_CHANNEL = 'stacks:mail:sent'

type Address = string | { address?: string, name?: string }

function addresses(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value ? [value] : []
  return list
    .map((entry: Address) => typeof entry === 'string' ? entry : entry?.address ?? '')
    .filter(Boolean)
    .slice(0, 50)
}

interface MailSent {
  message: { to?: unknown, from?: unknown, subject?: unknown }
  result: { success?: boolean, message?: string }
  driver: string
  durationMs: number
}

export const mailCollector: Collector = {
  name: 'mail',
  label: 'Mail',
  install({ current }) {
    const onSent = (message: unknown): void => {
      const collection = current()
      const sent = message as MailSent
      if (!collection || !sent?.message)
        return

      collection.push<MailEntry>('mail', {
        to: addresses(sent.message.to),
        from: addresses(sent.message.from)[0],
        subject: redactString(String(sent.message.subject ?? '')).slice(0, 500),
        driver: String(sent.driver ?? ''),
        success: sent.result?.success === true,
        message: typeof sent.result?.message === 'string' ? redactString(sent.result.message).slice(0, 500) : undefined,
        duration: Number(sent.durationMs) || 0,
        at: collection.elapsed(),
      }, 200)
    }
    subscribe(MAIL_SENT_CHANNEL, onSent)
    return () => { unsubscribe(MAIL_SENT_CHANNEL, onSent) }
  },
  collect(collection) {
    const mail = collection.list<MailEntry>('mail')
    return mail.length > 0 ? mail : undefined
  },
}
