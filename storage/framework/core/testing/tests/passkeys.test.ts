import { describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { authenticationCredentialFromJSON, registrationCredentialFromJSON, verifyAuthenticationResponse, verifyRegistrationResponse } from '@stacksjs/ts-auth'
import { virtualAuthenticator } from '../src/passkeys'

/** The virtual passkey passes the same WebAuthn verification the framework's routes run. */
const origin = 'https://app.test'
const challenge = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

describe('virtualAuthenticator', () => {
  it('registers and then signs assertions a relying party accepts, counting up', async () => {
    const device = await virtualAuthenticator({ origin })
    const registerChallenge = challenge()
    const registration = device.register({ challenge: registerChallenge, rp: { id: 'app.test' }, user: { id: 'dXNlcg' } })
    expect(registration.id).toBe(device.id)

    const registered = await verifyRegistrationResponse(registrationCredentialFromJSON(registration), Buffer.from(registerChallenge, 'base64url'), origin, 'app.test', { requireUserVerification: true })
    expect(registered.verified).toBe(true)
    const info = registered.registrationInfo!

    let counter = info.credential.counter
    for (let i = 0; i < 2; i++) {
      const signChallenge = challenge()
      const assertion = device.authenticate({ challenge: signChallenge, rpId: 'app.test' })
      expect(assertion.response.userHandle).toBe('dXNlcg')
      const verified = await verifyAuthenticationResponse(authenticationCredentialFromJSON(assertion), Buffer.from(signChallenge, 'base64url'), origin, 'app.test', new Uint8Array(info.credential.publicKey).buffer, counter, { requireUserVerification: true })
      expect(verified.verified).toBe(true)
      expect(verified.authenticationInfo!.newCounter).toBeGreaterThan(counter)
      counter = verified.authenticationInfo!.newCounter
    }
  })

  it('is refused by a relying party on another origin', async () => {
    const device = await virtualAuthenticator({ origin: 'https://evil.test' })
    const registerChallenge = challenge()
    const registration = device.register({ challenge: registerChallenge, rp: { id: 'app.test' } })
    const result = await verifyRegistrationResponse(registrationCredentialFromJSON(registration), Buffer.from(registerChallenge, 'base64url'), origin, 'app.test').catch(() => ({ verified: false }))
    expect(result.verified).toBe(false)
  })
})
