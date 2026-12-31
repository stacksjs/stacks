/**
 * DKIM signing (RFC 6376): rsa-sha256, relaxed/relaxed.
 *
 * A message is signed so a receiver can tell that the domain in `d=` stands
 * behind it. That matters for mail sent on a domain's behalf through someone
 * else's server: SPF is checked against the envelope sender, which belongs to
 * whoever relays the mail, so the only thing that can align with the visible
 * From domain is a signature made with that domain's own key. DMARC passes on
 * either, and this is the one a relay can give its customers.
 *
 * Signing here, before the message is handed to a mail server, means the
 * server only has to carry it. No server needs to hold a key for every domain
 * that sends through it, and adding a domain is publishing one TXT record.
 *
 * Nothing in this file reads configuration or touches the network.
 */

import { Buffer } from 'node:buffer'
import { createHash, createPrivateKey, createPublicKey, createSign, createVerify, generateKeyPairSync, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify } from 'node:crypto'

export type DkimAlgorithm = 'rsa-sha256' | 'ed25519-sha256'

export interface DkimSigningOptions {
  /** The signing domain, `d=`. For DMARC it must be the From domain or a parent of it. */
  domain: string
  /** The selector, `s=`: the key is published at `<selector>._domainkey.<domain>`. */
  selector: string
  /** The private key, PEM (PKCS#8 or PKCS#1 RSA, or PKCS#8 Ed25519). */
  privateKey: string
  /** Signing algorithm. Auto-detected from key type when omitted. */
  algorithm?: DkimAlgorithm
  /**
   * Header fields to sign, in order. The defaults cover what a receiver shows
   * and what a replay would want to change. From is always signed.
   */
  headers?: readonly string[]
}

/** Signed when present. `from` is signed even when a caller's list leaves it out. */
export const DEFAULT_SIGNED_HEADERS: readonly string[] = [
  'from',
  'to',
  'cc',
  'subject',
  'date',
  'message-id',
  'reply-to',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'list-unsubscribe',
  'list-unsubscribe-post',
]

interface ParsedMessage {
  /** Header fields in the order they appear: lower-cased name, and the raw field with its folding. */
  headers: Array<{ name: string, raw: string }>
  body: string
}

/** Split a raw message into its header fields and its body. Line endings are normalised to CRLF. */
function parse(raw: string): ParsedMessage {
  const text = raw.replace(/\r?\n/g, '\r\n')
  const split = text.indexOf('\r\n\r\n')
  const head = split === -1 ? text : text.slice(0, split)
  const body = split === -1 ? '' : text.slice(split + 4)

  const headers: ParsedMessage['headers'] = []

  for (const line of head.split('\r\n')) {
    // A line that starts with white space continues the field before it.
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1]!.raw += `\r\n${line}`
      continue
    }

    const colon = line.indexOf(':')
    if (colon < 1)
      continue

    headers.push({ name: line.slice(0, colon).trim().toLowerCase(), raw: line })
  }

  return { headers, body }
}

/** Relaxed header canonicalisation (RFC 6376 3.4.2): one field, without its trailing CRLF. */
function canonicalHeader(raw: string): string {
  const colon = raw.indexOf(':')
  const name = raw.slice(0, colon).trim().toLowerCase()
  const value = raw.slice(colon + 1).replace(/\r\n/g, '').replace(/[ \t]+/g, ' ').trim()
  return `${name}:${value}`
}

/** Relaxed body canonicalisation (RFC 6376 3.4.4). An empty body is empty (0 bytes). */
function canonicalBody(body: string): string {
  const lines = body.split('\r\n').map(line => line.replace(/[ \t]+/g, ' ').replace(/ +$/, ''))
  while (lines.length > 0 && lines[lines.length - 1] === '')
    lines.pop()
  return lines.length === 0 ? '' : `${lines.join('\r\n')}\r\n`
}

function bodyHash(body: string): string {
  return createHash('sha256').update(canonicalBody(body)).digest('base64')
}

/**
 * The header fields a signature covers, as the receiver will pick them: for
 * each name in `h=`, the last unused field of that name, counting from the
 * bottom of the header block (RFC 6376 5.4.2).
 */
function pick(headers: ParsedMessage['headers'], names: readonly string[]): string[] {
  const used = new Set<number>()
  const picked: string[] = []

  for (const name of names) {
    for (let i = headers.length - 1; i >= 0; i--) {
      if (used.has(i) || headers[i]!.name !== name)
        continue

      used.add(i)
      picked.push(canonicalHeader(headers[i]!.raw))
      break
    }
  }

  return picked
}

/** Singleton RFC 5322 headers that must be oversigned in `h=` to prevent header-injection spoofing. */
const OVERSIGNED_HEADERS = new Set(['from', 'subject', 'to', 'cc', 'date', 'reply-to', 'message-id'])

function cleanDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '')
}

/**
 * Sign a raw message, answering it with a `DKIM-Signature` field in front.
 *
 * The message is otherwise returned as it was given, byte for byte after its
 * line endings are made CRLF: a signature is over what is sent, so anything
 * that rewrites the message afterwards breaks it.
 */
export function signDkim(raw: string, options: DkimSigningOptions): string {
  const domain = cleanDomain(options.domain)
  const selector = options.selector.trim().toLowerCase()

  if (
    !/^[a-z0-9.-]+$/.test(domain)
    || domain.startsWith('.')
    || domain.endsWith('.')
    || domain.includes('..')
    || !/^[a-z0-9._-]+$/.test(selector)
    || selector.startsWith('.')
    || selector.endsWith('.')
    || selector.includes('..')
  ) {
    throw new Error('[dkim] The signing domain and selector must be plain DNS names.')
  }

  const message = parse(raw)
  const present = new Set(message.headers.map(header => header.name))
  const wanted = [...new Set(['from', ...(options.headers ?? DEFAULT_SIGNED_HEADERS).map(name => name.toLowerCase())])]
  const baseNames = wanted.filter(name => present.has(name))
  if (!present.has('from'))
    throw new Error('[dkim] A message with no From field cannot be signed.')
  // RFC 6376 §5.4.1 header oversigning: repeat singleton headers once in `h=` so
  // any prepended spoofed From:/Subject:/To:/etc. header invalidates the signature.
  const oversign = baseNames.filter(name => OVERSIGNED_HEADERS.has(name))
  const names = [...baseNames, ...oversign]

  const keyObj = createPrivateKey(options.privateKey)
  const algorithm: DkimAlgorithm = options.algorithm ?? (keyObj.asymmetricKeyType === 'ed25519' ? 'ed25519-sha256' : 'rsa-sha256')

  const unsigned = [
    'v=1',
    `a=${algorithm}`,
    'c=relaxed/relaxed',
    `d=${domain}`,
    `s=${selector}`,
    `t=${Math.floor(Date.now() / 1000)}`,
    `h=${names.join(':')}`,
    `bh=${bodyHash(message.body)}`,
    'b=',
  ].join('; ')

  // The signature covers the chosen fields, each with its CRLF, then its own
  // field with an empty `b=` and no trailing CRLF.
  const signed = `${pick(message.headers, names).map(header => `${header}\r\n`).join('')}${canonicalHeader(`DKIM-Signature: ${unsigned}`)}`
  const signature = algorithm === 'ed25519-sha256'
    ? cryptoSign(null, createHash('sha256').update(signed).digest(), keyObj).toString('base64')
    : createSign('RSA-SHA256').update(signed).sign(keyObj, 'base64')

  // Folded so no line runs past what a mail server will accept.
  const folded = signature.match(/.{1,72}/g)?.join('\r\n ') ?? signature
  const normalised = raw.replace(/\r?\n/g, '\r\n')
  return `DKIM-Signature: ${unsigned}${folded}\r\n${normalised}`
}

/**
 * Stack multiple DKIM signatures on one message (e.g. sending domain + account
 * primary domain cross-signing, or dual RSA-2048 + Ed25519 signing).
 */
export function signDkimMulti(raw: string, signatures: readonly DkimSigningOptions[]): string {
  let out = raw

  for (const sig of signatures) {
    out = signDkim(out, sig)
  }

  return out
}

export interface DkimVerification {
  ok: boolean
  /** Why it did not verify. */
  reason?: string
  domain?: string
  selector?: string
}

/**
 * Check a message's first DKIM signature against a public key.
 *
 * For tests and for a service checking its own signing before it trusts it
 * with real mail. A receiver looks the key up in DNS; this is given it.
 */
export function verifyDkim(raw: string, publicKey: string): DkimVerification {
  const message = parse(raw)
  const field = message.headers.find(header => header.name === 'dkim-signature')
  if (!field)
    return { ok: false, reason: 'no signature' }

  const value = field.raw.slice(field.raw.indexOf(':') + 1).replace(/\r\n/g, '')
  const tags = new Map<string, string>()

  for (const part of value.split(';')) {
    const trimmedPart = part.trim()
    if (!trimmedPart)
      continue

    const eq = trimmedPart.indexOf('=')
    if (eq <= 0)
      return { ok: false, reason: 'malformed DKIM tag' }

    const key = trimmedPart.slice(0, eq).trim()
    if (tags.has(key))
      return { ok: false, reason: `duplicate DKIM tag: ${key}`, domain: tags.get('d'), selector: tags.get('s') }

    tags.set(key, trimmedPart.slice(eq + 1).trim())
  }

  const domain = tags.get('d')
  const selector = tags.get('s')
  const version = tags.get('v')
  if (version !== '1')
    return { ok: false, reason: 'unsupported DKIM version', domain, selector }

  const algorithm = (tags.get('a') ?? '').toLowerCase()
  if (algorithm !== 'rsa-sha256' && algorithm !== 'ed25519-sha256')
    return { ok: false, reason: 'unsupported DKIM algorithm', domain, selector }

  const canon = (tags.get('c') ?? 'simple/simple').toLowerCase()
  if (canon !== 'relaxed/relaxed')
    return { ok: false, reason: 'unsupported DKIM canonicalization', domain, selector }

  const expiryRaw = tags.get('x')

  if (expiryRaw !== undefined) {
    const expiry = Number(expiryRaw)
    if (!Number.isFinite(expiry) || Math.floor(Date.now() / 1000) > expiry)
      return { ok: false, reason: 'signature has expired', domain, selector }
  }

  const signature = (tags.get('b') ?? '').replace(/\s+/g, '')
  if (!signature)
    return { ok: false, reason: 'missing signature value', domain, selector }

  const presentedBh = Buffer.from((tags.get('bh') ?? '').replace(/\s+/g, ''), 'utf8')
  const computedBh = Buffer.from(bodyHash(message.body), 'utf8')
  if (presentedBh.length !== computedBh.length || !timingSafeEqual(presentedBh, computedBh))
    return { ok: false, reason: 'the body was changed', domain, selector }

  const names = (tags.get('h') ?? '').split(':').map(name => name.trim().toLowerCase()).filter(Boolean)
  if (!names.includes('from'))
    return { ok: false, reason: 'From header is not signed', domain, selector }

  const others = message.headers.filter(header => header !== field)
  // The signature field itself, with the value of `b=` taken out.
  const emptied = field.raw.replace(/(^|[:;\s])(b=)[^;]*/, '$1$2')
  const signed = `${pick(others, names).map(header => `${header}\r\n`).join('')}${canonicalHeader(emptied)}`

  let ok = false

  try {
    if (algorithm === 'ed25519-sha256') {
      const pubObj = createPublicKey(publicKey)
      ok = cryptoVerify(null, createHash('sha256').update(signed).digest(), pubObj, Buffer.from(signature, 'base64'))
    }
    else {
      ok = createVerify('RSA-SHA256').update(signed).verify(publicKey, signature, 'base64')
    }
  }
  catch {
    return { ok: false, reason: 'invalid public key', domain, selector }
  }

  return ok ? { ok, domain, selector } : { ok, reason: 'the signature does not match', domain, selector }
}

export interface DkimKeyPair {
  /** PEM, PKCS#8. Keep it secret. */
  privateKey: string
  /** PEM, SPKI. */
  publicKey: string
  /** The value to publish as TXT at `<selector>._domainkey.<domain>`. */
  record: string
  /** Signing algorithm for this key pair. */
  algorithm?: DkimAlgorithm
}

/** The TXT value that publishes a public key: `v=DKIM1; k=rsa; p=…` or `v=DKIM1; k=ed25519; p=…`. */
export function dkimRecord(publicKey: string): string {
  const pubObj = createPublicKey(publicKey)

  if (pubObj.asymmetricKeyType === 'ed25519') {
    const spki = pubObj.export({ type: 'spki', format: 'der' })
    // RFC 8463: Ed25519 DKIM TXT `p=` holds the raw 32-byte public key (last 32 bytes of SPKI DER).
    const rawKey = Buffer.from(spki).subarray(-32)
    return `v=DKIM1; k=ed25519; p=${rawKey.toString('base64')}`
  }

  const der = pubObj.export({ type: 'spki', format: 'der' })
  return `v=DKIM1; k=rsa; p=${Buffer.from(der).toString('base64')}`
}

/** A new 2048-bit RSA key pair for a signing domain. */
export function generateDkimKeyPair(): DkimKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  return { privateKey, publicKey, record: dkimRecord(publicKey), algorithm: 'rsa-sha256' }
}

/** A new Ed25519 key pair for RFC 8463 dual-DKIM signing. */
export function generateEd25519DkimKeyPair(): DkimKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  return { privateKey, publicKey, record: dkimRecord(publicKey), algorithm: 'ed25519-sha256' }
}

/** Validate an imported RSA or Ed25519 PEM private key and derive its public key and DNS TXT record. */
export function importDkimPrivateKey(pem: string): DkimKeyPair & { algorithm: DkimAlgorithm, bits?: number } {
  const privObj = createPrivateKey(pem)
  const keyType = privObj.asymmetricKeyType
  if (keyType !== 'rsa' && keyType !== 'ed25519') {
    throw new TypeError(`[dkim] Unsupported DKIM key type: ${String(keyType)} (expected RSA or Ed25519)`)
  }

  const bits = privObj.asymmetricKeyDetails?.modulusLength
  if (keyType === 'rsa' && bits !== undefined && bits < 1024) {
    throw new RangeError(`[dkim] RSA DKIM key must be at least 1024 bits (received ${bits})`)
  }

  const pubObj = createPublicKey(privObj)
  const publicKey = pubObj.export({ type: 'spki', format: 'pem' }).toString()
  const privateKey = privObj.export({ type: 'pkcs8', format: 'pem' }).toString()
  const algorithm: DkimAlgorithm = keyType === 'ed25519' ? 'ed25519-sha256' : 'rsa-sha256'
  return { privateKey, publicKey, record: dkimRecord(publicKey), algorithm, ...(bits !== undefined ? { bits } : {}) }
}

/** Where a domain's key is published. */
export function dkimRecordName(domain: string, selector: string): string {
  return `${selector.trim().toLowerCase()}._domainkey.${cleanDomain(domain)}`
}

/** A TXT answer's `p=` value, with the white space DNS splits it by removed. */
export function dkimRecordKey(record: string): string {
  return (/(?:^|;)\s*p=([^;]*)/.exec(record.replace(/"\s*"/g, '').replace(/"/g, ''))?.[1] ?? '').replace(/\s+/g, '')
}
