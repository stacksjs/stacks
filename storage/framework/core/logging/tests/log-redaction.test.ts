/**
 * What reaches a log (stacksjs/stacks#3612).
 *
 * A secret handed to the logger, at any depth, is `[REDACTED]` before anything
 * is written or sent: on the console, in the log file, at every transport and
 * every channel. The keys are the framework's own (passwords, tokens, secrets,
 * authorization, cookies, API keys, one-time codes and the like), the ones
 * `config/logging.ts` adds, and every attribute a model declares
 * `encrypted: true`. Message strings are scrubbed on every method too:
 * `success`, `warning` and `warn` used to write theirs to the console and the
 * file as given, while transports received them scrubbed.
 *
 * In a child process, because the console and the file are what is under
 * test. It runs from a temp directory with a package.json, so the log file is
 * written there and nowhere else, with no env file and a bare environment, so
 * nothing the developer's shell or `.env` configures (a log service key) can
 * ship these lines anywhere.
 */

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { addScrubFields, clearScrubFields, isSensitiveKey, readScrubSettings, scrubValue } from '../src'

const SRC = new URL('../src/index.ts', import.meta.url).pathname
const VIEW_CONTEXT = new URL('../../server/src/view-context.ts', import.meta.url).pathname
const PROXY = new URL('../../server/src/proxy.ts', import.meta.url).pathname

/** Every secret below carries this, so a leak names itself. */
const MARK = 's3cr3t'

interface Sinks {
  console: string
  file: string
  transport: string
  channel: string
}

async function logFiles(directory: string): Promise<string> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  const texts = await Promise.all(entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.log'))
    .map(entry => readFile(join(entry.parentPath, entry.name), 'utf8')))
  return texts.join('\n')
}

/** Log `payload` through every method, and collect what each sink got. */
async function logEverything(): Promise<Sinks> {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-log-redaction-'))
  try {
    // A project of its own, so the default log directory is inside it.
    await writeFile(join(directory, 'package.json'), '{ "name": "log-redaction-probe" }\n')
    const script = join(directory, 'probe.ts')
    await writeFile(script, `
      const records: unknown[] = []
      const channelRecords: unknown[] = []

      // config/logging.ts, as the config layer hands it over.
      ;(globalThis as any)[Symbol.for('@stacksjs/config:overridesReady')] = Promise.resolve({ logging: {
        level: 'debug',
        format: 'text',
        writeToFile: true,
        logsPath: ${JSON.stringify(join(directory, 'logs', 'stacks.log'))},
        scrub: { keys: ['diagnosis'], pathPrefixes: ['/api/orders/track'] },
        transports: [{ name: 'recorder', log: (record: any) => { records.push(record) } }],
      } })

      const lg = await import(${JSON.stringify(SRC)})
      const { log } = lg
      await lg.logger()

      // What defineModel() registers for an attribute declared \`encrypted: true\`.
      lg.addScrubFields('medicalNotes')
      lg.registerChannel('audit', { transport: { name: 'channel-recorder', log: (record: any) => { channelRecords.push(record) } } })

      const payload = {
        order: { id: 42, status: 'paid', file: 'app/Models/Order.ts', subject: 'Your receipt', sessionStartedAt: '2026-12-10T08:00:00Z', sessionIdleMinutes: 15 },
        account: {
          password: 'password-${MARK}',
          passwd: 'passwd-${MARK}',
          passphrase: 'passphrase-${MARK}',
          apiKey: 'apikey-${MARK}',
          clientSecret: 'clientsecret-${MARK}',
          request: {
            headers: { 'Authorization': 'Bearer bearer-${MARK}', 'Cookie': 'sid=cookie-${MARK}', 'Stripe-Signature': 'signature-${MARK}' },
            form: { _csrf: 'csrf-${MARK}' },
          },
          mfa: { totp: 'totp-${MARK}', otp: 'otp-${MARK}', recoveryCodes: ['recovery-${MARK}-1', 'recovery-${MARK}-2'], backup_code: 'backup-${MARK}' },
          session_id: 'session-${MARK}',
          jwt: 'jwt-${MARK}',
          card: { cardNumber: 'card-${MARK}', cvc: 'cvc-${MARK}', brand: 'Visa' },
        },
        // Named in config/logging.ts.
        chart: { diagnosis: 'diagnosis-${MARK}' },
        // A model attribute declared encrypted.
        patient: { medicalNotes: 'notes-${MARK}' },
        tracking: {
          'request.path': '/api/orders/track/order-${MARK}/delivery',
          'request.url': 'https://store.example.test/api/orders/%74rack/encoded-${MARK}?locale=en',
          nearbyRoute: '/api/orders/tracking/events',
        },
      }

      await log.info('info call', payload)
      await log.debug('debug call', payload)
      await log.warn('warn call', payload)
      await log.error('error call', new Error('boom'), payload)
      await log.dump(payload)
      await log.channel('audit').info('channel call', payload)
      await log.withContext({ requestId: 'request-1' }).info('scoped call', payload)
      lg.struct.request('GET', '/callback?token=struct-${MARK}', 200, 4, { authorization: 'Bearer structauth-${MARK}' })

      // Secrets inside a message string, on each method that takes only a message.
      await log.success('Connected to postgres://app:urlpass-${MARK}@db.internal/app')
      await log.warning('Callback /oauth/callback?state=s1&token=query-${MARK}')
      await log.info('Presigned https://files.example.test/a.pdf?X-Amz-Signature=amzsig-${MARK}&client_secret=clientq-${MARK}&page=2')
      await log.warn('Upstream refused Bearer warnbearer-${MARK}', { orderId: 42 })
      await log.error('Upstream failed at /api/orders/track/message-${MARK}')
      const done = log.time('fetch https://api.example.test/v1?api_key=timekey-${MARK}')
      await done({ rows: 3 })
      await log.withContext({ requestId: 'request-1' }).success('Signed in with Bearer scoped-${MARK}')

      const { runWithViewRequestScopes } = await import(${JSON.stringify(VIEW_CONTEXT)})
      const { proxyToBackend } = await import(${JSON.stringify(PROXY)})
      const backend = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('unexpected') })
      const stoppedOrigin = backend.url.origin
      await backend.stop(true)
      const request = new Request('https://store.example.test/api/orders/track/failed-proxy-${MARK}')
      await runWithViewRequestScopes(request, async () => {
        try {
          await proxyToBackend(request, stoppedOrigin)
        }
        catch (error) {
          await log.error('Tracking proxy failure', error)
          return
        }
        throw new Error('Expected the stopped backend to fail')
      })

      await log.flush()
      console.log('__RESULT__' + JSON.stringify({ records, channelRecords }))
    `)

    const child = Bun.spawn([process.execPath, '--no-env-file', script], {
      cwd: directory,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', NO_COLOR: '1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const [printed, marker] = stdout.split('__RESULT__')
    if (code !== 0 || !marker)
      throw new Error(`probe exited ${code}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`)
    const result = JSON.parse(marker.trim()) as { records: unknown[], channelRecords: unknown[] }

    return {
      console: `${printed}\n${stderr}`,
      file: await logFiles(directory),
      transport: JSON.stringify(result.records),
      channel: JSON.stringify(result.channelRecords),
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** The secrets a sink let through, by name. */
function leaks(text: string): string[] {
  return [...new Set(text.match(new RegExp(`[\\w.:/-]*${MARK}[\\w-]*`, 'g')) ?? [])].sort()
}

describe('a secret handed to the logger', () => {
  let sinks: Sinks

  it('is redacted on the console, in the log file, at every transport and every channel', async () => {
    sinks = await logEverything()

    const leaked = Object.fromEntries(Object.entries(sinks).map(([sink, text]) => [sink, leaks(text)]))
    expect(leaked).toEqual({ console: [], file: [], transport: [], channel: [] })

    // Replaced where it stood, not dropped.
    expect(sinks.file).toContain('"password":"[REDACTED]"')
    expect(sinks.transport).toContain('"medicalNotes":"[REDACTED]"')
    expect(sinks.channel).toContain('"diagnosis":"[REDACTED]"')
    expect(sinks.file).toContain('postgres://app:[REDACTED]@db.internal/app')
    expect(sinks.file).toContain('Upstream failed at /api/orders/track/[REDACTED]')
    expect(sinks.transport).toContain('/api/orders/track/[REDACTED]/delivery')
    expect(sinks.channel).toContain('https://store.example.test/api/orders/%74rack/[REDACTED]?locale=en')
    expect(sinks.file).toContain('Tracking proxy failure')
    expect(sinks.file).toContain('"request.path":"/api/orders/track/[REDACTED]"')
    expect(sinks.transport).toContain('"request.url":"https://store.example.test/api/orders/track/[REDACTED]"')
  }, 60_000)

  it('leaves ordinary values as they are, in every sink', () => {
    // A sink that received nothing would pass the test above: each one has to
    // show the ordinary half of the same payload.
    for (const [sink, text] of Object.entries(sinks)) {
      for (const value of ['app/Models/Order.ts', 'Your receipt', '2026-12-10T08:00:00Z', 'Visa', '/api/orders/tracking/events'])
        expect(text, `${sink} is missing ${value}`).toContain(value)
    }
    expect(sinks.file).toContain('"sessionIdleMinutes":15')
    expect(sinks.file).toContain('Callback /oauth/callback?state=s1&token=[REDACTED]')
    expect(sinks.transport).toContain('a.pdf?X-Amz-Signature=[REDACTED]&client_secret=[REDACTED]&page=2')
  })
})

describe('which keys are secret', () => {
  afterAll(() => clearScrubFields())

  it('passwords, one-time codes, session ids, CSRF tokens, signatures and card codes, however they are spelled', () => {
    for (const key of ['passwd', 'pwd', 'passphrase', 'totp', 'otp', 'hotp', 'otpCode', 'recovery_codes', 'recoveryCode', 'backupCodes', 'mfa_code', 'twoFactorCode', 'verification_code', '_csrf', 'xsrfToken', 'X-XSRF', 'jwt', 'Stripe-Signature', 'session_id', 'sessionId', 'X-Session-Id', 'cardNumber', 'cvc', 'APP_KEY', 'encryptionKey', 'signing_key', 'masterKey'])
      expect(isSensitiveKey(key), key).toBe(true)
  })

  it('a key that only resembles one is left alone', () => {
    for (const key of ['session_idle_timeout', 'sessionStartedAt', 'sessions', 'subject', 'file', 'trace', 'card_brand', 'cardholder', 'signatory', 'keyboard', 'app_name', 'master', 'codes', 'recovery_email'])
      expect(isSensitiveKey(key), key).toBe(false)
  })

  it('accepts literal parent paths and reports invalid path prefixes', () => {
    const settings = readScrubSettings({ pathPrefixes: ['/api/orders/track', '/verify/', '/', '/search?token=', 42] })
    expect(settings.pathPrefixes).toEqual(['/api/orders/track/', '/verify/'])
    expect(settings.ignored).toEqual(['pathPrefixes: "/"', 'pathPrefixes: "/search?token="', 'pathPrefixes: 42'])
  })

  it('a query parameter inside a string, by the same rules as a key', () => {
    addScrubFields('medicalNotes')
    expect(scrubValue('GET /cb?state=s1&client_secret=a&X-Amz-Signature=b&user[password]=c&medical_notes=d&max_tokens=100&page=2'))
      .toBe('GET /cb?state=s1&client_secret=[REDACTED]&X-Amz-Signature=[REDACTED]&user[password]=[REDACTED]&medical_notes=[REDACTED]&max_tokens=100&page=2')
  })

  it('a registered field matches its whole name, in any spelling', () => {
    addScrubFields('medicalNotes')
    for (const key of ['medicalNotes', 'medical_notes', 'MedicalNotes', 'medical-notes', 'MEDICAL_NOTES'])
      expect(isSensitiveKey(key), key).toBe(true)
    for (const key of ['notes', 'medical', 'medical_notes_count', 'other_medical_notes'])
      expect(isSensitiveKey(key), key).toBe(false)
  })

  it('redacts production signing, store, and decryption keys in structured fields and inline text (#2959)', () => {
    for (const key of [
      'DOTENV_PRIVATE_KEY_PRODUCTION',
      'APP_STORE_CONNECT_API_KEY',
      'DESKTOP_UPDATE_PRIVATE_KEY',
      'APPLE_APP_CERTIFICATE_BASE64',
      'APPLE_INSTALLER_CERTIFICATE_BASE64',
      'ANDROID_KEYSTORE_BASE64',
      'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
      'SIGNING_P12',
    ]) {
      expect(isSensitiveKey(key), key).toBe(true)
    }

    const pem = '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49\n-----END PRIVATE KEY-----'
    expect(scrubValue(`Apple rejected key:\n${pem}\nplease check`)).toBe('Apple rejected key:\n[REDACTED]\nplease check')
    expect(scrubValue(`inline=${pem.replaceAll('\n', '\\n')} done`)).toBe('inline=[REDACTED] done')
    expect(scrubValue('DOTENV_PRIVATE_KEY_PRODUCTION="x25519-private:AbCdEfGhIjKlMnOpQrSt" loaded'))
      .toBe('DOTENV_PRIVATE_KEY_PRODUCTION=[REDACTED] loaded')
    expect(scrubValue('signing failed with ed25519-private:AbCdEfGhIjKlMnOpQrSt'))
      .toBe('signing failed with [REDACTED]')
    expect(scrubValue('decryption key x25519-private:ZyXwVuTsRqPoNmLkJiHg invalid'))
      .toBe('decryption key [REDACTED] invalid')
  })
})
