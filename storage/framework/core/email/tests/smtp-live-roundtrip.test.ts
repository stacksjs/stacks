import { afterEach, describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import * as net from 'node:net'
import { config } from '@stacksjs/config'
import { SMTPDriver } from '../src/drivers/smtp'

interface CapturedTransaction {
  ehlo?: string
  authUser?: string
  authPass?: string
  mailFrom?: string
  rcptTo: string[]
  data: string
}

function startSmtpHarness(options: { rejectRcpt?: boolean } = {}) {
  const captured: CapturedTransaction[] = []
  let activeServer: net.Server | null = null

  const ready = new Promise<{ port: number, close: () => Promise<void> }>((resolve, reject) => {
    const server = net.createServer((socket) => {
      const tx: CapturedTransaction = { rcptTo: [], data: '' }
      let inData = false
      let authStep: 'none' | 'user' | 'pass' = 'none'
      let buf = ''

      socket.write('220 stacks-test-smtp.local ESMTP Ready\r\n')

      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')

        if (inData) {
          const endIdx = buf.indexOf('\r\n.\r\n')
          if (endIdx !== -1) {
            tx.data += buf.slice(0, endIdx)
            buf = buf.slice(endIdx + 5)
            inData = false
            captured.push({ ...tx, rcptTo: [...tx.rcptTo] })
            socket.write('250 2.0.0 OK queued\r\n')
          }
          return
        }

        let crlf: number
        while ((crlf = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, crlf)
          buf = buf.slice(crlf + 2)
          const upper = line.toUpperCase()

          if (authStep === 'user') {
            tx.authUser = Buffer.from(line.trim(), 'base64').toString('utf8')
            authStep = 'pass'
            socket.write('334 UGFzc3dvcmQ6\r\n')
          }
          else if (authStep === 'pass') {
            tx.authPass = Buffer.from(line.trim(), 'base64').toString('utf8')
            authStep = 'none'
            socket.write('235 2.7.0 Authentication successful\r\n')
          }
          else if (upper.startsWith('EHLO ') || upper.startsWith('HELO ')) {
            tx.ehlo = line
            socket.write('250-stacks-test-smtp.local\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10485760\r\n')
          }
          else if (upper === 'AUTH LOGIN') {
            authStep = 'user'
            socket.write('334 VXNlcm5hbWU6\r\n')
          }
          else if (upper.startsWith('AUTH PLAIN ')) {
            const parts = Buffer.from(line.slice(11).trim(), 'base64').toString('utf8').split('\0')
            tx.authUser = parts[1]
            tx.authPass = parts[2]
            socket.write('235 2.7.0 Authentication successful\r\n')
          }
          else if (upper.startsWith('MAIL FROM:')) {
            tx.mailFrom = line.slice(10).trim()
            socket.write('250 2.1.0 Sender OK\r\n')
          }
          else if (upper.startsWith('RCPT TO:')) {
            if (options.rejectRcpt) {
              socket.write('550 5.1.1 User unknown\r\n')
            }
            else {
              tx.rcptTo.push(line.slice(8).trim())
              socket.write('250 2.1.5 Recipient OK\r\n')
            }
          }
          else if (upper === 'DATA') {
            inData = true
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
            if (buf.length > 0) {
              const endIdx = buf.indexOf('\r\n.\r\n')
              if (endIdx !== -1) {
                tx.data += buf.slice(0, endIdx)
                buf = buf.slice(endIdx + 5)
                inData = false
                captured.push({ ...tx, rcptTo: [...tx.rcptTo] })
                socket.write('250 2.0.0 OK queued\r\n')
              }
            }
            break
          }
          else if (upper === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n')
            socket.end()
            break
          }
          else {
            socket.write('250 OK\r\n')
          }
        }
      })
    })

    activeServer = server
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve({
        port: addr.port,
        close: () => new Promise<void>(res => server.close(() => res())),
      })
    })
  })

  return {
    ready,
    captured,
    forceClose: async () => {
      if (activeServer)
        await new Promise<void>(res => activeServer!.close(() => res()))
    },
  }
}

describe('SMTP wire-level round trip', () => {
  const originalSmtp = config.services?.smtp ? { ...config.services.smtp } : undefined

  afterEach(() => {
    if (config.services)
      config.services.smtp = originalSmtp as any
  })

  it('completes a real TCP EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA, QUIT exchange', async () => {
    const harness = startSmtpHarness()
    const { port, close } = await harness.ready
    try {
      config.services = {
        ...config.services,
        smtp: {
          host: '127.0.0.1',
          port,
          username: 'mailer@example.test',
          password: 'test-smtp-password',
          encryption: null,
        },
      } as any

      const driver = new SMTPDriver()
      const result = await driver.send({
        from: { name: 'Stacks Beta', address: 'noreply@example.test' },
        to: [{ name: 'Reader, Ada', address: 'recipient@example.test' }],
        cc: [{ name: 'Copy', address: 'copy@example.test' }],
        replyTo: { name: 'Support', address: 'reply@example.test' },
        subject: 'Beta SMTP Round Trip',
        html: '<p>Hello from Stacks</p>',
        text: 'Hello from Stacks\n.leading dot line',
      })

      expect(result.success).toBe(true)
      expect(harness.captured).toHaveLength(1)
      const tx = harness.captured[0]!
      expect(tx.authUser).toBe('mailer@example.test')
      expect(tx.authPass).toBe('test-smtp-password')
      expect(tx.mailFrom).toBe('<noreply@example.test>')
      expect(tx.rcptTo).toEqual(['<recipient@example.test>', '<copy@example.test>'])
      expect(tx.data).toContain('To: "Reader, Ada" <recipient@example.test>')
      expect(tx.data).toContain('Cc: Copy <copy@example.test>')
      expect(tx.data).toContain('Reply-To: Support <reply@example.test>')
      expect(tx.data).toContain('Subject: Beta SMTP Round Trip')
      expect(tx.data).toContain('Hello from Stacks')
    }
    finally {
      await close()
    }
  })

  it('surfaces 550 recipient rejection as a failed delivery result', async () => {
    const harness = startSmtpHarness({ rejectRcpt: true })
    const { port, close } = await harness.ready
    try {
      config.services = {
        ...config.services,
        smtp: {
          host: '127.0.0.1',
          port,
          username: '',
          password: '',
          encryption: null,
        },
      } as any

      const driver = new SMTPDriver()
      const result = await driver.send({
        from: { name: 'Stacks Beta', address: 'noreply@example.test' },
        to: 'bounce@example.test',
        subject: 'Should bounce',
        text: 'Body',
      })

      expect(result.success).toBe(false)
      expect(result.error ?? result.message ?? '').toContain('550')
    }
    finally {
      await close()
    }
  })
})
