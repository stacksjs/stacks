import type { ChatMessage, EmailMessage } from '@stacksjs/types'
import { describe, expect, it } from 'bun:test'
import { alertBody, alertDestinations, alertSubject, sendAlert } from '../src/alerts'

const webhookUrl = 'https://discord.com/api/webhooks/1/abc'

function recorder(options: { mailFails?: boolean, discordFails?: boolean } = {}) {
  const mails: EmailMessage[] = []
  const posts: Array<{ message: ChatMessage, webhookUrl: string }> = []
  return {
    mails,
    posts,
    deps: {
      appName: 'MapsHQ',
      sendEmail: async (message: EmailMessage) => {
        if (options.mailFails) throw new Error('mailer down')
        mails.push(message)
        return { success: true, message: 'sent', provider: 'test' }
      },
      postDiscord: async (message: ChatMessage, url: string) => {
        if (options.discordFails) return { success: false, message: 'HTTP 404', provider: 'discord' }
        posts.push({ message, webhookUrl: url })
        return { success: true, message: 'posted', provider: 'discord' }
      },
    },
  }
}

describe('sendAlert', () => {
  it('mails every alerts address and posts to the alerts channel', async () => {
    const r = recorder()
    const result = await sendAlert({ title: 'Database backup failed', source: 'backup', detail: ['pg_dump: connection refused'], url: 'https://example.test/runbook', fields: { attempt: 2, skipped: undefined } }, {
      ...r.deps,
      destinations: { email: ['alerts@example.test', 'ops@example.test'], discordWebhookUrl: webhookUrl },
    })
    expect(result).toEqual({ mailed: true, posted: true, errors: [] })
    expect(r.mails[0]!.to).toEqual(['alerts@example.test', 'ops@example.test'])
    expect(r.mails[0]!.subject).toBe('[MapsHQ] ALERT Database backup failed')
    expect(r.mails[0]!.text).toContain('pg_dump: connection refused')
    expect(r.mails[0]!.text).toContain('attempt: 2')
    expect(r.mails[0]!.text).not.toContain('skipped')
    expect(r.mails[0]!.text).toContain('Runbook: https://example.test/runbook')
    expect(r.mails[0]!.html).toContain('<!DOCTYPE html>')
    expect(r.mails[0]!.html).toContain('ALERT')
    expect(r.mails[0]!.html).toContain('pg_dump: connection refused')
    expect(r.mails[0]!.html).toContain('Open runbook')
    expect(r.mails[0]!.html).toContain('href="https://example.test/runbook"')
    expect(r.posts[0]!.webhookUrl).toBe(webhookUrl)
    expect(r.posts[0]!.message.subject).toBe('[MapsHQ] ALERT Database backup failed')
  })

  it('still reaches Discord when the mail fails, and says what failed without throwing', async () => {
    const r = recorder({ mailFails: true })
    const result = await sendAlert({ title: 'Disk full' }, { ...r.deps, destinations: { email: ['alerts@example.test'], discordWebhookUrl: webhookUrl } })
    expect(result.mailed).toBe(false)
    expect(result.posted).toBe(true)
    expect(result.errors).toEqual(['email: mailer down'])

    const refused = await sendAlert({ title: 'Disk full' }, { ...recorder({ discordFails: true }).deps, destinations: { email: [], discordWebhookUrl: webhookUrl } })
    expect(refused).toEqual({ mailed: false, posted: false, errors: ['discord: HTTP 404'] })
  })

  it('only logs when nowhere is configured', async () => {
    const r = recorder()
    expect(await sendAlert({ title: 'x' }, { ...r.deps, destinations: { email: [] } })).toEqual({ mailed: false, posted: false, errors: [] })
    expect(r.mails).toEqual([])
  })

  it('labels a recovery and keeps the subject within a subject line', () => {
    expect(alertSubject({ title: 'CPU high', state: 'ok' }, 'App')).toBe('[App] RESOLVED CPU high')
    expect(alertSubject({ title: 'x'.repeat(400) }, 'App').length).toBe(250)
    expect(alertBody({ title: 'CPU high', source: 'cloudwatch' }, 'App')).toContain('App: App (cloudwatch)')
  })
})

describe('alertDestinations', () => {
  it('reads one address, a list or a comma-separated string, and the webhook', () => {
    expect(alertDestinations({ email: 'alerts@example.test', discord: { webhookUrl } })).toEqual({ email: ['alerts@example.test'], discordWebhookUrl: webhookUrl })
    expect(alertDestinations({ email: 'a@example.test, b@example.test' }).email).toEqual(['a@example.test', 'b@example.test'])
    expect(alertDestinations({ email: ['a@example.test', ''], discord: { webhookUrl: ' ' } })).toEqual({ email: ['a@example.test'] })
    expect(alertDestinations(undefined)).toEqual({ email: [] })
  })
})
