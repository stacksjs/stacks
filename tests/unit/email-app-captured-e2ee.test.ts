import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decryptEmailMessage,
  encryptEmailMessage,
  generateEmailKeypair,
  generateEmailSigningKeypair,
  isEncryptedEmailMessage,
  log as logDriver,
} from '@stacksjs/email'
import { listCapturedMail, showCapturedMail } from '../../storage/framework/defaults/app/Actions/Dashboard/Email/captured-mail'

const { LogEmailDriver } = logDriver
const root = join(import.meta.dir, '../..')

afterEach(() => {
  LogEmailDriver.reset()
})

describe('The Email App: local capture, E2EE, and Dashboard inbox UI (#361)', () => {
  test('captures end-to-end encrypted email locally without leaking plaintext and decrypts with sender verification', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-email-app-e2ee-'))

    try {
      const recipient = generateEmailKeypair()
      const senderSigning = generateEmailSigningKeypair()

      const encrypted = encryptEmailMessage(
        {
          from: 'alice@stacksjs.com',
          to: 'bob@stacksjs.com',
          subject: 'Confidential release key rotation',
          text: 'Rotate the staging token before Friday.',
          html: '<p>Rotate the staging token before Friday.</p>',
        },
        [recipient.publicKey],
        {
          senderSigningPrivateKey: senderSigning.privateKey,
        },
      )

      expect(isEncryptedEmailMessage(encrypted)).toBe(true)
      expect(encrypted.subject).not.toContain('Confidential')
      expect(encrypted.text).not.toContain('staging token')

      const driver = new LogEmailDriver({ directory: dir })
      await driver.send(encrypted)

      const listing = await listCapturedMail(dir)
      expect(listing.problems).toEqual([])
      expect(listing.messages.length).toBeGreaterThanOrEqual(1)

      const summary = listing.messages[0]!
      expect(summary.isEncrypted).toBe(true)
      expect(summary.encryptionAlgorithm).toBe('x25519-hkdf-sha256-aes-256-gcm')
      expect(summary.recipientCount).toBe(1)
      expect(summary.senderSigned).toBe(true)
      expect(summary.preview).toContain('End-to-end encrypted message')
      expect(summary.preview).not.toContain('staging token')

      const full = await showCapturedMail(summary.id, dir)
      expect(full).not.toBeNull()
      expect(full!.isEncrypted).toBe(true)

      const decrypted = decryptEmailMessage(
        {
          text: full!.text || full!.html,
        },
        recipient.privateKey,
        { expectedSignerPublicKey: senderSigning.publicKey },
      )
      expect(decrypted.payload.subject).toBe('Confidential release key rotation')
      expect(decrypted.payload.text).toBe('Rotate the staging token before Friday.')
      expect(decrypted.senderVerified).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('ships complete Dashboard Email App views (inbox, captured dev inbox, activity, settings, mailboxes)', () => {
    const views = [
      'storage/framework/defaults/views/dashboard/inbox/index.stx',
      'storage/framework/defaults/views/dashboard/inbox/captured.stx',
      'storage/framework/defaults/views/dashboard/inbox/activity.stx',
      'storage/framework/defaults/views/dashboard/inbox/settings.stx',
      'storage/framework/defaults/views/dashboard/mailboxes/index.stx',
    ]

    for (const rel of views) {
      const full = join(root, rel)
      expect(existsSync(full), rel).toBe(true)
      const content = readFileSync(full, 'utf8')
      expect(content).not.toContain('\u2014')
      expect(content).not.toContain('\u2013')
    }
  })
})
