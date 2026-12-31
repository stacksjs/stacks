import type { EmailAddress, EmailMessage, EmailResult } from '@stacksjs/types'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import type { TemplateOptions } from '../template'
import { templateByName } from '../template'
import { filterStringHeaders } from '../validation'
import { BaseEmailDriver } from './base'
import { SMTPDriver } from './smtp'

/**
 * Self-hosted Stacks Mail Server driver (`MAIL_MAILER=stacks-mail` or `mail`).
 *
 * Targets the Zig mail server (`github.com/stacksjs/mail`) over its
 * transactional HTTP API (`POST /api/v1/send`) with bearer API-key auth and
 * idempotency headers, and falls back to authenticated SMTP (`SMTPDriver`)
 * when only SMTP credentials are configured. Designed so the same driver works
 * both against a self-hosted test/production instance and when SaaSified behind
 * a multi-tenant Stacks control plane.
 */

export interface StacksMailSendPayload {
  from?: { name?: string, address: string }
  to: string[]
  cc?: string[]
  bcc?: string[]
  replyTo?: string[]
  subject: string
  html?: string
  text?: string
  headers?: Record<string, string>
  idempotencyKey?: string
  tenant?: string
}

export interface StacksMailDriverOptions {
  apiUrl?: string
  apiKey?: string
  tenant?: string
  timeoutMs?: number
  fetch?: typeof fetch
  fallbackToSmtp?: boolean
}

export class StacksMailDriver extends BaseEmailDriver {
  public name = 'stacks-mail'
  private options: StacksMailDriverOptions

  constructor(options: StacksMailDriverOptions = {}) {
    super()
    this.options = options
  }

  private settings(): { apiUrl: string, apiKey: string, tenant: string, timeoutMs: number, fallbackToSmtp: boolean } {
    const mailServer = (config.email as { server?: { apiUrl?: unknown, apiKey?: unknown, tenant?: unknown } } | undefined)?.server
    const apiUrl = String(
      this.options.apiUrl
      ?? process.env.STACKS_MAIL_API_URL
      ?? process.env.MAIL_SERVER_API_URL
      ?? mailServer?.apiUrl
      ?? '',
    ).trim().replace(/\/+$/, '')

    const apiKey = String(
      this.options.apiKey
      ?? process.env.STACKS_MAIL_API_KEY
      ?? process.env.MAIL_SERVER_API_KEY
      ?? mailServer?.apiKey
      ?? '',
    ).trim()

    const tenant = String(
      this.options.tenant
      ?? process.env.STACKS_MAIL_TENANT
      ?? mailServer?.tenant
      ?? '',
    ).trim()

    const rawTimeout = this.options.timeoutMs ?? Number(process.env.STACKS_MAIL_TIMEOUT_MS || 10_000)
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 10_000
    const fallbackToSmtp = this.options.fallbackToSmtp ?? (process.env.STACKS_MAIL_SMTP_FALLBACK !== 'false')

    return { apiUrl, apiKey, tenant, timeoutMs, fallbackToSmtp }
  }

  public payload(message: EmailMessage, html: string | undefined, text?: string): StacksMailSendPayload {
    const from: EmailAddress | undefined = message.from ?? (config.email?.from?.address
      ? { name: config.email.from.name, address: config.email.from.address }
      : undefined)
    const replyTo = this.formatAddressList(message.replyTo)
    const cc = this.formatAddresses(message.cc)
    const bcc = this.formatAddresses(message.bcc)
    const { tenant } = this.settings()
    const safeHeaders = filterStringHeaders(message.headers)
    const finalText = text ?? message.text

    return {
      ...(from ? { from: { name: from.name, address: from.address } } : {}),
      to: this.formatAddresses(message.to),
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(replyTo.length ? { replyTo } : {}),
      subject: message.subject,
      ...(html ? { html } : {}),
      ...(finalText ? { text: finalText } : {}),
      ...(safeHeaders && Object.keys(safeHeaders).length ? { headers: safeHeaders } : {}),
      ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
      ...(tenant ? { tenant } : {}),
    }
  }

  public async send(message: EmailMessage, options?: TemplateOptions): Promise<EmailResult> {
    const logContext = {
      provider: this.name,
      to: this.formatAddresses(message.to),
      subject: message.subject,
    }
    log.info('Sending email via Stacks Mail Server...', logContext)

    try {
      this.validateMessage(message)
      const { apiUrl, apiKey, timeoutMs, fallbackToSmtp } = this.settings()

      if (!apiUrl) {
        if (fallbackToSmtp) {
          log.info('STACKS_MAIL_API_URL not set; falling back to direct SMTP driver.')
          const smtp = new SMTPDriver()
          const res = await smtp.send(message, options)
          return { ...res, provider: this.name }
        }

        return this.handleError(new Error('STACKS_MAIL_API_URL is not configured for stacks-mail driver.'), message)
      }

      if (message.attachments && message.attachments.length > 0) {
        return this.handleError(
          new Error('Stacks Mail Server HTTP API does not support attachments yet. Send via SMTP (unset STACKS_MAIL_API_URL or use the smtp driver).'),
          message,
        )
      }

      let html = message.html
      let text = message.text

      if (message.template && (!html || !text)) {
        const rendered = await templateByName(message.template, options)
        if (!html) html = rendered.html
        if (!text) text = rendered.text
      }

      const body = this.payload(message, html, text)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      try {
        const fetcher = this.options.fetch ?? fetch
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        }
        if (apiKey)
          headers.Authorization = `Bearer ${apiKey}`
        if (message.idempotencyKey)
          headers['Idempotency-Key'] = message.idempotencyKey

        const response = await fetcher(`${apiUrl}/api/v1/send`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        })

        const raw = await response.json().catch(() => ({})) as {
          id?: string
          messageId?: string
          error?: string
          message?: string
        }

        if (!response.ok) {
          const reason = raw.error || raw.message || `HTTP ${response.status}`
          return this.handleError(new Error(`Stacks Mail Server rejected message: ${reason}`), message)
        }

        return this.handleSuccess(message, raw.id || raw.messageId)
      }
      finally {
        clearTimeout(timer)
      }
    }
    catch (error) {
      return this.handleError(error, message)
    }
  }
}
