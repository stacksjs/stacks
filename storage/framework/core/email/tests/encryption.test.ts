import { describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import {
  armorEncryptedEmail,
  decryptEmailMessage,
  decryptEmailPayload,
  deriveEmailPublicKey,
  EMAIL_ENCRYPTION_ATTACHMENT_NAME,
  EMAIL_ENCRYPTION_HEADER,
  emailKeyFingerprint,
  encryptEmailMessage,
  encryptEmailPayload,
  generateEmailKeypair,
  generateEmailSigningKeypair,
  isEncryptedEmailMessage,
  parseArmoredEncryptedEmail,
} from '../src/encryption'

describe('End-to-end encrypted email (#361)', () => {
  test('generates X25519 and Ed25519 keypairs with deterministic fingerprints and public key derivation', () => {
    const kp = generateEmailKeypair()
    expect(kp.algorithm).toBe('x25519')
    expect(kp.publicKey).toStartWith('stacks-mail-pub:v1:')
    expect(kp.privateKey).toStartWith('stacks-mail-priv:v1:')
    expect(kp.fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(kp.shortFingerprint).toMatch(/^[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/)
    expect(deriveEmailPublicKey(kp.privateKey)).toBe(kp.publicKey)
    expect(emailKeyFingerprint(kp.publicKey)).toBe(kp.fingerprint)

    const signing = generateEmailSigningKeypair()
    expect(signing.algorithm).toBe('ed25519')
    expect(signing.publicKey).toStartWith('stacks-mail-sign-pub:v1:')
    expect(emailKeyFingerprint(signing.publicKey)).toBe(signing.fingerprint)
  })

  test('encrypts and decrypts for multiple recipients while rejecting unrelated keys', () => {
    const alice = generateEmailKeypair()
    const bob = generateEmailKeypair()
    const mallory = generateEmailKeypair()

    const payload = {
      subject: 'Board deck Q4',
      text: 'Confidential numbers inside.',
      html: '<p>Confidential numbers inside.</p>',
    }

    const envelope = encryptEmailPayload(payload, [alice.publicKey, bob.publicKey, alice.publicKey], {
      protectedMetadata: { from: 'founder@stacksjs.com', to: ['alice@stacksjs.com', 'bob@stacksjs.com'] },
    })

    // Deduplicated to 2 distinct recipients.
    expect(envelope.recipients.length).toBe(2)

    const decryptedAlice = decryptEmailPayload(envelope, alice.privateKey)
    expect(decryptedAlice.payload).toEqual(payload)
    expect(decryptedAlice.recipientFingerprint).toBe(alice.fingerprint)
    expect(decryptedAlice.senderVerified).toBe(false)

    const decryptedBob = decryptEmailPayload(envelope, bob.privateKey)
    expect(decryptedBob.payload).toEqual(payload)
    expect(decryptedBob.recipientFingerprint).toBe(bob.fingerprint)

    expect(() => decryptEmailPayload(envelope, mallory.privateKey)).toThrow('Failed to decrypt encrypted email envelope')
  })

  test('authenticates sender via Ed25519 signature and rejects wrong or missing signer', () => {
    const recipient = generateEmailKeypair()
    const senderSign = generateEmailSigningKeypair()
    const otherSign = generateEmailSigningKeypair()

    const signed = encryptEmailPayload(
      { subject: 'Signed note', text: 'Verify me.' },
      [recipient.publicKey],
      { senderSigningPrivateKey: senderSign.privateKey },
    )

    const verified = decryptEmailPayload(signed, recipient.privateKey, {
      expectedSignerPublicKey: senderSign.publicKey,
      requireSignature: true,
    })
    expect(verified.senderVerified).toBe(true)
    expect(verified.signerFingerprint).toBe(senderSign.fingerprint)
    expect(verified.payload.text).toBe('Verify me.')

    expect(() => decryptEmailPayload(signed, recipient.privateKey, {
      expectedSignerPublicKey: otherSign.publicKey,
    })).toThrow('Failed to decrypt encrypted email envelope')

    const unsigned = encryptEmailPayload({ text: 'No sig' }, [recipient.publicKey])
    expect(() => decryptEmailPayload(unsigned, recipient.privateKey, { requireSignature: true }))
      .toThrow('Failed to decrypt encrypted email envelope')
  })

  test('rejects ciphertext, AAD metadata, tag, and signature tampering with generic errors', () => {
    const recipient = generateEmailKeypair()
    const signer = generateEmailSigningKeypair()

    const envelope = encryptEmailPayload(
      { subject: 'Secret', text: 'Body' },
      [recipient.publicKey],
      {
        protectedMetadata: { from: 'a@example.com', to: ['b@example.com'] },
        senderSigningPrivateKey: signer.privateKey,
      },
    )

    // Tamper ciphertext byte
    const ctBytes = Buffer.from(envelope.ciphertext, 'base64')
    ctBytes[0] = ctBytes[0]! ^ 0xFF
    expect(() => decryptEmailPayload({ ...envelope, ciphertext: ctBytes.toString('base64') }, recipient.privateKey))
      .toThrow('Failed to decrypt encrypted email envelope')

    // Tamper protected metadata (AAD mismatch)
    expect(() => decryptEmailPayload({
      ...envelope,
      signature: undefined,
      protectedMetadata: { from: 'evil@example.com', to: ['b@example.com'] },
    }, recipient.privateKey)).toThrow('Failed to decrypt encrypted email envelope')

    // Tamper signature byte
    const sigBytes = Buffer.from(envelope.signature!.value, 'base64')
    sigBytes[0] = sigBytes[0]! ^ 0x01
    expect(() => decryptEmailPayload({
      ...envelope,
      signature: { ...envelope.signature!, value: sigBytes.toString('base64') },
    }, recipient.privateKey)).toThrow('Failed to decrypt encrypted email envelope')
  })

  test('round-trips ASCII armor and full EmailMessage encryption with hidden subject and encrypted attachments', () => {
    const recipient = generateEmailKeypair()
    const signer = generateEmailSigningKeypair()

    const original = {
      from: { name: 'Chris', address: 'chris@stacksjs.com' },
      to: 'recipient@stacksjs.com',
      subject: 'Private Invoice #42',
      text: 'Total due: $100',
      html: '<p>Total due: <strong>$100</strong></p>',
      attachments: [
        {
          filename: 'invoice.txt',
          content: 'LINE1: $100\n',
          contentType: 'text/plain',
        },
      ],
    }

    const encryptedMsg = encryptEmailMessage(original, [recipient.publicKey], {
      senderSigningPrivateKey: signer.privateKey,
    })

    expect(isEncryptedEmailMessage(encryptedMsg)).toBe(true)
    expect(encryptedMsg.subject).toBe('Encrypted message')
    expect(encryptedMsg.html).toBeUndefined()
    expect(encryptedMsg.text).not.toContain('Private Invoice')
    expect(encryptedMsg.text).not.toContain('$100')
    expect(encryptedMsg.headers?.[EMAIL_ENCRYPTION_HEADER]).toBe('v1')
    expect(encryptedMsg.attachments?.length).toBe(1)
    expect(encryptedMsg.attachments?.[0]?.filename).toBe(EMAIL_ENCRYPTION_ATTACHMENT_NAME)

    // Decrypt via attachment
    const decrypted = decryptEmailMessage(encryptedMsg, recipient.privateKey, {
      expectedSignerPublicKey: signer.publicKey,
    })
    expect(decrypted.senderVerified).toBe(true)
    expect(decrypted.payload.subject).toBe('Private Invoice #42')
    expect(decrypted.payload.text).toBe('Total due: $100')
    expect(decrypted.payload.html).toBe('<p>Total due: <strong>$100</strong></p>')
    expect(decrypted.payload.attachments?.length).toBe(1)
    expect(Buffer.from(decrypted.payload.attachments![0]!.contentBase64, 'base64').toString('utf8')).toBe('LINE1: $100\n')

    // Decrypt via ASCII armor alone (without attachment)
    const decryptedFromArmor = decryptEmailMessage({ text: encryptedMsg.text }, recipient.privateKey)
    expect(decryptedFromArmor.payload.subject).toBe('Private Invoice #42')

    const parsedArmor = parseArmoredEncryptedEmail(encryptedMsg.text!)
    expect(parsedArmor).not.toBeNull()
    expect(armorEncryptedEmail(parsedArmor!)).toContain('-----BEGIN STACKS ENCRYPTED EMAIL-----')
  })
})
