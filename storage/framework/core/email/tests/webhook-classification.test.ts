import { Buffer } from 'node:buffer'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { handleSendgridWebhook, handleSesWebhook } from '../src/webhook-handlers'

describe('SendGrid dropped events', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

  test.each([
    ['Bounced Address', 'bounce-hard'],
    ['Invalid', 'bounce-hard'],
    ['Spam Reporting Address', 'complaint'],
    ['Unsubscribed Address', 'unsubscribe'],
    // About the message or the account, never the recipient.
    ['Recipient List over Package Quota', 'bounce-soft'],
    ['Spam Content (if Spam Checker app is enabled)', 'bounce-soft'],
    ['Invalid SMTPAPI header', 'bounce-soft'],
  ])('%s is a %s', async (reason, classification) => {
    const body = JSON.stringify([{ email: 'a@example.test', event: 'dropped', reason, sg_event_id: crypto.randomUUID() }])
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = createSign('SHA256').update(Buffer.from(timestamp + body, 'utf8')).sign(privateKey, 'base64')
    const result = await handleSendgridWebhook(body, signature, timestamp, { publicKeyPem })
    expect(result.body).toMatchObject({ ok: true, classification } as never)
  })
})

describe('SES events signed with SHA-1', () => {
  const email = config.email as { webhooks?: unknown }
  const saved = email.webhooks
  afterEach(() => { email.webhooks = saved })

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const fetchCert = async () => publicKey.export({ type: 'spki', format: 'pem' }).toString()

  function delivery(TopicArn: string): string {
    const message = {
      Type: 'Notification',
      MessageId: crypto.randomUUID(),
      TopicArn,
      Message: JSON.stringify({ eventType: 'Delivery', delivery: { recipients: ['ok@example.test'] } }),
      Timestamp: new Date().toISOString(),
      SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem',
    }
    const canonical = `${['Message', message.Message, 'MessageId', message.MessageId, 'Timestamp', message.Timestamp, 'TopicArn', TopicArn, 'Type', message.Type].join('\n')}\n`
    return JSON.stringify({ ...message, SignatureVersion: '1', Signature: createSign('RSA-SHA1').update(canonical, 'utf8').sign(privateKey, 'base64') })
  }

  test('are refused with a reason and one warning that names the fix', async () => {
    const TopicArn = 'arn:aws:sns:us-east-1:123456789012:sha1-refused'
    const warnings = spyOn(log, 'warn').mockImplementation((() => {}) as never)
    try {
      for (let i = 0; i < 2; i++)
        expect(await handleSesWebhook(delivery(TopicArn), { expectedTopicArn: TopicArn, fetchCert })).toMatchObject({ status: 401, body: { reason: 'sha1-signature' } })
      const about = warnings.mock.calls.map(String).filter(line => line.includes(TopicArn))
      expect(about).toHaveLength(1)
      expect(about[0]).toContain('email.webhooks.ses.allowSha1')
      expect(about[0]).toContain('--attribute-name SignatureVersion --attribute-value 2')
    }
    finally {
      warnings.mockRestore()
    }
  })

  test('are read when the app allows them in config', async () => {
    const TopicArn = 'arn:aws:sns:us-east-1:123456789012:sha1-allowed'
    email.webhooks = { ses: { allowSha1: true } }
    expect(await handleSesWebhook(delivery(TopicArn), { expectedTopicArn: TopicArn, fetchCert })).toMatchObject({ status: 200, body: { classification: 'delivered' } })
    // A handler's own setting wins.
    expect(await handleSesWebhook(delivery(TopicArn), { expectedTopicArn: TopicArn, fetchCert, allowSha1: false })).toMatchObject({ status: 401 })
  })
})
