import type { EmailAddress, EmailMessage, EmailResult } from '@stacksjs/types'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { StringDecoder } from 'node:string_decoder'
import * as tls from 'node:tls'
import * as net from 'node:net'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import type { TemplateOptions } from '../template'
import { templateByName } from '../template'
import { signDkim } from '../dkim'

function isLoopbackHost(host: string): boolean {
  return ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(host.trim().toLowerCase())
}

/**
 * The mail host of an app that runs its own mail (`email.server.enabled`),
 * for when no host is named: `mail.<domain>`, which its deploy publishes and
 * holds a certificate for.
 *
 * Without it an app that declared a mailbox and deployed still had to be told
 * where its own mail server was, and until then tried the machine it ran on.
 * Only where mail really goes out: a developer's machine keeps the loopback
 * default, and must name a host to reach a real server.
 */
export function ownMailHost(
  email: { domain?: unknown, server?: { enabled?: unknown, subdomain?: unknown } } | null | undefined,
  environment: string | undefined = process.env.APP_ENV,
): string | undefined {
  if (!['production', 'prod', 'staging', 'stage'].includes(String(environment || '')))
    return undefined
  if (email?.server?.enabled !== true)
    return undefined

  const domain = typeof email.domain === 'string' ? email.domain.trim().toLowerCase() : ''
  if (!domain || !domain.includes('.') || domain === 'example.com')
    return undefined

  const subdomain = typeof email.server.subdomain === 'string' && email.server.subdomain.trim() ? email.server.subdomain.trim() : 'mail'
  return `${subdomain}.${domain}`
}
import { buildMimeMessage } from '../mime'
import { ENVELOPE_ADDRESS, filterStringHeaders } from '../validation'
import { BaseEmailDriver } from './base'

// `encodeRfc2047IfNeeded` moved to `../mime` and is shared with the SES
// `SendRawEmail` path (stacksjs/stacks#1871 M-2 / M-3).

/**
 * SMTP envelope-address validator.
 *
 * SMTP commands are CRLF-terminated, so any user-controlled address
 * containing `\r` / `\n` lets an attacker inject a fresh command into
 * the conversation (the classic "BCC injection" vector — slip
 * `victim@example.com\r\nRCPT TO:<attacker@evil.com>` into a `to`
 * field and the server happily accepts a hidden recipient). The
 * regex below rejects every shape that isn't a plain `local@domain`
 * with no whitespace, control chars, angle brackets, quotes, or
 * backslashes — which is intentionally tighter than full RFC 5321
 * because the broader form (display names, comments, source routes)
 * has no business reaching this transport.
 */
// `ENVELOPE_ADDRESS` regex now lives in `../validation` (single source
// of truth across the base driver, SMTP, and any future driver that
// needs an envelope-shape check). See stacksjs/stacks#1871 M-6.
function assertEnvelopeAddress(addr: string, role: string): void {
  if (typeof addr !== 'string' || !ENVELOPE_ADDRESS.test(addr)) {
    throw new Error(`[smtp] Refusing to send: ${role} envelope address contains forbidden characters or is malformed: ${JSON.stringify(addr)}`)
  }
}

/**
 * SMTP Driver for email sending
 * Works with any SMTP server: Mailtrap, Mailgun, SendGrid, SES, etc.
 * Supports STARTTLS (port 587) and direct TLS (port 465)
 */
export class SMTPDriver extends BaseEmailDriver {
  /** Give up on a server that takes and says nothing for this long. */
  private static readonly IDLE_TIMEOUT = 30_000
  /**
   * The wait for the answer to the whole message. Servers scan it before they
   * accept it, and RFC 5321 (4.5.3.2.6) asks for ten minutes here: hanging up
   * early reports a failure for a message the server then delivers.
   */
  private static readonly ACCEPT_TIMEOUT = 5 * 60_000
  /** The most one delivery takes, however slowly it moves. */
  private static readonly SESSION_TIMEOUT = 10 * 60_000

  public name = 'smtp'

  /**
   * Resolve SMTP settings fresh on every call (stacksjs/stacks#1925).
   *
   * The previous implementation cached the resolved config on the
   * instance after the first read. If that first `mail.send()` landed
   * inside the boot window — before `@stacksjs/config`'s async
   * `overridesReady` finished importing `~/config/services` — then
   * `config.services.smtp` read as `undefined`, the fallback snapped
   * `127.0.0.1:587` into the cache, and *every* subsequent send hit
   * port 587 forever (ECONNREFUSED against the local catcher, with no
   * way to recover short of a restart).
   *
   * A property read is cheap next to a multi-RTT SMTP round-trip, so
   * there was never a reason to cache. Reading every call also makes
   * the driver correct under hot-reload / per-test config swaps.
   *
   * As belt-and-suspenders, fall back to `process.env.MAIL_*` so a
   * correctly-populated `.env` works even if the config layer hasn't
   * surfaced the override yet.
   */
  private getConfig() {
    const smtp = config.services?.smtp
    const env = process.env

    // A scaffolded config/services.ts names the local catcher (127.0.0.1:1025)
    // when MAIL_HOST is unset. For an app that runs its own mail that is a
    // placeholder, not a choice: where mail really goes out, its own host
    // stands in for it, on the submission port.
    const own = !env.MAIL_HOST && (!smtp?.host || isLoopbackHost(smtp.host)) ? ownMailHost(config.email) : undefined
    const host = own || smtp?.host || env.MAIL_HOST || '127.0.0.1'
    const port = own
      ? (env.MAIL_PORT ? Number(env.MAIL_PORT) : 587)
      : smtp?.port || (env.MAIL_PORT ? Number(env.MAIL_PORT) : undefined) || 587

    // Auth identity: an explicit SMTP username/password wins; otherwise fall
    // back to the app's configured SENDER mailbox (config.email.from.address),
    // with its password resolved by the MAIL_PASSWORD_<LOCALPART> convention —
    // the same one mailbox provisioning uses. This makes the sending mailbox a
    // single config knob: point `from.address` (or MAIL_FROM_ADDRESS) at
    // noreply@, hello@, … and, as long as that mailbox's MAIL_PASSWORD_<LP> is
    // present, SMTP auth follows automatically — no second set of creds to keep
    // in sync.
    const fromAddress = typeof config.email?.from?.address === 'string' ? config.email.from.address : ''
    const username = smtp?.username || env.MAIL_USERNAME || fromAddress || ''
    const localPart = (username.includes('@') ? username.split('@')[0]! : username).toUpperCase().replace(/[^A-Z0-9]/g, '_')
    const password = smtp?.password || env.MAIL_PASSWORD || (localPart ? env[`MAIL_PASSWORD_${localPart}`] : undefined) || ''
    // Default to STARTTLS ('tls') for any non-loopback host unless explicitly disabled;
    // keep loopback catchers (127.0.0.1 / localhost) unencrypted unless configured otherwise.
    const defaultEncryption = isLoopbackHost(host) ? null : 'tls'
    const rawEncryption = own
      ? (env.MAIL_ENCRYPTION || 'tls')
      : (smtp?.encryption !== undefined ? smtp.encryption : (env.MAIL_ENCRYPTION ?? defaultEncryption))
    const allowInsecureAuth = Boolean((smtp as { allowInsecureAuth?: boolean } | undefined)?.allowInsecureAuth || env.MAIL_ALLOW_INSECURE_AUTH === 'true')

    return {
      host,
      port,
      username,
      password,
      allowInsecureAuth,
      // 'tls' means STARTTLS, except on 465: that port speaks TLS from the first
      // byte, and a plain-text greeting there is waited for until it times out.
      encryption: (rawEncryption === 'tls' ? (Number(port) === 465 ? 'ssl' : 'starttls') : rawEncryption || null) as 'tls' | 'ssl' | 'starttls' | null,
    }
  }

  public async send(message: EmailMessage, options?: TemplateOptions): Promise<EmailResult> {
    const smtpConfig = this.getConfig()

    // Validate SMTP config
    if (!smtpConfig.host || smtpConfig.host === '') {
      throw new Error('[SMTP] Host is not configured. Set MAIL_HOST in your .env file.')
    }

    const logContext = {
      provider: this.name,
      to: message.to,
      subject: message.subject,
      host: smtpConfig.host,
      port: smtpConfig.port,
    }

    log.info('Sending email via SMTP...', logContext)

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

      const fromAddress = message.from?.address || config.email.from?.address || ''
      const fromName = message.from?.name || config.email.from?.name || ''

      // Build email content via the shared MIME helper. Reply-To,
      // custom headers, and attachments all flow through the same code
      // path used by the SES `SendRawEmail` branch — see
      // stacksjs/stacks#1871 M-2 / M-3 / M-4 / M-5.
      const replyToAddresses = this.formatAddressList(message.replyTo)
      const formattedFrom = fromName
        ? (super.formatAddresses([{ name: fromName, address: fromAddress }])[0] ?? fromAddress)
        : fromAddress
      const built = buildMimeMessage({
        from: formattedFrom,
        to: this.formatAddresses(message.to).join(', '),
        cc: message.cc ? this.formatAddresses(message.cc).join(', ') : undefined,
        replyTo: replyToAddresses.length > 0 ? replyToAddresses.join(', ') : undefined,
        customHeaders: filterStringHeaders(message.headers),
        subject: message.subject,
        text: finalText,
        html: finalHtml,
        attachments: message.attachments,
        messageIdDomain: config.email.domain,
      })

      // Signed last, over exactly what is sent: nothing may touch the message
      // between here and the server.
      const emailContent = message.dkim ? signDkim(built, message.dkim) : built

      // Send via SMTP
      const recipients = [...new Set([
        ...this.envelopeAddresses(message.to),
        ...this.envelopeAddresses(message.cc),
        ...this.envelopeAddresses(message.bcc),
      ])]
      // The envelope sender is where bounces go and what SPF is checked
      // against. It is the From address unless the message names another.
      const messageId = await this.sendViaSMTP(smtpConfig, message.envelopeFrom || fromAddress, recipients, emailContent)

      return this.handleSuccess(message, messageId)
    }
    catch (error) {
      return this.handleError(error, message)
    }
  }

  // MIME envelope building lives in `../mime` (shared with the SES
  // SendRawEmail path) since stacksjs/stacks#1871 M-2 / M-3.

  private async sendViaSMTP(
    smtpConfig: { host: string, port: number, username: string, password: string, encryption: 'tls' | 'ssl' | 'starttls' | null, allowInsecureAuth?: boolean },
    from: string,
    to: string[],
    content: string,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let socket: net.Socket | tls.TLSSocket | undefined
      const abandon = (message: string) => {
        const err = new Error(message)
        socket?.destroy(err)
        reject(err)
      }
      // One limit on the whole session, and one on silence that every answer
      // and every chunk the server takes starts again. A single 30s limit cut
      // off large attachments on a slow line while they were still moving.
      const sessionTimer = setTimeout(() => abandon(`SMTP session took longer than ${SMTPDriver.SESSION_TIMEOUT}ms`), SMTPDriver.SESSION_TIMEOUT)
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let settled = false
      const expectActivityWithin = (ms: number) => {
        clearTimeout(idleTimer)
        if (settled)
          return

        idleTimer = setTimeout(() => abandon(`SMTP server did not respond for ${ms}ms`), ms)
      }
      expectActivityWithin(SMTPDriver.IDLE_TIMEOUT)
      const stopTimers = () => {
        settled = true
        clearTimeout(sessionTimer)
        clearTimeout(idleTimer)
      }

      const originalResolve = resolve
      const originalReject = reject
      resolve = (value: string | PromiseLike<string>) => {
        stopTimers()
        originalResolve(value)
      }
      reject = (reason?: unknown) => {
        stopTimers()
        originalReject(reason)
      }

      let buffer = ''
      const utf8Decoder = new StringDecoder('utf8')
      const commandQueue: Array<{
        cmd: string
        expectedCodes?: readonly number[]
        resolve: (response: string) => void
        reject: (error: Error) => void
      }> = []
      // Set once the message has been accepted by the server (250 after the
      // final "."). After this point a socket close/error is expected (the
      // server hangs up after QUIT) and must NOT reject the delivered message.
      let completed = false

      const processResponse = (response: string) => {
        log.debug(`[SMTP] Server: ${response.trim()}`)

        // Check for error or unexpected SMTP status codes
        const code = parseInt(response.substring(0, 3), 10)

        if (!Number.isFinite(code) || code >= 400) {
          const error = new Error(`SMTP Error: ${response.trim()}`)

          if (commandQueue.length > 0) {
            const current = commandQueue.shift()
            current?.reject(error)
          }

          return
        }

        if (commandQueue.length > 0) {
          const current = commandQueue.shift()!

          if (current.expectedCodes && !current.expectedCodes.includes(code)) {
            current.reject(new Error(`SMTP Error: unexpected status ${code} for ${current.cmd} (expected ${current.expectedCodes.join('/')}): ${response.trim()}`))
            return
          }

          current.resolve(response)
        }
      }

      let closed = false

      const sendCommand = (cmd: string, expectedCodes?: readonly number[], sensitive = false): Promise<string> => {
        return new Promise((res, rej) => {
          if (!socket || closed) {
            rej(new Error('SMTP socket is not connected'))
            return
          }

          commandQueue.push({ cmd: sensitive ? '[redacted authentication]' : cmd, expectedCodes, resolve: res, reject: rej })
          expectActivityWithin(SMTPDriver.IDLE_TIMEOUT)
          log.debug(`[SMTP] Client: ${sensitive ? '[redacted authentication]' : cmd}`)
          socket.write(`${cmd}\r\n`)
        })
      }

      // In pieces, each waited for: progress is only visible that way, and one
      // write of a large message says nothing until all of it is gone.
      const sendMessage = async (text: string): Promise<void> => {
        const bytes = Buffer.from(text, 'utf8')

        for (let offset = 0; offset < bytes.length; offset += MESSAGE_CHUNK_BYTES) {
          if (!socket || closed)
            throw new Error('SMTP socket closed while the message was being sent')

          const target = socket
          await new Promise<void>((res, rej) => {
            const onClose = () => rej(new Error('SMTP socket closed while the message was being sent'))
            target.once('close', onClose)
            target.write(bytes.subarray(offset, offset + MESSAGE_CHUNK_BYTES), (error) => {
              target.off('close', onClose)
              if (error) rej(error)
              else res()
            })
          })
          expectActivityWithin(SMTPDriver.IDLE_TIMEOUT)
        }
      }

      const MAX_RESPONSE_BUFFER_BYTES = 64 * 1024
      const MESSAGE_CHUNK_BYTES = 64 * 1024

      const handleData = (data: Buffer) => {
        buffer += utf8Decoder.write(data)

        if (Buffer.byteLength(buffer, 'utf8') > MAX_RESPONSE_BUFFER_BYTES) {
          const err = new Error(`SMTP server response exceeded ${MAX_RESPONSE_BUFFER_BYTES} byte buffer cap`)
          socket?.destroy(err)
          reject(err)
          return
        }

        // SMTP responses end with \r\n, multi-line responses have - after code
        const lines = buffer.split('\r\n')
        buffer = lines.pop() || '' // Keep incomplete line in buffer

        for (const line of lines) {
          if (line.length >= 3) {
            // Check if this is the last line of a multi-line response
            const isLastLine = line.length === 3 || line[3] === ' '

            if (isLastLine) {
              processResponse(line)
            }
          }
        }
      }

      let greetingPromise: Promise<string> | null = null

      const runSmtpSession = async () => {
        try {
          // Wait for greeting (queued before attaching 'data' listener)
          await (greetingPromise ?? new Promise<string>((res, rej) => {
            commandQueue.push({ cmd: 'GREETING', expectedCodes: [220], resolve: res, reject: rej })
          }))

          // Send EHLO
          const _ehloResponse = await sendCommand(`EHLO ${config.email.domain || 'localhost'}`, [250])

          // Handle STARTTLS if needed
          if (smtpConfig.encryption === 'starttls' && !(socket instanceof tls.TLSSocket)) {
            await sendCommand('STARTTLS', [220])

            // RFC 3207 / STARTTLS response-injection defense: abort if any
            // plaintext bytes remained buffered after the 220 STARTTLS reply.
            if (buffer.length > 0) {
              throw new Error('Unexpected trailing plaintext data received after STARTTLS')
            }

            // Detach all plain-socket handlers before TLS upgrade so old
            // error/close listeners cannot fire on the wrapped socket.
            const plainSocket = socket as net.Socket
            plainSocket.removeAllListeners('data')
            plainSocket.removeAllListeners('error')
            plainSocket.removeAllListeners('close')

            // Upgrade to TLS (RFC 6066 §3 forbids IP literals in TLS SNI)
            socket = await new Promise<tls.TLSSocket>((res, rej) => {
              let settled = false
              const sni = net.isIP(smtpConfig.host) === 0 ? { servername: smtpConfig.host } : {}
              const tlsSocket = tls.connect({
                socket: plainSocket,
                host: smtpConfig.host,
                ...sni,
              }, () => {
                settled = true
                log.debug('[SMTP] TLS connection established')
                res(tlsSocket)
              })
              tlsSocket.on('error', (err: Error) => {
                if (completed)
                  return

                log.error('[SMTP] TLS socket error:', err)

                if (!settled) {
                  settled = true
                  rej(err)
                }
                else {
                  reject(err)
                }
              })
              tlsSocket.on('data', handleData)
              tlsSocket.on('close', (hadError: boolean) => {
                closed = true
                log.debug(`[SMTP] TLS socket closed (hadError: ${hadError})`)
                if (completed)
                  return

                while (commandQueue.length > 0) {
                  const pending = commandQueue.shift()
                  pending?.reject(new Error('TLS connection closed unexpectedly'))
                }
              })
            })

            // Re-send EHLO after STARTTLS
            await sendCommand(`EHLO ${config.email.domain || 'localhost'}`, [250])
          }

          // Authenticate if credentials provided; refuse cleartext AUTH on non-loopback hosts unless explicitly opted in
          if (smtpConfig.username && smtpConfig.password) {
            const isEncrypted = socket instanceof tls.TLSSocket
            if (!isEncrypted && !smtpConfig.allowInsecureAuth && !isLoopbackHost(smtpConfig.host)) {
              throw new Error('[SMTP] Refusing to send AUTH LOGIN credentials in cleartext. Enable STARTTLS/SSL or set allowInsecureAuth.')
            }

            await sendCommand('AUTH LOGIN', [334])
            await sendCommand(Buffer.from(smtpConfig.username).toString('base64'), [334], true)
            await sendCommand(Buffer.from(smtpConfig.password).toString('base64'), [235], true)
          }

          // SMTP command injection guard — see assertEnvelopeAddress below.
          assertEnvelopeAddress(from, 'MAIL FROM')
          for (const recipient of to) assertEnvelopeAddress(recipient, 'RCPT TO')

          // Send email
          await sendCommand(`MAIL FROM:<${from}>`, [250])

          for (const recipient of to) {
            await sendCommand(`RCPT TO:<${recipient}>`, [250, 251])
          }

          await sendCommand('DATA', [354])

          // Send email content (no response expected until final .)
          const normalized = content.replace(/\r\n|\r|\n/g, '\r\n')
          const stuffed = normalized.replace(/(^|\r\n)\./g, '$1..')
          // Listening before the first byte goes out: a server may turn the
          // message down while it is still arriving.
          const accepted = new Promise<string>((res, rej) => {
            commandQueue.push({ cmd: 'DATA_END', expectedCodes: [250], resolve: res, reject: rej })
          })
          const sent = sendMessage(`${stuffed}\r\n.\r\n`)
          // Whichever fails first is the error; the other one follows from it.
          sent.catch(() => {})
          accepted.catch(() => {})
          await Promise.race([sent, accepted])
          expectActivityWithin(SMTPDriver.ACCEPT_TIMEOUT)
          await accepted

          // The message is accepted once the server replies 250 to the final
          // ".". Mark complete and resolve with the actual Message-ID header
          // sent in the MIME payload (falling back only if absent).
          completed = true
          const headerMessageId = content.match(/^Message-ID:\s*<?([^>\r\n]+)>?/im)?.[1]?.trim()
          const messageId = headerMessageId || `${Date.now()}.${Math.random().toString(36).substring(2)}@${smtpConfig.host}`

          try {
            socket?.write('QUIT\r\n')
          }
          catch {}
          socket?.end()
          resolve(messageId)
        }
        catch (error) {
          if (completed) {
            socket?.end()
            return
          }

          socket?.end()
          reject(error)
        }
      }

      // Create connection based on encryption type
      if (smtpConfig.encryption === 'ssl') {
        // Direct TLS connection (port 465); omit SNI for IP literals per RFC 6066 §3
        const sni = net.isIP(smtpConfig.host) === 0 ? { servername: smtpConfig.host } : {}
        socket = tls.connect({
          host: smtpConfig.host,
          port: smtpConfig.port,
          ...sni,
        }, () => {
          log.debug(`[SMTP] TLS connected to ${smtpConfig.host}:${smtpConfig.port}`)
          runSmtpSession()
        })
      }
      else {
        // Plain connection (will upgrade to TLS with STARTTLS if needed)
        socket = net.connect({
          host: smtpConfig.host,
          port: smtpConfig.port,
        }, () => {
          log.debug(`[SMTP] Connected to ${smtpConfig.host}:${smtpConfig.port}`)
          runSmtpSession()
        })
      }

      // Register the GREETING waiter before attaching 'data' so an immediate
      // server banner arriving before the connect callback is never dropped.
      greetingPromise = new Promise<string>((res, rej) => {
        commandQueue.push({ cmd: 'GREETING', expectedCodes: [220], resolve: res, reject: rej })
      })
      // Avoid unhandled rejection if the connection fails before runSmtpSession awaits it.
      greetingPromise.catch(() => {})

      const initialSocket = socket
      initialSocket.on('data', handleData)
      initialSocket.on('error', (error) => {
        // A reset/close after the message was accepted is expected — ignore it.
        if (completed)
          return

        log.error(`[SMTP] Connection error to ${smtpConfig.host}:${smtpConfig.port}:`, error)
        reject(error)
      })
      initialSocket.on('close', (hadError) => {
        closed = true
        log.debug(`[SMTP] Connection closed (hadError: ${hadError})`)
        if (completed)
          return
        // Reject any pending commands
        while (commandQueue.length > 0) {
          const pending = commandQueue.shift()
          pending?.reject(new Error('Connection closed unexpectedly'))
        }
      })
    })
  }

  private envelopeAddresses(addresses: string | string[] | EmailAddress[] | undefined): string[] {
    if (!addresses)
      return []

    if (typeof addresses === 'string')
      return [addresses]

    return addresses.map((addr) => {
      if (typeof addr === 'string')
        return addr

      return addr.address
    })
  }
}

export default SMTPDriver
