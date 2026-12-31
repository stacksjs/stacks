/**
 * SMTP Relay Server
 * Provides SMTP access with user-friendly credentials that relays to AWS SES
 *
 * This allows email clients like Mail.app to send emails using:
 * - Server: mail.yourdomain.com
 * - Username: chris (or chris@yourdomain.com)
 * - Password: your-password
 *
 * Instead of the unfriendly AWS SES SMTP credentials.
 */

import * as net from 'node:net'
import * as tls from 'node:tls'
import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { S3Client, SESClient } from '@stacksjs/ts-cloud'

export interface SmtpAuthResult {
  ok: boolean
  email?: string
  allowAnyFromDomain?: boolean
  metadata?: Record<string, unknown>
}

export interface SmtpInboundPayload {
  mailFrom: string
  rcptTo: string[]
  rawEmail: string
  username?: string
  email?: string
  metadata?: Record<string, unknown>
}

export interface SmtpServerConfig {
  port?: number
  tlsPort?: number
  host?: string
  region?: string
  domain: string
  users: Record<string, { password: string; email: string }>
  /** Optional async multi-tenant authenticator (overrides static `users` lookup when provided). */
  authenticate?: (username: string, password: string, clientIp: string) => Promise<SmtpAuthResult>
  /** Optional custom message handler (overrides hardcoded AWS SES relay when provided). */
  onMessage?: (payload: SmtpInboundPayload) => Promise<{ accepted: boolean, messageId?: string, error?: string }>
  tls?: {
    key: string
    cert: string
  }
  // Optional: S3 bucket for storing sent emails
  sentBucket?: string
  sentPrefix?: string
  /** Maximum number of RCPT TO recipients allowed per message (default: 100). */
  maxRecipients?: number
  /** Explicitly opt in to plaintext AUTH without TLS (unsafe on public networks; default: false). */
  allowInsecureAuth?: boolean
  /** Maximum concurrent connections allowed (default: 500). */
  maxConnections?: number
  /** Maximum failed auth attempts per IP per window before temporary lockout (default: 10). */
  maxAuthFailures?: number
  /** Sliding window in ms for failed auth tracking (default: 15 minutes). */
  authFailureWindowMs?: number
  /** Temporary lockout duration in ms after exceeding maxAuthFailures (default: 15 minutes). */
  authBlockMs?: number
}

interface SmtpSession {
  id: string
  socket: net.Socket
  secure: boolean
  state: 'greeting' | 'ready' | 'auth_plain' | 'auth_login_user' | 'auth_login_pass' | 'mail' | 'rcpt' | 'data' | 'quit'
  authenticated: boolean
  authUsername?: string
  username?: string
  email?: string
  allowAnyFromDomain?: boolean
  authMetadata?: Record<string, unknown>
  mailFrom?: string
  rcptTo: string[]
  dataChunks: string[]
  dataBytes: number
  dataOverflow?: boolean
  buffer: string
  tlsUpgraded: boolean
  processing?: Promise<void>
}

interface AuthFailureRecord {
  count: number
  windowStart: number
  blockedUntil: number
}

/**
 * SMTP Server that relays emails through AWS SES
 */
export class SmtpServer {
  private config: SmtpServerConfig
  private ses: SESClient
  private s3?: S3Client
  private server?: net.Server
  private tlsServer?: tls.Server
  private sessions: Map<string, SmtpSession> = new Map()
  private authFailures: Map<string, AuthFailureRecord> = new Map()
  private cachedTlsCredentials?: { key: Buffer; cert: Buffer }
  private readonly MAX_AUTH_FAILURE_TRACKED_IPS = 4096
  private readonly DUMMY_PASSWORD = Buffer.from('stacks-smtp-dummy-constant-time-secret-padding', 'utf-8')

  constructor(config: SmtpServerConfig) {
    this.config = {
      port: 587, // Submission port (STARTTLS)
      tlsPort: 465, // Implicit TLS
      host: '0.0.0.0',
      ...config,
    }
    this.ses = new SESClient(config.region || 'us-east-1')

    if (config.sentBucket) {
      this.s3 = new S3Client(config.region || 'us-east-1')
    }
  }

  /**
   * Start the SMTP server
   */
  async start(): Promise<void> {
    // Start STARTTLS SMTP server on port 587
    this.server = net.createServer((socket) => {
      this.handleConnection(socket, false)
    })

    this.server.listen(this.config.port, this.config.host, () => {
      console.log(`SMTP server listening on ${this.config.host}:${this.config.port} (STARTTLS)`)
    })

    // Start implicit TLS SMTP server on port 465 if certificates provided
    if (this.config.tls?.key && this.config.tls?.cert) {
      const creds = this.getTlsCredentials()
      const tlsOptions: tls.TlsOptions = {
        key: creds.key,
        cert: creds.cert,
      }

      this.tlsServer = tls.createServer(tlsOptions, (socket) => {
        this.handleConnection(socket, true)
      })

      this.tlsServer.listen(this.config.tlsPort, this.config.host, () => {
        console.log(`SMTP server listening on ${this.config.host}:${this.config.tlsPort} (TLS)`)
      })
    }
  }

  /**
   * Stop the SMTP server
   */
  async stop(): Promise<void> {
    if (this.server) {
      this.server.close()
    }

    if (this.tlsServer) {
      this.tlsServer.close()
    }

    for (const session of this.sessions.values()) {
      session.socket.destroy()
    }

    this.sessions.clear()
  }

  private readonly MAX_COMMAND_LINE_BYTES = 16 * 1024 // 16 KiB
  private readonly MAX_DATA_LINE_BYTES = 64 * 1024 // 64 KiB max single DATA line
  private readonly MAX_MESSAGE_BYTES = 26_214_400 // 25 MiB (matches advertised SIZE)
  private readonly DEFAULT_MAX_RECIPIENTS = 100
  private readonly DEFAULT_MAX_CONNECTIONS = 500
  private readonly DEFAULT_MAX_AUTH_FAILURES = 10
  private readonly DEFAULT_AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000
  private readonly DEFAULT_AUTH_BLOCK_MS = 15 * 60 * 1000

  private getTlsCredentials(): { key: Buffer; cert: Buffer } {
    if (!this.cachedTlsCredentials) {
      if (!this.config.tls?.key || !this.config.tls?.cert)
        throw new Error('TLS credentials not configured')

      this.cachedTlsCredentials = {
        key: fs.readFileSync(this.config.tls.key),
        cert: fs.readFileSync(this.config.tls.cert),
      }
    }
    return this.cachedTlsCredentials
  }

  private getClientIp(session: SmtpSession): string {
    return session.socket?.remoteAddress || 'unknown'
  }

  private isAuthRateLimited(ip: string): boolean {
    const rec = this.authFailures.get(ip)
    if (!rec) return false

    const now = Date.now()
    if (rec.blockedUntil > now) return true

    const windowMs = this.config.authFailureWindowMs ?? this.DEFAULT_AUTH_FAILURE_WINDOW_MS

    if (now - rec.windowStart > windowMs) {
      this.authFailures.delete(ip)
    }

    return false
  }

  private recordAuthFailure(ip: string): void {
    const now = Date.now()
    const windowMs = this.config.authFailureWindowMs ?? this.DEFAULT_AUTH_FAILURE_WINDOW_MS
    const maxFailures = this.config.maxAuthFailures ?? this.DEFAULT_MAX_AUTH_FAILURES
    const blockMs = this.config.authBlockMs ?? this.DEFAULT_AUTH_BLOCK_MS

    let rec = this.authFailures.get(ip)

    if (!rec || now - rec.windowStart > windowMs) {
      rec = { count: 1, windowStart: now, blockedUntil: 0 }
    }
    else {
      rec.count += 1
    }

    if (rec.count >= maxFailures) {
      rec.blockedUntil = now + blockMs
    }

    this.authFailures.delete(ip)
    this.authFailures.set(ip, rec)

    while (this.authFailures.size > this.MAX_AUTH_FAILURE_TRACKED_IPS) {
      const oldestKey = this.authFailures.keys().next().value
      if (oldestKey === undefined) break

      this.authFailures.delete(oldestKey)
    }
  }

  private clearAuthFailures(ip: string): void {
    this.authFailures.delete(ip)
  }

  private constantTimeEqualUtf8(expected: Buffer, actual: Buffer): boolean {
    const maxLen = Math.max(expected.length, actual.length, 1)

    if (expected.length === actual.length && expected.length > 0) {
      return crypto.timingSafeEqual(expected, actual)
    }

    const a = Buffer.alloc(maxLen)
    const b = Buffer.alloc(maxLen)
    a.set(expected)
    b.set(actual)
    crypto.timingSafeEqual(a, b)
    return expected.length === 0 && actual.length === 0
  }

  /**
   * Handle a new connection
   */
  private handleConnection(socket: net.Socket, secure: boolean): void {
    const maxConnections = this.config.maxConnections ?? this.DEFAULT_MAX_CONNECTIONS

    if (this.sessions.size >= maxConnections) {
      if (!socket.destroyed) {
        socket.write('421 Too many connections\r\n')
        socket.end()
      }

      return
    }

    const sessionId = crypto.randomUUID()
    const session: SmtpSession = {
      id: sessionId,
      socket,
      secure,
      state: 'greeting',
      authenticated: false,
      rcptTo: [],
      dataChunks: [],
      dataBytes: 0,
      buffer: '',
      tlsUpgraded: secure,
    }

    this.sessions.set(sessionId, session)
    console.log(`SMTP connection from ${socket.remoteAddress} (session: ${sessionId.slice(0, 8)})`)

    // Send greeting
    this.send(session, `220 ${this.config.domain} ESMTP Mail Server`)
    session.state = 'ready'

    this.attachSocketListeners(session, socket)
  }

  private attachSocketListeners(session: SmtpSession, socket: net.Socket): void {
    socket.setTimeout(5 * 60 * 1000)
    socket.on('timeout', () => {
      if (session.socket === socket) {
        this.send(session, '421 Connection timed out')
        socket.end()
      }
    })

    const decoder = new StringDecoder('utf8')
    socket.on('data', (data) => {
      const text = typeof data === 'string' ? data : decoder.write(data)
      // Apply backpressure while processing incoming chunks asynchronously
      socket.pause()
      session.processing = (session.processing ?? Promise.resolve())
        .then(() => this.handleSocketData(session, socket, text))
        .catch((err) => {
          console.error(`SMTP session ${session.id.slice(0, 8)} processing error:`, err)
          if (session.socket === socket && !socket.destroyed)
            this.send(session, '451 Internal server error')
        })
        .finally(() => {
          if (session.socket === socket && !socket.destroyed)
            socket.resume()
        })
    })

    socket.on('close', () => {
      if (session.socket === socket) {
        console.log(`SMTP session ${session.id.slice(0, 8)} closed`)
        this.sessions.delete(session.id)
      }
    })

    socket.on('error', (err) => {
      console.error(`SMTP session ${session.id.slice(0, 8)} error:`, err.message)
      if (session.socket === socket)
        this.sessions.delete(session.id)
    })
  }

  /**
   * Process incoming socket chunks serially with bounded line/buffer caps in every state.
   */
  private async handleSocketData(session: SmtpSession, socket: net.Socket, chunk: string): Promise<void> {
    if (session.socket !== socket || socket.destroyed)
      return

    session.buffer += chunk

    // Process complete lines while enforcing per-state line length caps and RFC 5321 CRLF framing
    while (true) {
      const maxLineBytes = session.state === 'data' ? this.MAX_DATA_LINE_BYTES : this.MAX_COMMAND_LINE_BYTES
      const lineEnd = session.buffer.indexOf('\r\n')

      if (lineEnd === -1) {
        // Reject bare LF or bare CR (not at the very end of the buffer where '\n' may arrive in the next chunk)
        if (this.hasBareCrOrLfIncomplete(session.buffer)) {
          this.send(session, session.state === 'data' ? '554 5.5.0 Bare CR or LF not allowed' : '500 Bare CR or LF not allowed')
          socket.destroy()
          return
        }

        if (Buffer.byteLength(session.buffer, 'utf8') > maxLineBytes) {
          this.send(session, session.state === 'data' ? '500 Line too long' : '500 Command line too long')
          socket.destroy()
        }

        return
      }

      const line = session.buffer.slice(0, lineEnd)

      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
        this.send(session, session.state === 'data' ? '500 Line too long' : '500 Command line too long')
        socket.destroy()
        return
      }

      // Reject bare CR or bare LF inside a line (prevents SMTP smuggling via \n.\n / \r.\r)
      if (line.includes('\r') || line.includes('\n')) {
        this.send(session, session.state === 'data' ? '554 5.5.0 Bare CR or LF not allowed' : '500 Bare CR or LF not allowed')
        socket.destroy()
        return
      }

      session.buffer = session.buffer.slice(lineEnd + 2)

      if (session.state === 'data') {
        await this.handleDataLine(session, line)
      }
      else if (session.state === 'auth_plain') {
        session.state = 'ready'
        await this.handleAuthPlain(session, line.trim())
      }
      else if (session.state === 'auth_login_user') {
        session.authUsername = Buffer.from(line.trim(), 'base64').toString('utf-8')
        session.state = 'auth_login_pass'
        this.send(session, '334 UGFzc3dvcmQ6') // "Password:" in base64
      }
      else if (session.state === 'auth_login_pass') {
        const username = session.authUsername ?? ''
        session.authUsername = undefined
        session.state = 'ready'
        const password = Buffer.from(line.trim(), 'base64').toString('utf-8')
        await this.authenticateUser(session, username, password)
      }
      else {
        await this.handleCommand(session, line)
      }

      // Stop processing pipelined plaintext lines after STARTTLS upgrade or socket close
      if (session.socket !== socket || socket.destroyed)
        return
    }
  }

  /**
   * Detect bare CR or LF in an incomplete buffer (no '\r\n' present yet).
   * A single trailing '\r' is allowed because '\n' may arrive in the next TCP chunk.
   */
  private hasBareCrOrLfIncomplete(buf: string): boolean {
    if (buf.includes('\n')) return true

    const crIdx = buf.indexOf('\r')
    return crIdx !== -1 && crIdx < buf.length - 1
  }

  /**
   * Send a response to the client
   */
  private send(session: SmtpSession, message: string): void {
    if (!session.socket || session.socket.destroyed || !session.socket.writable)
      return

    try {
      session.socket.write(`${message}\r\n`)
    }
    catch {
      // Ignore write errors on closing sockets
    }
  }

  /**
   * Handle an SMTP command
   */
  private async handleCommand(session: SmtpSession, line: string): Promise<void> {
    const trimmedLine = line.trim()
    if (!trimmedLine) return

    const command = trimmedLine.split(' ')[0]?.toUpperCase()
    if (!command) return

    const args = trimmedLine.slice(command.length).trim()

    console.log(`SMTP CMD [${session.username || 'anon'}]: ${command} ${command === 'AUTH' ? '[REDACTED]' : args}`)

    switch (command) {
      case 'EHLO':
      case 'HELO':
        await this.handleEhlo(session, args)
        break

      case 'STARTTLS':
        await this.handleStartTls(session)
        break

      case 'AUTH':
        await this.handleAuth(session, args)
        break

      case 'MAIL':
        await this.handleMailFrom(session, args)
        break

      case 'RCPT':
        await this.handleRcptTo(session, args)
        break

      case 'DATA':
        await this.handleData(session)
        break

      case 'RSET':
        this.resetSession(session)
        this.send(session, '250 OK')
        break

      case 'NOOP':
        this.send(session, '250 OK')
        break

      case 'QUIT':
        this.send(session, `221 ${this.config.domain} closing connection`)
        session.socket.end()
        break

      default:
        this.send(session, '500 Unrecognized command')
    }
  }

  /**
   * Handle EHLO/HELO command
   */
  private async handleEhlo(session: SmtpSession, clientDomain: string): Promise<void> {
    // Sanitize clientDomain to prevent response/header injection via control chars or CR/LF
    const safeClientDomain = clientDomain.replace(/[\u0000-\u001F\u007F]+/g, '').trim().slice(0, 255) || 'client'
    const capabilities = [
      `250-${this.config.domain} Hello ${safeClientDomain}`,
      '250-SIZE 26214400', // 25MB max
      '250-8BITMIME',
      '250-PIPELINING',
    ]

    // Only advertise STARTTLS if not already secure and certs are available
    if (!session.secure && this.config.tls?.key) {
      capabilities.push('250-STARTTLS')
    }

    // Only advertise AUTH once TLS is active (or when insecure auth is explicitly enabled)
    if (session.secure || this.config.allowInsecureAuth) {
      capabilities.push('250-AUTH PLAIN LOGIN')
    }

    capabilities.push('250 OK')

    for (const cap of capabilities) {
      this.send(session, cap)
    }
  }

  /**
   * Handle STARTTLS command
   */
  private async handleStartTls(session: SmtpSession): Promise<void> {
    if (session.secure || session.tlsUpgraded) {
      this.send(session, '503 TLS already active')
      return
    }

    if (!this.config.tls?.key || !this.config.tls?.cert) {
      this.send(session, '454 TLS not available')
      return
    }

    let creds: { key: Buffer; cert: Buffer }

    try {
      creds = this.getTlsCredentials()
    }
    catch {
      this.send(session, '454 TLS not available')
      return
    }

    this.send(session, '220 Ready to start TLS')

    // Clear pre-STARTTLS buffer and detach plaintext listeners before upgrading
    session.buffer = ''
    const rawSocket = session.socket
    rawSocket.removeAllListeners('data')
    rawSocket.removeAllListeners('close')
    rawSocket.removeAllListeners('error')
    rawSocket.removeAllListeners('timeout')

    const tlsOptions = {
      key: creds.key,
      cert: creds.cert,
      isServer: true,
    }

    // Upgrade the connection to TLS; mark `session.secure = true` ONLY once the
    // TLS handshake actually completes (`secure` event).
    // Resume rawSocket because the plaintext `data` handler paused it for backpressure,
    // and `.finally()` will not resume it once `session.socket` switches to `tlsSocket`.
    rawSocket.resume()
    const tlsSocket = new tls.TLSSocket(rawSocket, tlsOptions)

    // Replace the socket in the session and attach listeners to the TLS socket
    session.socket = tlsSocket
    session.tlsUpgraded = true
    tlsSocket.once('secure', () => {
      session.secure = true
    })
    tlsSocket.once('error', () => {
      session.secure = false
    })
    this.attachSocketListeners(session, tlsSocket)

    // Reset full session & auth state after STARTTLS (RFC 3207 §4.2)
    session.authenticated = false
    session.authUsername = undefined
    session.username = undefined
    session.email = undefined
    this.resetSession(session)
  }

  /**
   * Handle AUTH command
   */
  private async handleAuth(session: SmtpSession, args: string): Promise<void> {
    if (!session.secure && !this.config.allowInsecureAuth) {
      this.send(session, '530 Must issue a STARTTLS command first')
      return
    }

    const parts = args.trim().split(/\s+/)
    const mechanism = parts[0]?.toUpperCase()

    if (!mechanism) {
      this.send(session, '504 Authentication mechanism required')
      return
    }

    if (mechanism === 'PLAIN') {
      // AUTH PLAIN [base64-credentials]
      if (parts[1]) {
        await this.handleAuthPlain(session, parts[1])
      }
      else {
        this.send(session, '334 ')
        // Client will send base64 credentials in next line
        session.state = 'auth_plain'
      }
    }
    else if (mechanism === 'LOGIN') {
      // AUTH LOGIN - multi-step handled cleanly via session state machine
      session.authUsername = undefined
      session.state = 'auth_login_user'
      this.send(session, '334 VXNlcm5hbWU6') // "Username:" in base64
    }
    else {
      this.send(session, '504 Unrecognized authentication mechanism')
    }
  }

  /**
   * Handle AUTH PLAIN credentials
   */
  private async handleAuthPlain(session: SmtpSession, credentials: string): Promise<void> {
    try {
      // AUTH PLAIN credentials are: \0username\0password in base64
      const decoded = Buffer.from(credentials, 'base64').toString('utf-8')
      const parts = decoded.split('\0')

      // Format can be: \0username\0password, authzid\0authcid\0password, or legacy username\0password
      if (parts.length < 2 || parts.length > 3)
        throw new Error('Malformed AUTH PLAIN credentials')

      const username = parts.length === 3 ? parts[1] : parts[0]
      const password = parts.length === 3 ? parts[2] : parts[1]
      if (!username || password === undefined) throw new Error('Malformed AUTH PLAIN credentials')

      await this.authenticateUser(session, username, password)
    } catch (err) {
      this.send(session, '535 Authentication failed')
    }
  }

  /**
   * Authenticate a user
   */
  private async authenticateUser(session: SmtpSession, username: string, password: string): Promise<void> {
    const clientIp = this.getClientIp(session)

    if (this.isAuthRateLimited(clientIp)) {
      this.send(session, '454 4.7.0 Too many authentication failures; try again later')
      return
    }

    if (this.config.authenticate) {
      const authRes = await this.config.authenticate(username, password, clientIp).catch(() => ({ ok: false } as SmtpAuthResult))

      if (authRes.ok) {
        this.clearAuthFailures(clientIp)
        session.authenticated = true
        session.username = username
        session.email = authRes.email
        session.allowAnyFromDomain = Boolean(authRes.allowAnyFromDomain)
        session.authMetadata = authRes.metadata
        this.send(session, '235 Authentication successful')
        return
      }

      this.recordAuthFailure(clientIp)
      this.send(session, '535 Authentication failed')
      return
    }

    // Strip domain from username if present, but validate it matches this.config.domain
    let cleanUsername = username
    let domainValid = true

    if (username.includes('@')) {
      const atIdx = username.indexOf('@')
      const local = username.slice(0, atIdx)
      const domain = username.slice(atIdx + 1)

      if (!local || domain.toLowerCase() !== this.config.domain.toLowerCase()) {
        domainValid = false
      }
      else {
        cleanUsername = local
      }
    }

    const user = domainValid && Object.hasOwn(this.config.users, cleanUsername)
      ? this.config.users[cleanUsername]
      : undefined

    // Always perform a constant-time comparison even when the user does not exist to prevent timing enumeration
    const expectedBuf = user ? Buffer.from(user.password, 'utf-8') : this.DUMMY_PASSWORD
    const actualBuf = Buffer.from(password, 'utf-8')
    const equal = this.constantTimeEqualUtf8(expectedBuf, actualBuf)
    const passwordsMatch = Boolean(user && domainValid && equal)

    if (user && passwordsMatch) {
      this.clearAuthFailures(clientIp)
      session.authenticated = true
      session.username = cleanUsername
      session.email = user.email
      this.send(session, '235 Authentication successful')
      console.log(`SMTP AUTH success: ${cleanUsername}`)
    }
    else {
      this.recordAuthFailure(clientIp)
      this.send(session, '535 Authentication failed')
      console.log(`SMTP AUTH failed: ${username}`)
    }
  }

  /**
   * Handle MAIL FROM command
   */
  private async handleMailFrom(session: SmtpSession, args: string): Promise<void> {
    if (!session.authenticated) {
      this.send(session, '530 Authentication required')
      return
    }

    // Parse: FROM:<address>
    const match = args.match(/FROM:\s*<([^>]*)>/i)

    if (!match) {
      this.send(session, '501 Syntax error in MAIL FROM')
      return
    }

    const fromAddress = match[1]

    if (!fromAddress) {
      this.send(session, '501 Syntax error in MAIL FROM')
      return
    }

    // Verify the sender matches the authenticated user's mailbox and configured domain
    if (!session.allowAnyFromDomain) {
      if (!fromAddress.toLowerCase().endsWith(`@${this.config.domain.toLowerCase()}`)) {
        this.send(session, `553 Sender address must be from @${this.config.domain}`)
        return
      }

      if (session.email && fromAddress.toLowerCase() !== session.email.toLowerCase()) {
        this.send(session, '553 Sender address does not match authenticated user')
        return
      }
    }

    session.mailFrom = fromAddress
    session.state = 'mail'
    this.send(session, '250 OK')
  }

  /**
   * Handle RCPT TO command
   */
  private async handleRcptTo(session: SmtpSession, args: string): Promise<void> {
    if (!session.authenticated) {
      this.send(session, '530 Authentication required')
      return
    }

    if (!session.mailFrom) {
      this.send(session, '503 MAIL FROM required first')
      return
    }

    // Parse: TO:<address>
    const match = args.match(/TO:\s*<([^>]*)>/i)

    if (!match) {
      this.send(session, '501 Syntax error in RCPT TO')
      return
    }

    const recipient = match[1]?.trim()

    if (!recipient || !this.isValidRecipientAddress(recipient)) {
      this.send(session, '501 Syntax error in RCPT TO')
      return
    }

    const maxRecipients = this.config.maxRecipients ?? this.DEFAULT_MAX_RECIPIENTS

    if (session.rcptTo.length >= maxRecipients) {
      this.send(session, '452 Too many recipients')
      return
    }

    session.rcptTo.push(recipient)
    session.state = 'rcpt'
    this.send(session, '250 OK')
  }

  private isValidRecipientAddress(address: string): boolean {
    if (address.length === 0 || address.length > 254) return false
    if (/[\s\u0000-\u001F\u007F<>,"\\]/.test(address)) return false

    const atIdx = address.indexOf('@')
    if (atIdx <= 0 || atIdx !== address.lastIndexOf('@')) return false

    const local = address.slice(0, atIdx)
    const domain = address.slice(atIdx + 1)
    if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
    if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false

    return /^(?=.{1,253}$)(?:(?!-)[A-Za-z0-9-]{1,63}(?<!-)\.)+(?:[A-Za-z]{2,}|xn--[A-Za-z0-9-]{2,59}(?<!-))$/i.test(domain)
  }

  /**
   * Handle DATA command
   */
  private async handleData(session: SmtpSession): Promise<void> {
    if (!session.authenticated) {
      this.send(session, '530 Authentication required')
      return
    }

    if (session.rcptTo.length === 0) {
      this.send(session, '503 RCPT TO required first')
      return
    }

    session.state = 'data'
    session.dataChunks = []
    session.dataBytes = 0
    session.dataOverflow = false
    this.send(session, '354 Start mail input; end with <CRLF>.<CRLF>')
  }

  /**
   * Handle a line during DATA phase
   */
  private async handleDataLine(session: SmtpSession, line: string): Promise<void> {
    if (line === '.') {
      if (session.dataOverflow) {
        this.send(session, '552 Message size exceeds fixed maximum message size')
        this.resetSession(session)
        return
      }

      // End of data
      await this.sendEmail(session)
    }
    else if (session.dataOverflow) {
      // Discard remaining body lines until terminating '.' so body lines are never executed as SMTP commands
      return
    }
    else {
      // Handle dot-stuffing (lines starting with . have the dot removed)
      const actualLine = line.startsWith('.') ? line.slice(1) : line
      const lineBytes = Buffer.byteLength(actualLine, 'utf8') + 2

      if (session.dataBytes + lineBytes > this.MAX_MESSAGE_BYTES) {
        session.dataOverflow = true
        session.dataChunks = []
        session.dataBytes = 0
        return
      }

      session.dataBytes += lineBytes
      session.dataChunks ??= []
      session.dataChunks.push(`${actualLine}\r\n`)
    }
  }

  /**
   * Extract email addresses from an RFC 5322 header value (stripping quoted display names and comments).
   */
  private extractHeaderAddresses(headerValue: string): string[] {
    // Strip parenthesized comments and quoted strings so spoofed addresses inside display names are ignored
    const stripped = headerValue
      .replace(/\([^)]*\)/g, ' ')
      .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    const addresses: string[] = []
    const parts = stripped.split(',')

    for (const part of parts) {
      const trimmed = part.trim()
      if (!trimmed) continue

      const angle = trimmed.match(/<([^<>]+)>/)
      const candidate = (angle ? angle[1] : trimmed)?.trim() ?? ''
      if (candidate)
        addresses.push(candidate.toLowerCase())
    }

    return addresses
  }

  /**
   * Enforce that RFC 5322 From/Sender headers match the authenticated mailbox before SES relay.
   */
  private validateMessageSenderHeaders(rawEmail: string, authorizedEmail: string): { ok: true } | { ok: false, reason: string } {
    const expected = authorizedEmail.trim().toLowerCase()
    const sepIdx = rawEmail.search(/\r\n\r\n|\n\n/)
    const headerBlock = sepIdx === -1 ? rawEmail : rawEmail.slice(0, sepIdx)
    const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ')
    const lines = unfolded.split(/\r?\n/)

    const fromHeaders: string[] = []
    const senderHeaders: string[] = []
    for (const line of lines) {
      const colonIdx = line.indexOf(':')
      if (colonIdx <= 0) continue

      const name = line.slice(0, colonIdx).trim().toLowerCase()
      const value = line.slice(colonIdx + 1).trim()
      if (name === 'from') fromHeaders.push(value)
      else if (name === 'sender') senderHeaders.push(value)
    }

    if (fromHeaders.length === 0)
      return { ok: false, reason: 'Missing From header' }
    if (fromHeaders.length > 1)
      return { ok: false, reason: 'Multiple From headers are not allowed' }

    const fromAddrs = this.extractHeaderAddresses(fromHeaders[0]!)
    if (fromAddrs.length !== 1 || fromAddrs[0] !== expected)
      return { ok: false, reason: 'From header does not match authenticated user' }

    if (senderHeaders.length > 1)
      return { ok: false, reason: 'Multiple Sender headers are not allowed' }
    if (senderHeaders.length === 1) {
      const senderAddrs = this.extractHeaderAddresses(senderHeaders[0]!)
      if (senderAddrs.length !== 1 || senderAddrs[0] !== expected)
        return { ok: false, reason: 'Sender header does not match authenticated user' }
    }

    return { ok: true }
  }

  /**
   * Send the email via SES
   */
  private async sendEmail(session: SmtpSession): Promise<void> {
    try {
      const rawEmail = (session.dataChunks ?? []).join('')

      if (this.config.onMessage) {
        const res = await this.config.onMessage({
          mailFrom: session.mailFrom!,
          rcptTo: [...session.rcptTo],
          rawEmail,
          username: session.username,
          email: session.email,
          metadata: session.authMetadata,
        })

        if (res.accepted) {
          this.send(session, `250 OK Message accepted, ID: ${res.messageId || 'queued'}`)
        }
        else {
          this.send(session, `550 5.7.1 ${res.error || 'Message rejected'}`)
        }

        this.resetSession(session)
        return
      }

      const authorizedEmail = session.email || session.mailFrom || ''
      const headerCheck = this.validateMessageSenderHeaders(rawEmail, authorizedEmail)

      if (!headerCheck.ok) {
        this.send(session, `550 5.7.1 ${headerCheck.reason}`)
        this.resetSession(session)
        return
      }

      // Send via SES using SendRawEmail
      const result = await this.ses.sendRawEmail({
        source: session.mailFrom!,
        destinations: session.rcptTo,
        rawMessage: rawEmail,
      })

      console.log(`SMTP: Email sent via SES, MessageId: ${result.MessageId}`)

      // Store in Sent folder if S3 is configured (non-blocking, don't fail if this errors)
      if (this.s3 && this.config.sentBucket) {
        try {
          const defaultPrefix = session.email
            ? `users/${encodeURIComponent(session.email.toLowerCase())}/sent/`
            : 'sent/'
          const sentPrefix = this.config.sentPrefix
            ? (this.config.sentPrefix.endsWith('/') ? this.config.sentPrefix : `${this.config.sentPrefix}/`)
            : defaultPrefix
          const sentKey = `${sentPrefix}${Date.now()}-${result.MessageId}`
          await this.s3.putObject({
            bucket: this.config.sentBucket,
            key: sentKey,
            body: rawEmail,
            contentType: 'message/rfc822',
          })
          console.log(`SMTP: Email stored in S3: ${sentKey}`)
        } catch (s3Err: unknown) {
          // Log but don't fail - the email was already sent successfully
          const message = s3Err instanceof Error ? s3Err.message : String(s3Err)
          console.error(`SMTP: Failed to store sent email in S3 (email was sent successfully):`, message)
        }
      }

      this.send(session, `250 OK Message accepted, ID: ${result.MessageId}`)

      // Reset for next message
      this.resetSession(session)
    }
    catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('SMTP: Failed to send email:', message)
      this.send(session, '451 Temporary failure sending message')
      this.resetSession(session)
    }
  }

  /**
   * Reset session state for next message
   */
  private resetSession(session: SmtpSession): void {
    session.state = 'ready'
    session.mailFrom = undefined
    session.rcptTo = []
    session.dataChunks = []
    session.dataBytes = 0
    session.dataOverflow = false
  }
}

/**
 * Start an SMTP server with the given configuration
 */
export async function startSmtpServer(config: SmtpServerConfig): Promise<SmtpServer> {
  const server = new SmtpServer(config)
  await server.start()
  return server
}
