/**
 * Operational alerts: one call that tells the people looking after an app
 * that something needs them, by mail (rich HTML + plain text) and in a Discord
 * channel.
 *
 * Where they go is `config/notification.ts` `alerts` (`ALERTS_EMAIL`,
 * `ALERTS_DISCORD_WEBHOOK_URL`), so every app a team runs can point at the
 * same inbox and channel. The framework's own scheduled backups and restore
 * tests alert through here when they fail, and an app raises its own (an
 * alarm, a budget, a host check) with {@link sendAlert}.
 *
 * An alert never throws. It is usually raised while something else has
 * already failed, and losing that failure to a mail outage would be worse
 * than an alert that only reached the log.
 */
import type { AlertsConfig, ChatMessage, ChatResult, EmailMessage, EmailResult } from '@stacksjs/types'
import { log } from '@stacksjs/cli'
import { config as appConfig } from '@stacksjs/config'
import { type NotificationDetailRow, type NotificationLevel, normalizeNotificationFields, notificationEmailHtml } from './email-body'

/** Whether the problem is happening, is over, or is only worth knowing. */
export type AlertState = 'alarm' | 'ok' | 'info'

export interface Alert {
  /** What is wrong and where, short enough for a subject line. */
  title: string
  /** @default 'alarm' */
  state?: AlertState
  /** Optional muted kicker above the headline (defaults to a state-appropriate line). */
  eyebrow?: string
  /** What raised it, e.g. `backup`, `cloudwatch`, `budget`, `host`. */
  source?: string
  /** The evidence: a message, stack trace, or the last lines of output. */
  detail?: string | readonly string[]
  /** Where to read what to do: a runbook or a dashboard. */
  url?: string
  /** Optional label for the CTA button when `url` is provided (default: `'Open runbook'`). */
  actionLabel?: string
  /** Facts worth having at a glance (shown as aligned metadata rows in HTML and `name: value` lines in text). */
  fields?: Readonly<Record<string, string | number | boolean | null | undefined>>
  /** Optional contextual footer note explaining why the recipient received this alert. */
  footerNote?: string
}

export interface AlertResult {
  /** Whether the alert email was accepted. */
  mailed: boolean
  /** Whether Discord accepted the post. */
  posted: boolean
  /** What failed, one line per destination, never including credentials. */
  errors: string[]
}

export interface AlertDestinations {
  email: readonly string[]
  discordWebhookUrl?: string
}

export interface AlertOnFailureOptions {
  url?: string
  source?: string
  lines?: number
}

export interface SendAlertDeps {
  /** Where it goes; read from `config.notification.alerts` when omitted. */
  destinations?: AlertDestinations
  /** Sends the mail; the app's configured mailer when omitted. */
  sendEmail?: (message: EmailMessage) => Promise<EmailResult>
  /** Posts to Discord; the Discord chat driver with the alerts webhook when omitted. */
  postDiscord?: (message: ChatMessage, webhookUrl: string) => Promise<ChatResult>
  /** The name alerts are labelled with; `config.app.name` when omitted. */
  appName?: string
}

const LABEL: Record<AlertState, string> = { alarm: 'ALERT', ok: 'RESOLVED', info: 'INFO' }
const STATE_LEVEL: Record<AlertState, NotificationLevel> = { alarm: 'error', ok: 'success', info: 'info' }
const STATE_EYEBROW: Record<AlertState, string> = {
  alarm: 'An operational alert was triggered.',
  ok: 'An operational alert has resolved.',
  info: 'Operational status update.',
}

function list(value: AlertsConfig['email']): string[] {
  return [value ?? []].flat().flatMap(entry => String(entry).split(',')).map(entry => entry.trim()).filter(Boolean)
}

/** Where alerts go, from `config/notification.ts` `alerts`. */
export function alertDestinations(alerts: AlertsConfig | undefined = (appConfig as { notification?: { alerts?: AlertsConfig } }).notification?.alerts): AlertDestinations {
  const webhookUrl = alerts?.discord?.webhookUrl?.trim()
  return { email: list(alerts?.email), ...(webhookUrl ? { discordWebhookUrl: webhookUrl } : {}) }
}

/** The subject line: `[App] ALERT title`. */
export function alertSubject(alert: Alert, appName: string): string {
  return `[${appName}] ${LABEL[alert.state ?? 'alarm']} ${alert.title}`.slice(0, 250)
}

/** The plain-text body shared by the mail and the Discord post. */
export function alertBody(alert: Alert, appName: string): string {
  const fields = normalizeNotificationFields(alert.fields)
    .map(row => `${row.label}: ${row.value}`)
  const detail = [alert.detail ?? []].flat().map(line => String(line))
  return [
    alert.title,
    ...(detail.length ? ['', ...detail] : []),
    ...(fields.length ? ['', ...fields] : []),
    '',
    `App: ${appName}${alert.source ? ` (${alert.source})` : ''}`,
    `At: ${new Date().toISOString()}`,
    ...(alert.url ? [`Runbook: ${alert.url}`] : []),
  ].join('\n')
}

/**
 * The rich HTML email for an operational alert, rendered through the shared
 * notification layout with semantic badge, aligned metadata table, monospace
 * detail block, dark-mode support, and CTA button.
 */
export async function alertHtml(alert: Alert, appName: string): Promise<string> {
  const state = alert.state ?? 'alarm'
  const detailLines = [alert.detail ?? []].flat().map(line => String(line)).filter(line => line.length > 0)
  const detailText = detailLines.join('\n').trim()

  const rows: NotificationDetailRow[] = [
    ...normalizeNotificationFields(alert.fields),
    { label: 'App', value: appName, mono: false },
    ...(alert.source ? [{ label: 'Source', value: alert.source, mono: true }] : []),
    { label: 'Time', value: new Date().toISOString(), mono: true },
  ]

  return await notificationEmailHtml({
    subject: alert.title,
    eyebrow: alert.eyebrow ?? STATE_EYEBROW[state],
    level: STATE_LEVEL[state],
    badge: LABEL[state],
    body: '',
    codeBlock: detailText || undefined,
    codeLabel: detailText ? 'Details' : undefined,
    fields: rows,
    action: alert.url ? { label: alert.actionLabel || 'Open runbook', url: alert.url } : undefined,
    footerNote: alert.footerNote ?? `You are receiving this operational alert for ${appName}.`,
    emailTemplate: {
      name: 'notification',
      variables: { appName },
    },
  })
}

async function defaultSendEmail(message: EmailMessage): Promise<EmailResult> {
  const { useEmail } = await import('./index')
  return await useEmail().send(message)
}

async function defaultPostDiscord(message: ChatMessage, webhookUrl: string): Promise<ChatResult> {
  const { discord } = await import('@stacksjs/chat')
  return await new discord.DiscordDriver({ webhookUrl }).send(message)
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Mail the alert to `alerts.email` (rich HTML + plain text) and post it to
 * the `alerts.discord` webhook. Each destination is tried on its own, so a
 * mail outage still reaches Discord; what failed is returned and logged,
 * never thrown.
 */
export async function sendAlert(alert: Alert, deps: SendAlertDeps = {}): Promise<AlertResult> {
  const destinations = deps.destinations ?? alertDestinations()
  const appName = deps.appName ?? String((appConfig as { app?: { name?: string } }).app?.name || 'Stacks')
  const subject = alertSubject(alert, appName)
  const body = alertBody(alert, appName)
  const result: AlertResult = { mailed: false, posted: false, errors: [] }

  if (!destinations.email.length && !destinations.discordWebhookUrl) {
    log.warn(`[alerts] ${subject}: no alerts.email or alerts.discord.webhookUrl in config/notification.ts, so it is only logged here.`)
    return result
  }

  await Promise.all([
    (async () => {
      if (!destinations.email.length) return

      try {
        const html = await alertHtml(alert, appName)
        const sent = await (deps.sendEmail ?? defaultSendEmail)({ to: [...destinations.email], subject, text: body, html })
        if (!sent.success) throw new Error(sent.message || 'the mailer refused it')

        result.mailed = true
      }
      catch (error) {
        result.errors.push(`email: ${reason(error)}`)
      }
    })(),
    (async () => {
      if (!destinations.discordWebhookUrl) return

      try {
        // The subject becomes the embed title (256 at most) and the body its
        // description (4096 at most), which Discord shows as one card.
        const posted = await (deps.postDiscord ?? defaultPostDiscord)({ subject: subject.slice(0, 256), content: body.slice(0, 4000) }, destinations.discordWebhookUrl)
        if (!posted.success) throw new Error(posted.message || 'Discord refused it')

        result.posted = true
      }
      catch (error) {
        result.errors.push(`discord: ${reason(error)}`)
      }
    })(),
  ])

  if (result.errors.length)
    log.error(`[alerts] ${subject}: ${result.errors.join('; ')}`)
  return result
}

/**
 * A scheduler `onFailure` hook that raises an alert naming the task, with
 * the error and the last lines of its output:
 *
 *   schedule.command('buddy db:backup').dailyAt('02:30').onFailure(alertOnFailure('Database backup'))
 */
export function alertOnFailure(task: string, options: AlertOnFailureOptions = {}): (error: Error, output?: string) => Promise<void> {
  return async (error, output) => {
    const tail = (output ?? '').trimEnd().split('\n').filter(Boolean).slice(-(options.lines ?? 20))
    await sendAlert({
      title: `${task} failed`,
      source: options.source ?? 'scheduler',
      detail: [error.message, ...(tail.length ? ['', 'Last output:', ...tail] : [])],
      url: options.url,
    })
  }
}
