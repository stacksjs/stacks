import { afterEach, describe, expect, it } from 'bun:test'
import { generateKeyPairSync, createSign } from 'node:crypto'
import { config } from '@stacksjs/config'
import { SESDriver } from '../src/drivers/ses'
import { SMTPDriver } from '../src/drivers/smtp'
import { attachmentBase64 } from '../src/attachment-content'
import { clearSnsCertCache, verifyPostmarkAuth, verifySesSnsSignature } from '../src/webhook-signatures'
import { handleSesWebhook, resolveDedupKey } from '../src/webhook-handlers'

describe('Wave 2 Email & Webhook Hardening (#48, #54, #55, #59, #60)', () => {
  const origSmtp = config.services?.smtp
  const origFetch = globalThis.fetch
  const origEnv = {
    MAIL_HOST: process.env.MAIL_HOST,
    MAIL_ENCRYPTION: process.env.MAIL_ENCRYPTION,
    MAIL_ALLOW_INSECURE_AUTH: process.env.MAIL_ALLOW_INSECURE_AUTH,
  }

  afterEach(() => {
    if (config.services) config.services.smtp = origSmtp
    globalThis.fetch = origFetch
    clearSnsCertCache()
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('#48: SMTPDriver defaults non-loopback hosts to STARTTLS and keeps loopback unencrypted', () => {
    delete process.env.MAIL_HOST
    delete process.env.MAIL_ENCRYPTION
    if (config.services) {
      config.services.smtp = { host: 'smtp.example.com', port: 587, username: 'u', password: 'p' } as any
    }
    const remoteCfg = (new SMTPDriver() as any).getConfig()
    expect(remoteCfg.encryption).toBe('starttls')

    if (config.services) {
      config.services.smtp = { host: '127.0.0.1', port: 1025, username: '', password: '' } as any
    }
    const localCfg = (new SMTPDriver() as any).getConfig()
    expect(localCfg.encryption).toBeNull()
  })

  it('#54: Postmark IP allowlist normalizes ::ffff: IPv4-mapped IPv6, and SNS caches certs, stream-caps, and gates SHA-1', async () => {
    const basic = `Basic ${Buffer.from('pmuser:pmpass').toString('base64')}`
    expect(verifyPostmarkAuth({
      authorizationHeader: basic,
      expectedUsername: 'pmuser',
      expectedPassword: 'pmpass',
      sourceIp: '::ffff:3.134.147.250',
      ipAllowlist: ['3.134.147.250'],
    })).toEqual({ ok: true })

    expect(verifyPostmarkAuth({
      authorizationHeader: basic,
      expectedUsername: 'pmuser',
      expectedPassword: 'pmpass',
      sourceIp: '::ffff:1.2.3.4',
      ipAllowlist: ['3.134.147.250'],
    })).toEqual({ ok: false, reason: 'bad-signature' })

    // RSA keypair to verify SNS v1 (SHA-1) vs v2 (SHA-256) and cert caching
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const nowIso = new Date().toISOString()
    const baseMsg = {
      Type: 'Notification' as const,
      MessageId: 'sns-msg-1',
      TopicArn: 'arn:aws:sns:us-east-1:123456789012:ses-events',
      Message: '{"notificationType":"Delivery","delivery":{"recipients":["a@example.test"]}}',
      Timestamp: nowIso,
      SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem',
    }
    const canonical = [
      'Message', baseMsg.Message,
      'MessageId', baseMsg.MessageId,
      'Timestamp', baseMsg.Timestamp,
      'TopicArn', baseMsg.TopicArn,
      'Type', baseMsg.Type,
    ].join('\n') + '\n'

    // SHA-1 (SignatureVersion "1") rejected by default
    const sha1Sig = createSign('RSA-SHA1').update(canonical, 'utf8').sign(privateKey, 'base64')
    const sha1Res = await verifySesSnsSignature({
      message: { ...baseMsg, SignatureVersion: '1', Signature: sha1Sig },
      expectedTopicArn: baseMsg.TopicArn,
      fetchCert: async () => pubPem,
    })
    expect(sha1Res).toEqual({ ok: false, reason: 'sha1-signature' })

    // SHA-1 accepted only with explicit allowSha1: true
    const sha1OptIn = await verifySesSnsSignature({
      message: { ...baseMsg, SignatureVersion: '1', Signature: sha1Sig },
      expectedTopicArn: baseMsg.TopicArn,
      fetchCert: async () => pubPem,
      allowSha1: true,
    })
    expect(sha1OptIn).toEqual({ ok: true })

    // Default cert fetcher caches cert across repeated verifications
    let fetchCount = 0
    globalThis.fetch = (async () => {
      fetchCount++
      return new Response(pubPem, { status: 200 })
    }) as unknown as typeof fetch

    const sha256Sig = createSign('RSA-SHA256').update(canonical, 'utf8').sign(privateKey, 'base64')
    const v2Msg = { ...baseMsg, SignatureVersion: '2', Signature: sha256Sig }
    expect(await verifySesSnsSignature({ message: v2Msg, expectedTopicArn: baseMsg.TopicArn })).toEqual({ ok: true })
    expect(await verifySesSnsSignature({ message: v2Msg, expectedTopicArn: baseMsg.TopicArn })).toEqual({ ok: true })
    expect(fetchCount).toBe(1)

    // Oversized chunked cert response without Content-Length is rejected mid-stream
    clearSnsCertCache()
    globalThis.fetch = (async () => {
      const oversized = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(70 * 1024))
          controller.close()
        },
      })
      return new Response(oversized, { status: 200 })
    }) as unknown as typeof fetch
    const oversizedRes = await verifySesSnsSignature({ message: v2Msg, expectedTopicArn: baseMsg.TopicArn })
    expect(oversizedRes).toEqual({ ok: false, reason: 'cert-fetch-failed' })
  })

  it('reads the events a configuration set publishes, which name themselves `eventType`', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const TopicArn = 'arn:aws:sns:us-east-1:123456789012:ses-events'
    const events: Array<[Record<string, unknown>, string | undefined]> = [
      [{ eventType: 'Bounce', bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'gone@example.test' }] } }, 'bounce-hard'],
      [{ eventType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: 'cross@example.test' }] } }, 'complaint'],
      [{ eventType: 'Delivery', delivery: { recipients: ['ok@example.test'] } }, 'delivered'],
      [{ notificationType: 'Delivery', delivery: { recipients: ['ok@example.test'] } }, 'delivered'],
      [{ eventType: 'Open', open: {} }, undefined],
    ]
    for (const [event, classification] of events) {
      const message = { Type: 'Notification', MessageId: crypto.randomUUID(), TopicArn, Message: JSON.stringify(event), Timestamp: new Date().toISOString(), SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem' }
      const canonical = `${['Message', message.Message, 'MessageId', message.MessageId, 'Timestamp', message.Timestamp, 'TopicArn', TopicArn, 'Type', message.Type].join('\n')}\n`
      const Signature = createSign('RSA-SHA256').update(canonical, 'utf8').sign(privateKey, 'base64')
      const result = await handleSesWebhook(JSON.stringify({ ...message, SignatureVersion: '2', Signature }), { expectedTopicArn: TopicArn, fetchCert: async () => pubPem })
      expect(result).toMatchObject({ status: 200, body: { ok: true, processed: classification !== undefined } })
      expect(result.body.classification as string | undefined).toBe(classification)
    }
  })

  it('#55: distinct ID-less Postmark payloads produce distinct hash-based dedup keys, and failed SNS SubscribeURL returns 502', async () => {
    const p1 = JSON.stringify({ RecordType: 'Delivery', Email: 'one@example.test' })
    const p2 = JSON.stringify({ RecordType: 'Delivery', Email: 'two@example.test' })

    const k1 = resolveDedupKey('postmark', undefined, p1)
    const k1Replay = resolveDedupKey('postmark', '', p1)
    const k2 = resolveDedupKey('postmark', undefined, p2)
    expect(k1).toStartWith('sha256:')
    expect(k1).toBe(k1Replay)
    expect(k2).not.toBe(k1)
    expect(resolveDedupKey('postmark', 'explicit-id', p1)).toBe('explicit-id')

    // Failed SNS SubscribeURL confirmation must return 502 instead of 200 subscription-confirmed
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const nowIso = new Date().toISOString()
    const subMsg = {
      Type: 'SubscriptionConfirmation' as const,
      MessageId: 'sub-1',
      TopicArn: 'arn:aws:sns:us-east-1:123456789012:ses-events',
      Message: 'You have chosen to subscribe',
      SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc',
      Token: 'abc',
      Timestamp: nowIso,
      SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem',
    }
    const canonical = [
      'Message', subMsg.Message,
      'MessageId', subMsg.MessageId,
      'SubscribeURL', subMsg.SubscribeURL,
      'Timestamp', subMsg.Timestamp,
      'Token', subMsg.Token,
      'TopicArn', subMsg.TopicArn,
      'Type', subMsg.Type,
    ].join('\n') + '\n'
    const sig = createSign('RSA-SHA256').update(canonical, 'utf8').sign(privateKey, 'base64')

    globalThis.fetch = (async () => new Response('Forbidden', { status: 403 })) as unknown as typeof fetch
    const subRes = await handleSesWebhook(
      JSON.stringify({ ...subMsg, SignatureVersion: '2', Signature: sig }),
      { expectedTopicArn: subMsg.TopicArn, fetchCert: async () => pubPem },
    )
    expect(subRes.status).toBe(502)
    expect(subRes.body.ok).toBe(false)
    expect(subRes.body.reason).toBe('subscription-confirm-failed:403')
  })

  it('#59: SESDriver routes message.dkim through SendRawEmail with DKIM-Signature header', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const driver = new SESDriver() as any
    const rawCalls: Array<{ rawMessage: string }> = []
    let simpleCalls = 0

    driver.client = {
      async sendRawEmail(params: { rawMessage: string }) {
        rawCalls.push(params)
        return { MessageId: 'ses-dkim-1' }
      },
      async sendEmail() {
        simpleCalls++
        return { MessageId: 'ses-simple-1' }
      },
    }

    const res = await driver.send({
      from: { address: 'noreply@example.test', name: 'Test' },
      to: 'user@example.test',
      subject: 'DKIM Signed via SES',
      text: 'Signed body',
      dkim: {
        domain: 'example.test',
        selector: 'mail',
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      },
    })

    expect(res.success).toBe(true)
    expect(simpleCalls).toBe(0)
    expect(rawCalls).toHaveLength(1)
    expect(rawCalls[0]!.rawMessage).toContain('DKIM-Signature:')
    expect(rawCalls[0]!.rawMessage).toContain('d=example.test')
  })

  it('#60: SendGrid and Mailtrap base64 encode Uint8Array subviews cleanly in O(n)', () => {
    const backing = new Uint8Array([0x00, 0x48, 0x65, 0x6C, 0x6C, 0x6F, 0xFF])
    const subview = backing.subarray(1, 6) // "Hello"
    const expected = Buffer.from('Hello').toString('base64')

    // SendGrid, Mailtrap and the MIME builder all encode through attachmentBase64.
    expect(attachmentBase64({ content: subview })).toBe(expected)
  })
})
