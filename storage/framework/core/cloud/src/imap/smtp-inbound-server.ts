import * as net from 'node:net'
import * as tls from 'node:tls'

/**
 * Inbound MX SMTP Receiver (`SmtpInboundServer`) for port 25 / 2526.
 * Accepts unauthenticated inbound mail for verified domains / hosted agent
 * inboxes, enforces per-message size caps, checks recipients via `onRcpt`,
 * and delivers raw RFC 5322 payloads to `onMessage`.
 */

export interface SmtpInboundServerConfig {
  port?: number
  host?: string
  bannerHost?: string
  maxMessageBytes?: number
  maxRecipients?: number
  tls?: { key: Buffer | string, cert: Buffer | string }
  onRcpt: (recipient: string, mailFrom: string, clientIp: string) => Promise<{ ok: boolean, reason?: string }>
  onMessage: (msg: { mailFrom: string, rcptTo: string[], rawEmail: string, clientIp: string }) => Promise<{ ok: boolean, id?: string, reason?: string }>
}

export class SmtpInboundServer {
  private server?: net.Server
  private readonly cfg: Required<Pick<SmtpInboundServerConfig, 'port' | 'host' | 'bannerHost' | 'maxMessageBytes' | 'maxRecipients'>> & SmtpInboundServerConfig

  constructor(config: SmtpInboundServerConfig) {
    this.cfg = {
      port: 2526,
      host: '0.0.0.0',
      bannerHost: 'inbound.commshq.org',
      maxMessageBytes: 25 * 1024 * 1024,
      maxRecipients: 50,
      ...config,
    }
  }

  async start(): Promise<void> {
    this.server = net.createServer(socket => this.handleSocket(socket))
    await new Promise<void>((resolve) => {
      this.server!.listen(this.cfg.port, this.cfg.host, () => resolve())
    })
  }

  async stop(): Promise<void> {
    if (!this.server) return

    await new Promise<void>(resolve => this.server!.close(() => resolve()))
    this.server = undefined
  }

  private handleSocket(initialSocket: net.Socket): void {
    let socket: net.Socket = initialSocket
    const clientIp = socket.remoteAddress || '127.0.0.1'
    let buffer = ''
    let inData = false
    let dataBytes = 0
    let dataOverflow = false
    const dataLines: string[] = []
    let mailFrom = ''
    let rcptTo: string[] = []
    let secure = false

    const write = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`)
    }

    const reset = () => {
      inData = false
      dataBytes = 0
      dataOverflow = false
      dataLines.length = 0
      mailFrom = ''
      rcptTo = []
    }

    const onLine = async (line: string) => {
      if (inData) {
        if (line === '.') {
          inData = false

          if (dataOverflow) {
            write('552 5.3.4 Message size exceeds fixed maximum message size')
            reset()
            return
          }

          const res = await this.cfg.onMessage({ mailFrom, rcptTo: [...rcptTo], rawEmail: dataLines.join('\r\n'), clientIp }).catch((err): { ok: boolean, id?: string, reason?: string } => ({ ok: false, reason: (err as Error).message }))
          write(res.ok ? `250 2.0.0 OK queued ${res.id ?? ''}`.trim() : `550 5.7.1 ${res.reason || 'Rejected'}`)
          reset()
          return
        }

        const unstuffed = line.startsWith('..') ? line.slice(1) : line
        dataBytes += Buffer.byteLength(unstuffed, 'utf8') + 2

        if (dataBytes > this.cfg.maxMessageBytes) {
          dataOverflow = true
          dataLines.length = 0
        }
        else if (!dataOverflow) {
          dataLines.push(unstuffed)
        }

        return
      }

      const upper = line.toUpperCase()

      if (upper.startsWith('EHLO')) {
        write(`250-${this.cfg.bannerHost}`)
        write(`250-SIZE ${this.cfg.maxMessageBytes}`)
        if (!secure && this.cfg.tls) write('250-STARTTLS')
        write('250 8BITMIME')
      }
      else if (upper.startsWith('HELO')) {
        write(`250 ${this.cfg.bannerHost}`)
      }
      else if (upper === 'STARTTLS' && this.cfg.tls && !secure) {
        write('220 2.0.0 Ready to start TLS')
        socket.removeAllListeners('data')
        const tlsSock = new tls.TLSSocket(socket, { isServer: true, key: this.cfg.tls.key, cert: this.cfg.tls.cert })
        socket = tlsSock
        secure = true
        attach(tlsSock)
      }
      else if (upper.startsWith('MAIL FROM:')) {
        const m = /<([^>]*)>/.exec(line)
        mailFrom = (m?.[1] ?? line.slice(10)).trim()
        rcptTo = []
        write('250 2.1.0 OK')
      }
      else if (upper.startsWith('RCPT TO:')) {
        if (rcptTo.length >= this.cfg.maxRecipients) { write('452 4.5.3 Too many recipients'); return }
        const m = /<([^>]+)>/.exec(line)
        const addr = (m?.[1] ?? line.slice(8)).trim().toLowerCase()
        const check = await this.cfg.onRcpt(addr, mailFrom, clientIp).catch(() => ({ ok: false, reason: 'Recipient lookup failed' }))
        if (!check.ok) { write(`550 5.1.1 ${check.reason || 'User unknown'}`); return }
        rcptTo.push(addr)
        write('250 2.1.5 OK')
      }
      else if (upper === 'DATA') {
        if (rcptTo.length === 0) { write('503 5.5.1 Need RCPT command'); return }
        inData = true
        write('354 Start mail input; end with <CRLF>.<CRLF>')
      }
      else if (upper === 'RSET') {
        reset()
        write('250 2.0.0 OK')
      }
      else if (upper === 'NOOP') {
        write('250 2.0.0 OK')
      }
      else if (upper === 'QUIT') {
        write('221 2.0.0 Bye')
        socket.end()
      }
      else {
        write('500 5.5.1 Command unrecognized')
      }
    }

    const attach = (s: net.Socket) => {
      let queue = Promise.resolve()
      s.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''

        for (const l of lines) {
          queue = queue.then(() => onLine(l))
        }
      })
      s.on('error', () => { /* ignore client resets */ })
    }

    write(`220 ${this.cfg.bannerHost} ESMTP Stacks Inbound`)
    attach(socket)
  }
}

export async function startSmtpInboundServer(config: SmtpInboundServerConfig): Promise<SmtpInboundServer> {
  const srv = new SmtpInboundServer(config)
  await srv.start()
  return srv
}
