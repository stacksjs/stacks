/**
 * A software passkey for feature tests: what a browser and a platform
 * authenticator would hand `/auth/passkeys/*`, made with real keys.
 *
 * ```ts
 * const device = await virtualAuthenticator({ origin: 'https://app.test' })
 * const { ceremony, options } = await (await actingAs(user).post('/auth/passkeys/registration/options')).json()
 * await actingAs(user).post('/auth/passkeys/registration', { ceremony, credential: device.register(options) })
 * ```
 *
 * It answers registration with `attestation: none` and assertions with ES256
 * signatures over the challenge it was given, user-present and user-verified,
 * and counts its signatures like a hardware key. The origin must be the one
 * the app's relying party expects (`auth.passkeys.origin`, or APP_URL's), and
 * requests carrying the credentials need that `Origin` header too.
 */

import { Buffer } from 'node:buffer'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>

/** The few CBOR shapes an attestation object and a COSE key need. */
function cbor(value: Cbor): Buffer {
  const header = (major: number, n: number): Buffer => n < 24
    ? Buffer.from([major * 32 + n])
    : n < 256 ? Buffer.from([major * 32 + 24, n]) : Buffer.from([major * 32 + 25, n >> 8, n & 255])
  if (typeof value === 'number')
    return header(value < 0 ? 1 : 0, value < 0 ? -1 - value : value)
  if (typeof value === 'string')
    return Buffer.concat([header(3, Buffer.byteLength(value)), Buffer.from(value)])
  if (value instanceof Uint8Array)
    return Buffer.concat([header(2, value.length), value])

  return Buffer.concat([header(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])])
}

const b64url = (bytes: Uint8Array | Buffer): string => Buffer.from(bytes).toString('base64url')

export interface VirtualAuthenticatorOptions {
  /** The origin the browser would report, e.g. `https://app.test`. */
  origin: string
  /** The relying-party id. Defaults to the options' `rp.id` / `rpId`, then the origin's host. */
  rpId?: string
}

export interface VirtualRegistration {
  id: string
  rawId: string
  type: 'public-key'
  response: { clientDataJSON: string, attestationObject: string, transports: string[] }
}

export interface VirtualAssertion {
  id: string
  rawId: string
  type: 'public-key'
  response: { clientDataJSON: string, authenticatorData: string, signature: string, userHandle: string | null }
}

export interface VirtualAuthenticator {
  /** The credential id, base64url: what `GET /auth/passkeys` lists it as. */
  readonly id: string
  /** Answer registration options (`{ challenge, rp, user }`) with a new credential. */
  register: (options: { challenge: string, rp?: { id?: string }, user?: { id?: string } }) => VirtualRegistration
  /** Answer authentication options (`{ challenge, rpId }`) with a signed assertion. */
  authenticate: (options: { challenge: string, rpId?: string }) => VirtualAssertion
}

// Flags: user present (0x01), user verified (0x04), attested credential data (0x40).
const REGISTER_FLAGS = 0x45
const ASSERT_FLAGS = 0x05

export async function virtualAuthenticator(settings: VirtualAuthenticatorOptions): Promise<VirtualAuthenticator> {
  const origin = new URL(settings.origin).origin
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = pair.publicKey.export({ format: 'jwk' })
  const coseKey = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]))
  const rawId = crypto.getRandomValues(new Uint8Array(32))
  const id = b64url(rawId)
  let counter = 0
  let userHandle: string | null = null

  const rpHash = (rpId: string): Buffer => createHash('sha256').update(rpId).digest()
  const rpIdFor = (candidate?: string): string => settings.rpId || candidate || new URL(origin).hostname
  const clientData = (type: 'webauthn.create' | 'webauthn.get', challenge: string): Buffer =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  const authData = (rpId: string, flags: number, count: number, attested?: Buffer): Buffer => {
    const signCount = Buffer.alloc(4)
    signCount.writeUInt32BE(count)
    return Buffer.concat([rpHash(rpId), Buffer.from([flags]), signCount, ...(attested ? [attested] : [])])
  }

  return {
    id,
    register(options) {
      userHandle = options.user?.id ?? null
      const length = Buffer.alloc(2)
      length.writeUInt16BE(rawId.length)
      // AAGUID of zeros: an authenticator that does not say what it is.
      const attested = Buffer.concat([Buffer.alloc(16), length, rawId, coseKey])
      const attestationObject = cbor(new Map<Cbor, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData(rpIdFor(options.rp?.id), REGISTER_FLAGS, counter, attested)],
      ]))
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: { clientDataJSON: b64url(clientData('webauthn.create', options.challenge)), attestationObject: b64url(attestationObject), transports: ['internal'] },
      }
    },
    authenticate(options) {
      counter += 1
      const data = authData(rpIdFor(options.rpId), ASSERT_FLAGS, counter)
      const client = clientData('webauthn.get', options.challenge)
      const signature = sign('sha256', Buffer.concat([data, createHash('sha256').update(client).digest()]), pair.privateKey)
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: { clientDataJSON: b64url(client), authenticatorData: b64url(data), signature: b64url(signature), userHandle },
      }
    },
  }
}
