import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  addMacaroonCaveat,
  auditDependencyPolicy,
  createChaosFaultInjector,
  createEventOrderGuard,
  createSignedTreeHead,
  mintMacaroon,
  verifyMacaroon,
  verifySignedTreeHead,
  verifyTreeHeadExtension,
  withEphemeralSecret,
  zeroizeBuffer,
} from '../src/index'

describe('Wave 18 Stacks Core Security Primitives', () => {
  it('mints, offline-attenuates, and verifies Macaroon capability tokens', () => {
    const rootKey = 'root-macaroon-key-99'
    const base = mintMacaroon('openfarm.ing', 'farm:7', rootKey)
    const narrowed = addMacaroonCaveat(addMacaroonCaveat(base, 'parcel=Nordfeld'), 'action=read')

    const ok = verifyMacaroon(narrowed, rootKey, c => c === 'parcel=Nordfeld' || c === 'action=read')
    expect(ok.valid).toBe(true)

    // Attempting to strip a caveat breaks HMAC chain
    const stripped = { ...narrowed, caveats: ['parcel=Nordfeld'] }
    expect(verifyMacaroon(stripped, rootKey, () => true).valid).toBe(false)
  })

  it('creates and verifies Ed25519 Signed Tree Heads and detects split-view equivocation', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const sth1 = createSignedTreeHead({ logId: 'farm-7', treeSize: 10, rootHashHex: 'a'.repeat(64), nowMs: 1_800_000_000_000 }, privPem)
    const sth2 = createSignedTreeHead({ logId: 'farm-7', treeSize: 15, rootHashHex: 'b'.repeat(64), nowMs: 1_800_000_060_000 }, privPem)
    const sthEquiv = createSignedTreeHead({ logId: 'farm-7', treeSize: 10, rootHashHex: 'c'.repeat(64), nowMs: 1_800_000_030_000 }, privPem)

    expect(verifySignedTreeHead(sth1, pubPem)).toBe(true)
    expect(verifyTreeHeadExtension(sth1, sth2, pubPem).consistent).toBe(true)
    expect(verifyTreeHeadExtension(sth1, sthEquiv, pubPem).reason).toBe('split_view_equivocation')
  })

  it('zeroizes sensitive buffers, injects opt-in chaos faults, enforces telemetry sequence order, and audits dependency policy', async () => {
    const buf = Buffer.from('super-secret-pin-1234')
    zeroizeBuffer(buf)
    expect(buf.every(b => b === 0)).toBe(true)

    let capturedCopy: Uint8Array | null = null
    await withEphemeralSecret(Buffer.from('ephemeral-key'), (s) => {
      capturedCopy = s
      expect(s.length).toBe(13)
    })
    expect(capturedCopy!.every(b => b === 0)).toBe(true)

    const chaos = createChaosFaultInjector({ enabled: true, failRate: 1, failWithStatus: 503 })
    await expect(chaos.execute('weather-api', async () => 'ok')).rejects.toThrow('HTTP 503')
    expect(chaos.injectedFaultCount()).toBe(1)

    const order = createEventOrderGuard(4)
    expect(order.checkAndAccept('dock-1', 10).accepted).toBe(true)
    expect(order.checkAndAccept('dock-1', 10).reason).toBe('duplicate_sequence')
    expect(order.checkAndAccept('dock-1', 8).accepted).toBe(true)
    expect(order.checkAndAccept('dock-1', 2).reason).toBe('stale_outside_window')

    const report = auditDependencyPolicy({
      '@stacksjs/security': '^0.75.872',
      'evil-pkg': '*',
      'plain-tar': 'http://example.com/a.tgz',
      'float-git': 'git+https://github.com/org/repo.git#main',
    }, { blockedPackages: ['evil-pkg'] })
    expect(report.compliant).toBe(false)
    expect(report.violations.length).toBeGreaterThanOrEqual(3)
  })
})
