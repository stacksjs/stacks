import { describe, expect, it } from 'bun:test'
import {
  evaluateShieldSubmission,
  generateShieldSiteKeys,
  issueShieldChallenge,
  solveShieldPow,
  verifyShieldToken,
} from '../src'

describe('@stacksjs/forms CommsShield engine', () => {
  it('passes valid adaptive PoW submissions and redeems single-use HMAC tokens', () => {
    const keys = generateShieldSiteKeys()
    expect(keys.publicKey.startsWith('cs_pk_')).toBe(true)
    expect(keys.secretKey.startsWith('cs_sk_')).toBe(true)

    const challenge = issueShieldChallenge(keys.secretKey, 2)
    const solution = solveShieldPow(challenge.nonce, challenge.difficulty)

    const policy = {
      publicKey: keys.publicKey,
      secretKey: keys.secretKey,
      allowedHostnames: ['acme.com'],
      blockHosting: true,
      blockFreeEmail: true,
      allowlist: ['partner.example'],
    }

    const ok = evaluateShieldSubmission(policy, {
      hostname: 'app.acme.com',
      ip: '203.0.113.10',
      email: 'ada@acme.com',
      challenge,
      powSolution: solution,
    })
    expect(ok.passed).toBe(true)
    expect(ok.token).toBeDefined()
    const verified = verifyShieldToken(ok.token!, keys.secretKey)
    expect(verified.valid).toBe(true)
    if (verified.valid) expect(verified.payload.email).toBe('ada@acme.com')

    const blockedFree = evaluateShieldSubmission(policy, {
      hostname: 'acme.com',
      ip: '203.0.113.10',
      email: 'ada@gmail.com',
      challenge,
      powSolution: solution,
      isFreeEmail: true,
    })
    expect(blockedFree.passed).toBe(false)
    expect(blockedFree.reasons).toEqual(['free_email'])

    const allowlisted = evaluateShieldSubmission(policy, {
      hostname: 'acme.com',
      ip: '198.51.100.5',
      email: 'vip@partner.example',
      challenge,
      powSolution: solution,
      isHostingIp: true,
    })
    expect(allowlisted.passed).toBe(true)
    expect(allowlisted.reasons).toContain('allowlisted')
  })

  it('supports passkey and liveness step-up for suspicious or residential-proxy sessions', () => {
    const keys = generateShieldSiteKeys()
    const challenge = issueShieldChallenge(keys.secretKey, 2)
    const solution = solveShieldPow(challenge.nonce, challenge.difficulty)
    const policy = {
      publicKey: keys.publicKey,
      secretKey: keys.secretKey,
      allowedHostnames: ['acme.com'],
      blockHosting: true,
      blockFreeEmail: false,
      residentialProxyCamera: true,
      allowPasskeyStepup: true,
    }

    const stepUp = evaluateShieldSubmission(policy, {
      hostname: 'acme.com',
      ip: '203.0.113.11',
      challenge,
      powSolution: solution,
      isResidentialProxy: true,
    })
    expect(stepUp.verdict).toBe('challenge_stepup')

    const passkeyOk = evaluateShieldSubmission(policy, {
      hostname: 'acme.com',
      ip: '203.0.113.11',
      challenge,
      powSolution: solution,
      isResidentialProxy: true,
      passkeyVerified: true,
    })
    expect(passkeyOk.passed).toBe(true)
    expect(passkeyOk.reasons).toEqual(['passkey_verified', 'residential_proxy'])
  })
})
