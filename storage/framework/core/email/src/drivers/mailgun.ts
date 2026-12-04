import type { EmailAddress, EmailMessage, EmailResult } from '@stacksjs/types'
import { Buffer } from 'node:buffer'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import type { TemplateOptions } from '../template'
import { templateByName } from '../template'
import { filterStringHeaders } from '../validation'
import { BaseEmailDriver } from './base'

interface MailgunResponse {
  id: string
  message: string
}

export class MailgunDriver extends BaseEmailDriver {
  public name = 'mailgun'
  private apiKey: string | null = null
  private domain: string | null = null
  private endpoint: string | null = null

  private getConfig() {
    if (!this.apiKey || !this.domain || !this.endpoint) {
      this.apiKey = config.services.mailgun?.apiKey ?? ''
      this.domain = config.services.mailgun?.domain ?? ''
      const rawEndpoint = config.services.mailgun?.endpoint ?? 'api.mailgun.net'
      this.endpoint = rawEndpoint.replace(/^https?:\/\//i, '').replace(/\/+$/, '') || 'api.mailgun.net'
    }
    return {
      apiKey: this.apiKey,
      domain: this.domain,
      endpoint: this.endpoint,
    }
  }

  public async send(message: EmailMessage, options?: TemplateOptions): Promise<EmailResult> {
    const { domain } = this.getConfig()
    const logContext = {
      provider: this.name,
      to: message.to,
      subject: message.subject,
      domain,
    }

    log.info('Sending email via Mailgun...', logContext)

    try {
      this.validateMessage(message)

      // Only attempt to render template if one is provided
      let htmlContent: string | undefined
      let textContent: string | undefined
      if (message.template) {
        const templ = await templateByName(message.template, options)
        if (templ && 'html' in templ) {
          htmlContent = templ.html
          textContent = templ.text
        }
      }

      // Use template HTML/text if available, otherwise use direct values from message
      const finalHtml = htmlContent || message.html
      const finalText = message.text || textContent

      const formData = new FormData()
      const fromAddress = {
        address: message.from?.address || config.email.from?.address || '',
        name: message.from?.name || config.email.from?.name,
      }
      formData.append('from', this.formatMailgunAddress(fromAddress))

      // Handle multiple recipients
      this.formatMailgunAddresses(message.to).forEach(to => formData.append('to', to))

      if (message.cc)
        this.formatMailgunAddresses(message.cc).forEach(cc => formData.append('cc', cc))

      if (message.bcc)
        this.formatMailgunAddresses(message.bcc).forEach(bcc => formData.append('bcc', bcc))

      formData.append('subject', message.subject)

      // Reply-To: Mailgun accepts via the `h:Reply-To` form field
      // (stacksjs/stacks#1871 M-4). Multiple addresses are
      // comma-separated per RFC 5322.
      if (message.replyTo) {
        const formatted = this.formatMailgunAddresses(
          Array.isArray(message.replyTo) || typeof message.replyTo === 'string'
            ? message.replyTo
            : [message.replyTo],
        )
        if (formatted.length > 0) formData.append('h:Reply-To', formatted.join(', '))
      }

      // Custom header passthrough (stacksjs/stacks#1871 M-5). Mailgun
      // exposes arbitrary outgoing headers via the `h:<HeaderName>`
      // form-field convention; the framework's `headers` map keys are
      // taken verbatim, so callers writing `{ 'List-Unsubscribe': … }`
      // get the header on the wire as written.
      const safeHeaders = filterStringHeaders(message.headers)
      if (safeHeaders) {
        for (const [k, v] of Object.entries(safeHeaders)) {
          formData.append(`h:${k}`, v)
        }
      }

      // Only append html content if it exists
      if (finalHtml) {
        formData.append('html', finalHtml)
      }

      if (finalText)
        formData.append('text', finalText)

      // Handle attachments
      if (message.attachments) {
        message.attachments.forEach((attachment) => {
          const content = typeof attachment.content === 'string'
            ? attachment.content
            : new Uint8Array(attachment.content)

          formData.append('attachment', new Blob([content], { type: attachment.contentType }), attachment.filename)
        })
      }

      const response = await this.sendWithRetry(formData)
      return this.handleSuccess(message, response.id)
    }
    catch (error) {
      return this.handleError(error, message)
    }
  }

  private formatMailgunAddress(address: EmailAddress): string {
    return this.formatMailgunAddresses([address])[0] ?? address.address
  }

  private formatMailgunAddresses(addresses: string | string[] | EmailAddress[] | undefined): string[] {
    if (!addresses)
      return []

    if (typeof addresses === 'string')
      return [addresses]

    return addresses.map((_addr) => {
      if (typeof _addr === 'string')
        return _addr
      if (!_addr.name) return _addr.address
      // Same RFC 5322 quoting we use in base.ts — Mailgun forwards the
      // header verbatim to the receiving SMTP server, so unquoted
      // commas/quotes/angle-brackets in display names break addressing.
      const needsQuoting = /[",()<>[\]:;@\\]/.test(_addr.name)
      const safeName = needsQuoting
        ? `"${_addr.name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
        : _addr.name
      return `${safeName} <${_addr.address}>`
    })
  }

  private arrayBufferToBase64(buffer: Uint8Array): string {
    let binary = ''
    const bytes = new Uint8Array(buffer)
    const len = bytes.byteLength

    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i] ?? 0)
    }

    return typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(binary).toString('base64')
  }

  private async sendWithRetry(formData: FormData, attempt = 1): Promise<MailgunResponse> {
    const { apiKey, domain, endpoint } = this.getConfig()
    const url = `https://${endpoint}/v3/${domain}/messages`
    const auth = Buffer.from(`api:${apiKey}`).toString('base64')

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
        },
        body: formData,
        signal: AbortSignal.timeout(30_000),
      })

      if (!response.ok) {
        const errorText = await response.text().catch(() => '')
        const err = new Error(`Mailgun API error: ${response.status} - ${errorText}`) as Error & { status?: number }
        err.status = response.status
        throw err
      }

      const data = await response.json().catch(() => ({ id: '', message: '' })) as MailgunResponse
      log.info(`[${this.name}] Email sent successfully`, { attempt, messageId: data.id })
      return data
    }
    catch (error) {
      const status = (error as { status?: number })?.status
      const nonRetryable = typeof status === 'number' && status >= 400 && status < 500 && status !== 429
      if (!nonRetryable && attempt < (config.services.mailgun?.maxRetries ?? 3)) {
        const retryTimeout = config.services.mailgun?.retryTimeout ?? 1000
        log.warn(`[${this.name}] Email send failed, retrying (${attempt}/${config.services.mailgun?.maxRetries ?? 3})`)
        await new Promise(resolve => setTimeout(resolve, retryTimeout))
        return this.sendWithRetry(formData, attempt + 1)
      }
      throw error
    }
  }
}

export default MailgunDriver
