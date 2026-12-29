/**
 * End-to-End Encrypted Email (stacksjs/stacks#361)
 *
 * Provides multi-recipient end-to-end email encryption built on standard
 * Node/WebCrypto primitives:
 * - Content encryption: AES-256-GCM with fresh 256-bit CEK and 96-bit nonce
 * - Recipient key wrapping: ephemeral-static X25519 + HKDF-SHA-256 + AES-256-GCM
 * - Optional sender authenticity: Ed25519 detached signature over canonical envelope
 * - Transport framing: PEM-style ASCII armor + JSON attachment compatible with
 *   every `@stacksjs/email` transport driver (SMTP, SES, Resend, Log, Capture).
 */

import type { EmailAddress, EmailMessage } from '@stacksjs/types'
import { Buffer } from 'node:buffer'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as ed25519Sign,
  verify as ed25519Verify,
} from 'node:crypto'

// ============================================================================
// Constants & Types
// ============================================================================

export const EMAIL_ENCRYPTION_VERSION = 1 as const
export const EMAIL_ENCRYPTION_CIPHER = 'x25519-hkdf-sha256-aes-256-gcm' as const
export const EMAIL_ENCRYPTION_HEADER = 'X-Stacks-Encryption'
export const EMAIL_ENCRYPTION_MIME_TYPE = 'application/x-stacks-encrypted-email+json'
export const EMAIL_ENCRYPTION_ATTACHMENT_NAME = 'encrypted-message.stacks.json'

const ARMOR_BEGIN = '-----BEGIN STACKS ENCRYPTED EMAIL-----'
const ARMOR_END = '-----END STACKS ENCRYPTED EMAIL-----'
const PUB_PREFIX = 'stacks-mail-pub:v1:'
const PRIV_PREFIX = 'stacks-mail-priv:v1:'
const SIGN_PUB_PREFIX = 'stacks-mail-sign-pub:v1:'
const SIGN_PRIV_PREFIX = 'stacks-mail-sign-priv:v1:'
const HKDF_INFO = Buffer.from('stacks-email-e2e-v1-wrap', 'utf8')
const MAX_RECIPIENTS = 64
const MAX_ENVELOPE_BYTES = 25 * 1024 * 1024

export interface EmailEncryptionKeypair {
  readonly algorithm: 'x25519'
  readonly publicKey: string
  readonly privateKey: string
  readonly fingerprint: string
  readonly shortFingerprint: string
}

export interface EmailSigningKeypair {
  readonly algorithm: 'ed25519'
  readonly publicKey: string
  readonly privateKey: string
  readonly fingerprint: string
  readonly shortFingerprint: string
}

export interface EmailEncryptedAttachment {
  readonly filename: string
  readonly contentType: string
  readonly contentBase64: string
}

export interface EmailPlaintextPayload {
  readonly subject?: string
  readonly text?: string
  readonly html?: string
  readonly attachments?: readonly EmailEncryptedAttachment[]
  readonly headers?: Readonly<Record<string, string>>
}

export interface EmailProtectedMetadata {
  readonly from?: string
  readonly to?: readonly string[]
  readonly messageId?: string
}

export interface EncryptedRecipientSlot {
  readonly fingerprint: string
  readonly ephemeralPublicKey: string
  readonly iv: string
  readonly tag: string
  readonly wrappedKey: string
}

export interface EncryptedEmailEnvelope {
  readonly version: typeof EMAIL_ENCRYPTION_VERSION
  readonly cipher: typeof EMAIL_ENCRYPTION_CIPHER
  readonly protectedMetadata: EmailProtectedMetadata
  readonly recipients: readonly EncryptedRecipientSlot[]
  readonly iv: string
  readonly tag: string
  readonly ciphertext: string
  readonly signature?: {
    readonly algorithm: 'ed25519'
    readonly signerPublicKey: string
    readonly signerFingerprint: string
    readonly value: string
  }
}

export interface EncryptEmailOptions {
  readonly protectedMetadata?: EmailProtectedMetadata
  /** Optional Ed25519 private key to sign the encrypted envelope. */
  readonly senderSigningPrivateKey?: string
}

export interface DecryptEmailOptions {
  /** Require a valid Ed25519 signature from this public key (or throw). */
  readonly expectedSignerPublicKey?: string
  /** Require that the envelope carries a valid Ed25519 signature. */
  readonly requireSignature?: boolean
}

export interface DecryptedEmailResult {
  readonly payload: EmailPlaintextPayload
  readonly protectedMetadata: EmailProtectedMetadata
  readonly recipientFingerprint: string
  readonly senderVerified: boolean
  readonly signerFingerprint?: string
}

export interface EncryptEmailMessageOptions {
  /** Placeholder outer subject when hiding the real subject inside the ciphertext. Defaults to `"Encrypted message"`. */
  readonly placeholderSubject?: string
  /** Keep the cleartext subject in the outer email header instead of concealing it. Defaults to `false`. */
  readonly preserveOuterSubject?: boolean
  /** Optional Ed25519 signing private key for sender authenticity. */
  readonly senderSigningPrivateKey?: string
  /** Optional custom fallback notice shown to clients without Stacks E2E decryption. */
  readonly fallbackNotice?: string
}

// ============================================================================
// Key Generation & Fingerprints
// ============================================================================

function formatShortFingerprint(hex: string): string {
  const upper = hex.slice(0, 16).toUpperCase()
  return `${upper.slice(0, 4)}-${upper.slice(4, 8)}-${upper.slice(8, 12)}-${upper.slice(12, 16)}`
}

function decodePrefixedDer(encoded: string, prefix: string, label: string): Buffer {
  if (typeof encoded !== 'string' || !encoded.startsWith(prefix))
    throw new Error(`Invalid ${label} format`)

  const body = encoded.slice(prefix.length)
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body))
    throw new Error(`Invalid ${label} encoding`)

  return Buffer.from(body, 'base64')
}

export function generateEmailKeypair(): EmailEncryptionKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const pubDer = publicKey.export({ type: 'spki', format: 'der' })
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' })
  const pubStr = `${PUB_PREFIX}${Buffer.from(pubDer).toString('base64')}`
  const privStr = `${PRIV_PREFIX}${Buffer.from(privDer).toString('base64')}`
  const fingerprint = createHash('sha256').update(pubDer).digest('hex')
  return {
    algorithm: 'x25519',
    publicKey: pubStr,
    privateKey: privStr,
    fingerprint,
    shortFingerprint: formatShortFingerprint(fingerprint),
  }
}

export function generateEmailSigningKeypair(): EmailSigningKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubDer = publicKey.export({ type: 'spki', format: 'der' })
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' })
  const pubStr = `${SIGN_PUB_PREFIX}${Buffer.from(pubDer).toString('base64')}`
  const privStr = `${SIGN_PRIV_PREFIX}${Buffer.from(privDer).toString('base64')}`
  const fingerprint = createHash('sha256').update(pubDer).digest('hex')
  return {
    algorithm: 'ed25519',
    publicKey: pubStr,
    privateKey: privStr,
    fingerprint,
    shortFingerprint: formatShortFingerprint(fingerprint),
  }
}

export function emailKeyFingerprint(publicKey: string): string {
  const prefix = publicKey.startsWith(SIGN_PUB_PREFIX) ? SIGN_PUB_PREFIX : PUB_PREFIX
  const der = decodePrefixedDer(publicKey, prefix, 'public key')
  return createHash('sha256').update(der).digest('hex')
}

export function deriveEmailPublicKey(privateKey: string): string {
  const der = decodePrefixedDer(privateKey, PRIV_PREFIX, 'X25519 private key')
  const keyObj = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  if (keyObj.asymmetricKeyType !== 'x25519')
    throw new Error('Expected an X25519 private key')

  const pubDer = createPublicKey(keyObj).export({ type: 'spki', format: 'der' })
  return `${PUB_PREFIX}${Buffer.from(pubDer).toString('base64')}`
}

// ============================================================================
// Canonical AAD & Envelope Signing Digest
// ============================================================================

function normalizeProtectedMetadata(meta: EmailProtectedMetadata | undefined): EmailProtectedMetadata {
  if (!meta) return {}

  return {
    ...(meta.from ? { from: meta.from.trim().toLowerCase() } : {}),
    ...(meta.to?.length ? { to: [...new Set(meta.to.map(a => a.trim().toLowerCase()).filter(Boolean))].sort() } : {}),
    ...(meta.messageId ? { messageId: meta.messageId.trim() } : {}),
  }
}

function buildContentAad(metadata: EmailProtectedMetadata, recipientFingerprints: readonly string[]): Buffer {
  const canonical = JSON.stringify({
    v: EMAIL_ENCRYPTION_VERSION,
    c: EMAIL_ENCRYPTION_CIPHER,
    m: normalizeProtectedMetadata(metadata),
    r: [...recipientFingerprints].sort(),
  })
  return Buffer.from(canonical, 'utf8')
}

function buildEnvelopeSigningBytes(envelope: Omit<EncryptedEmailEnvelope, 'signature'>): Buffer {
  const canonical = JSON.stringify({
    version: envelope.version,
    cipher: envelope.cipher,
    protectedMetadata: normalizeProtectedMetadata(envelope.protectedMetadata),
    recipients: [...envelope.recipients]
      .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))
      .map(slot => ({
        fingerprint: slot.fingerprint,
        ephemeralPublicKey: slot.ephemeralPublicKey,
        iv: slot.iv,
        tag: slot.tag,
        wrappedKey: slot.wrappedKey,
      })),
    iv: envelope.iv,
    tag: envelope.tag,
    ciphertext: envelope.ciphertext,
  })
  return createHash('sha256').update(canonical, 'utf8').digest()
}

// ============================================================================
// Core Encrypt / Decrypt
// ============================================================================

function parseX25519PublicKey(publicKeyStr: string): { keyObj: ReturnType<typeof createPublicKey>, der: Buffer, fingerprint: string } {
  const der = decodePrefixedDer(publicKeyStr, PUB_PREFIX, 'X25519 public key')
  const keyObj = createPublicKey({ key: der, format: 'der', type: 'spki' })
  if (keyObj.asymmetricKeyType !== 'x25519')
    throw new Error('Recipient public key must be an X25519 key')

  const fingerprint = createHash('sha256').update(der).digest('hex')
  return { keyObj, der, fingerprint }
}

/**
 * Encrypt an email payload for one or more recipients (X25519 + HKDF-SHA-256 + AES-256-GCM).
 */
export function encryptEmailPayload(
  payload: EmailPlaintextPayload,
  recipientPublicKeys: readonly string[],
  options: EncryptEmailOptions = {},
): EncryptedEmailEnvelope {
  if (!Array.isArray(recipientPublicKeys) || recipientPublicKeys.length === 0)
    throw new Error('At least one recipient public key is required')
  if (recipientPublicKeys.length > MAX_RECIPIENTS)
    throw new Error(`Too many recipients (${recipientPublicKeys.length}); maximum is ${MAX_RECIPIENTS}`)

  const uniqueRecipients = new Map<string, { keyObj: ReturnType<typeof createPublicKey>, der: Buffer, fingerprint: string }>()

  for (const keyStr of recipientPublicKeys) {
    const parsed = parseX25519PublicKey(keyStr)
    uniqueRecipients.set(parsed.fingerprint, parsed)
  }

  const protectedMetadata = normalizeProtectedMetadata(options.protectedMetadata)
  const recipientFingerprints = [...uniqueRecipients.keys()].sort()
  const aad = buildContentAad(protectedMetadata, recipientFingerprints)

  // Fresh 256-bit Content Encryption Key + 96-bit GCM nonce
  const cek = randomBytes(32)
  const contentIv = randomBytes(12)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const cipher = createCipheriv('aes-256-gcm', cek, contentIv)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const contentTag = cipher.getAuthTag()

  const recipients: EncryptedRecipientSlot[] = []

  for (const fingerprint of recipientFingerprints) {
    const recipient = uniqueRecipients.get(fingerprint)!
    const ephemeral = generateKeyPairSync('x25519')
    const ephemeralPubDer = Buffer.from(ephemeral.publicKey.export({ type: 'spki', format: 'der' }))
    const sharedSecret = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: recipient.keyObj,
    })
    const salt = Buffer.concat([ephemeralPubDer, recipient.der])
    const kek = Buffer.from(hkdfSync('sha256', sharedSecret, salt, HKDF_INFO, 32))
    const wrapIv = randomBytes(12)
    const wrapCipher = createCipheriv('aes-256-gcm', kek, wrapIv)
    wrapCipher.setAAD(Buffer.from(fingerprint, 'utf8'))
    const wrapped = Buffer.concat([wrapCipher.update(cek), wrapCipher.final()])
    const wrapTag = wrapCipher.getAuthTag()

    recipients.push({
      fingerprint,
      ephemeralPublicKey: `${PUB_PREFIX}${ephemeralPubDer.toString('base64')}`,
      iv: wrapIv.toString('base64'),
      tag: wrapTag.toString('base64'),
      wrappedKey: wrapped.toString('base64'),
    })
  }

  const unsignedEnvelope: Omit<EncryptedEmailEnvelope, 'signature'> = {
    version: EMAIL_ENCRYPTION_VERSION,
    cipher: EMAIL_ENCRYPTION_CIPHER,
    protectedMetadata,
    recipients,
    iv: contentIv.toString('base64'),
    tag: contentTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }

  if (options.senderSigningPrivateKey) {
    const signPrivDer = decodePrefixedDer(options.senderSigningPrivateKey, SIGN_PRIV_PREFIX, 'Ed25519 private key')
    const signPrivObj = createPrivateKey({ key: signPrivDer, format: 'der', type: 'pkcs8' })
    if (signPrivObj.asymmetricKeyType !== 'ed25519')
      throw new Error('Sender signing key must be an Ed25519 private key')

    const signPubDer = Buffer.from(createPublicKey(signPrivObj).export({ type: 'spki', format: 'der' }))
    const signerPublicKey = `${SIGN_PUB_PREFIX}${signPubDer.toString('base64')}`
    const signerFingerprint = createHash('sha256').update(signPubDer).digest('hex')
    const digest = buildEnvelopeSigningBytes(unsignedEnvelope)
    const sig = ed25519Sign(null, digest, signPrivObj)
    return {
      ...unsignedEnvelope,
      signature: {
        algorithm: 'ed25519',
        signerPublicKey,
        signerFingerprint,
        value: sig.toString('base64'),
      },
    }
  }

  return unsignedEnvelope
}

function decryptFailure(): never {
  throw new Error('Failed to decrypt encrypted email envelope: invalid key, corrupted payload, or authentication failure')
}

/**
 * Decrypt and authenticate an encrypted email envelope using a recipient's X25519 private key.
 * Fails with a generic error on wrong key, tampered ciphertext, tampered headers, or bad signature.
 */
export function decryptEmailPayload(
  envelope: EncryptedEmailEnvelope,
  recipientPrivateKey: string,
  options: DecryptEmailOptions = {},
): DecryptedEmailResult {
  if (!envelope || envelope.version !== EMAIL_ENCRYPTION_VERSION || envelope.cipher !== EMAIL_ENCRYPTION_CIPHER
    || !Array.isArray(envelope.recipients) || envelope.recipients.length === 0 || envelope.recipients.length > MAX_RECIPIENTS) {
    decryptFailure()
  }

  let senderVerified = false
  let signerFingerprint: string | undefined

  if (envelope.signature) {
    try {
      if (envelope.signature.algorithm !== 'ed25519')
        decryptFailure()
      const signerPubDer = decodePrefixedDer(envelope.signature.signerPublicKey, SIGN_PUB_PREFIX, 'Ed25519 public key')
      const signerPubObj = createPublicKey({ key: signerPubDer, format: 'der', type: 'spki' })
      if (signerPubObj.asymmetricKeyType !== 'ed25519')
        decryptFailure()
      const computedFp = createHash('sha256').update(signerPubDer).digest('hex')
      if (computedFp !== envelope.signature.signerFingerprint)
        decryptFailure()
      if (options.expectedSignerPublicKey && envelope.signature.signerPublicKey !== options.expectedSignerPublicKey)
        decryptFailure()
      const digest = buildEnvelopeSigningBytes({
        version: envelope.version,
        cipher: envelope.cipher,
        protectedMetadata: envelope.protectedMetadata,
        recipients: envelope.recipients,
        iv: envelope.iv,
        tag: envelope.tag,
        ciphertext: envelope.ciphertext,
      })
      const sigBytes = Buffer.from(envelope.signature.value, 'base64')
      const ok = ed25519Verify(null, digest, signerPubObj, sigBytes)
      if (!ok) decryptFailure()
      senderVerified = true
      signerFingerprint = computedFp
    }
    catch {
      decryptFailure()
    }
  }
  else if (options.requireSignature || options.expectedSignerPublicKey) {
    decryptFailure()
  }

  try {
    const privDer = decodePrefixedDer(recipientPrivateKey, PRIV_PREFIX, 'X25519 private key')
    const privObj = createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' })
    if (privObj.asymmetricKeyType !== 'x25519')
      decryptFailure()
    const pubDer = Buffer.from(createPublicKey(privObj).export({ type: 'spki', format: 'der' }))
    const myFingerprint = createHash('sha256').update(pubDer).digest('hex')

    const slot = envelope.recipients.find(entry => entry.fingerprint === myFingerprint)
    if (!slot)
      decryptFailure()

    const ephDer = decodePrefixedDer(slot.ephemeralPublicKey, PUB_PREFIX, 'ephemeral X25519 public key')
    const ephObj = createPublicKey({ key: ephDer, format: 'der', type: 'spki' })
    if (ephObj.asymmetricKeyType !== 'x25519')
      decryptFailure()

    const sharedSecret = diffieHellman({ privateKey: privObj, publicKey: ephObj })
    const salt = Buffer.concat([ephDer, pubDer])
    const kek = Buffer.from(hkdfSync('sha256', sharedSecret, salt, HKDF_INFO, 32))

    const wrapIv = Buffer.from(slot.iv, 'base64')
    const wrapTag = Buffer.from(slot.tag, 'base64')
    const wrappedKey = Buffer.from(slot.wrappedKey, 'base64')
    if (wrapIv.length !== 12 || wrapTag.length !== 16)
      decryptFailure()

    const unwrap = createDecipheriv('aes-256-gcm', kek, wrapIv)
    unwrap.setAAD(Buffer.from(myFingerprint, 'utf8'))
    unwrap.setAuthTag(wrapTag)
    const cek = Buffer.concat([unwrap.update(wrappedKey), unwrap.final()])
    if (cek.length !== 32)
      decryptFailure()

    const contentIv = Buffer.from(envelope.iv, 'base64')
    const contentTag = Buffer.from(envelope.tag, 'base64')
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
    if (contentIv.length !== 12 || contentTag.length !== 16)
      decryptFailure()

    const aad = buildContentAad(
      envelope.protectedMetadata,
      envelope.recipients.map(r => r.fingerprint),
    )
    const decipher = createDecipheriv('aes-256-gcm', cek, contentIv)
    decipher.setAAD(aad)
    decipher.setAuthTag(contentTag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    const payload = JSON.parse(plaintext) as EmailPlaintextPayload

    return {
      payload,
      protectedMetadata: normalizeProtectedMetadata(envelope.protectedMetadata),
      recipientFingerprint: myFingerprint,
      senderVerified,
      ...(signerFingerprint ? { signerFingerprint } : {}),
    }
  }
  catch {
    decryptFailure()
  }
}

// ============================================================================
// ASCII Armor & EmailMessage Integration
// ============================================================================

export function armorEncryptedEmail(envelope: EncryptedEmailEnvelope): string {
  const json = JSON.stringify(envelope)
  const b64 = Buffer.from(json, 'utf8').toString('base64')
  const lines: string[] = [ARMOR_BEGIN]
  for (let i = 0; i < b64.length; i += 76)
    lines.push(b64.slice(i, i + 76))
  lines.push(ARMOR_END)
  return lines.join('\n')
}

export function parseArmoredEncryptedEmail(text: string): EncryptedEmailEnvelope | null {
  if (typeof text !== 'string' || text.length > MAX_ENVELOPE_BYTES)
    return null

  const start = text.indexOf(ARMOR_BEGIN)
  if (start < 0) return null

  const bodyStart = start + ARMOR_BEGIN.length
  const end = text.indexOf(ARMOR_END, bodyStart)
  if (end < 0) return null

  const b64 = text.slice(bodyStart, end).replace(/\s+/g, '')
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64))
    return null

  try {
    const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as EncryptedEmailEnvelope
    if (parsed?.version !== EMAIL_ENCRYPTION_VERSION || parsed?.cipher !== EMAIL_ENCRYPTION_CIPHER)
      return null

    return parsed
  }
  catch {
    return null
  }
}

function addressList(input: string | string[] | EmailAddress | EmailAddress[] | undefined): string[] {
  if (!input) return []

  const items = Array.isArray(input) ? input : [input]
  return items.map(item => (typeof item === 'string' ? item : item.address)).filter(Boolean)
}

export function isEncryptedEmailMessage(message: Pick<EmailMessage, 'text' | 'headers' | 'attachments'>): boolean {
  if (message.headers?.[EMAIL_ENCRYPTION_HEADER] === 'v1')
    return true
  if (typeof message.text === 'string' && message.text.includes(ARMOR_BEGIN))
    return true
  if (message.attachments?.some(a => a.contentType === EMAIL_ENCRYPTION_MIME_TYPE || a.filename === EMAIL_ENCRYPTION_ATTACHMENT_NAME))
    return true

  return false
}

/**
 * Transform an `EmailMessage` into a transport-ready end-to-end encrypted
 * `EmailMessage` carrying ASCII armor + JSON attachment and zero plaintext leakage.
 */
export function encryptEmailMessage(
  message: EmailMessage,
  recipientPublicKeys: readonly string[],
  options: EncryptEmailMessageOptions = {},
): EmailMessage {
  const fromAddr = typeof message.from === 'string' ? message.from : message.from?.address
  const toAddrs = addressList(message.to)
  const attachments: EmailEncryptedAttachment[] = (message.attachments ?? []).map((att) => {
    const contentBuf = typeof att.content === 'string'
      ? Buffer.from(att.content, att.encoding === 'base64' ? 'base64' : 'utf8')
      : Buffer.from(att.content)
    return {
      filename: att.filename,
      contentType: att.contentType ?? 'application/octet-stream',
      contentBase64: contentBuf.toString('base64'),
    }
  })

  const payload: EmailPlaintextPayload = {
    ...(message.subject !== undefined ? { subject: message.subject } : {}),
    ...(message.text !== undefined ? { text: message.text } : {}),
    ...(message.html !== undefined ? { html: message.html } : {}),
    ...(attachments.length ? { attachments } : {}),
  }

  const envelope = encryptEmailPayload(payload, recipientPublicKeys, {
    protectedMetadata: {
      ...(fromAddr ? { from: fromAddr } : {}),
      ...(toAddrs.length ? { to: toAddrs } : {}),
    },
    senderSigningPrivateKey: options.senderSigningPrivateKey,
  })

  const armored = armorEncryptedEmail(envelope)
  const notice = options.fallbackNotice
    ?? 'This email is end-to-end encrypted with Stacks Mail. Open it with your recipient decryption key.'

  return {
    ...message,
    subject: options.preserveOuterSubject ? message.subject : (options.placeholderSubject ?? 'Encrypted message'),
    text: `${notice}\n\n${armored}\n`,
    html: undefined,
    attachments: [
      {
        filename: EMAIL_ENCRYPTION_ATTACHMENT_NAME,
        content: JSON.stringify(envelope),
        contentType: EMAIL_ENCRYPTION_MIME_TYPE,
      },
    ],
    headers: {
      ...(message.headers ?? {}),
      [EMAIL_ENCRYPTION_HEADER]: 'v1',
    },
  }
}

/**
 * Extract and decrypt an end-to-end encrypted `EmailMessage` back into plaintext fields.
 */
export function decryptEmailMessage(
  message: Pick<EmailMessage, 'text' | 'attachments' | 'headers'>,
  recipientPrivateKey: string,
  options: DecryptEmailOptions = {},
): DecryptedEmailResult {
  let envelope: EncryptedEmailEnvelope | null = null

  const jsonAttachment = message.attachments?.find(
    att => att.contentType === EMAIL_ENCRYPTION_MIME_TYPE || att.filename === EMAIL_ENCRYPTION_ATTACHMENT_NAME,
  )

  if (jsonAttachment) {
    try {
      const raw = typeof jsonAttachment.content === 'string'
        ? jsonAttachment.content
        : Buffer.from(jsonAttachment.content).toString('utf8')
      if (raw.length <= MAX_ENVELOPE_BYTES)
        envelope = JSON.parse(raw) as EncryptedEmailEnvelope
    }
    catch {
      envelope = null
    }
  }

  if (!envelope && typeof message.text === 'string')
    envelope = parseArmoredEncryptedEmail(message.text)

  if (!envelope)
    decryptFailure()

  return decryptEmailPayload(envelope, recipientPrivateKey, options)
}
