import { describe, expect, it } from 'bun:test'
import { createInviteLink, sendDesktopInvites } from '../src/invites'
import { droppedFrames, framePacing, histogram, intervals, latency, parseRefreshHz, percentile, snapRefreshRate } from '../src/probe/stats'
import { assertDesktopReleaseChannel, desktopSupport } from '../src/support'
import { artifactUrlProblem, desktopUpdatesCollision, mergeReleaseRecord, parseByteRange, releaseRecordKey, serveUpdateArtifact, sliceStream, updateArtifactKey, updateFeedUrl, updateManifestKey } from '../src/update-feed'
import { desktopUpdatesProblems, generateUpdateKeypair, isUpdatePublicKey, signDesktopReleaseIndex, signUpdateManifest, updatePublicKey, verifyDesktopReleaseIndex } from '../src/update-signing'
import { compareVersions, validateUpdateManifest, verifyUpdateManifestSignature } from '../src/updater'

describe('@stacksjs/desktop deep edge cases', () => {
  describe('updater signature verification, prototype safety, and semver edge cases', () => {
    it('rejects prototype-chain signingKeyId values (toString, constructor) as untrusted instead of throwing TypeError', () => {
      const pair = generateUpdateKeypair('release-2026')
      const manifest = signUpdateManifest({
        version: '1.2.3',
        url: 'https://updates.example.com/app.zip',
        sha256: 'a'.repeat(64),
        size: 1234,
        sourceRevision: 'b'.repeat(40),
        platform: 'darwin',
        architecture: 'arm64',
      }, pair.privateKey, pair.keyId)

      expect(() => verifyUpdateManifestSignature(manifest, { [pair.keyId]: pair.publicKey })).not.toThrow()

      for (const protoKey of ['toString', 'constructor', 'valueOf', '__proto__']) {
        const spoofed = { ...manifest, signingKeyId: protoKey }
        expect(() => verifyUpdateManifestSignature(spoofed, { [pair.keyId]: pair.publicKey }))
          .toThrow(`Desktop update signing key is not trusted: ${protoKey}`)
      }
    })

    it('rejects non-HTTP(S) loopback schemes (ftp/file/ws) in desktopUpdatesProblems while allowing http://[::1]', () => {
      const pair = generateUpdateKeypair('k1')

      for (const badUrl of ['ftp://localhost/updates', 'file://localhost/etc/passwd', 'ws://127.0.0.1/feed', 'http://example.com/feed']) {
        const problems = desktopUpdatesProblems({ feedUrl: badUrl, publicKeys: { k1: pair.publicKey } }, 'webview.updates', { decodeKeys: true })
        expect(problems.some(p => p.includes('must be https'))).toBe(true)
      }

      expect(desktopUpdatesProblems({ feedUrl: 'http://[::1]:3000/updates', publicKeys: { k1: pair.publicKey } }, 'webview.updates', { decodeKeys: true })).toEqual([])
      expect(desktopUpdatesProblems({ feedUrl: 'https://updates.example.com', publicKeys: { k1: pair.publicKey }, checkEveryHours: Number.NaN }, 'webview.updates')).toHaveLength(1)
    })

    it('validates keypairs, release index signatures, and manifest fields', () => {
      expect(() => generateUpdateKeypair('../bad')).toThrow(/key id/)
      const pair = generateUpdateKeypair('v1')
      expect(updatePublicKey(pair.privateKey)).toBe(pair.publicKey)
      expect(isUpdatePublicKey(pair.publicKey)).toBe(true)
      expect(isUpdatePublicKey('ed25519-public:not-valid-der')).toBe(false)
      expect(isUpdatePublicKey('wrong-prefix')).toBe(false)

      const sig = signDesktopReleaseIndex('{"v":1}', 'v1', pair.privateKey)
      expect(() => verifyDesktopReleaseIndex('{"v":1}', 'v1', sig, { v1: pair.publicKey })).not.toThrow()
      expect(() => verifyDesktopReleaseIndex('{"v":2}', 'v1', sig, { v1: pair.publicKey })).toThrow(/verification failed/)
      expect(() => verifyDesktopReleaseIndex('{"v":1}', 'toString', sig, { v1: pair.publicKey })).toThrow(/not trusted/)

      expect(() => validateUpdateManifest(null)).toThrow(/must be an object/)
      expect(() => validateUpdateManifest({ version: 'bad' })).toThrow(/Invalid semantic version/)
    })

    it('compares SemVer 2.0.0 prereleases, numeric vs alphanumeric identifiers, and build metadata', () => {
      expect(compareVersions('1.0.0-alpha', '1.0.0')).toBe(-1)
      expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBe(-1)
      expect(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1)
      expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
      expect(compareVersions('v1.0.0+build1', '1.0.0+build2')).toBe(0)
    })
  })

  describe('update-feed range parsing, path traversal protection, stream slicing, and prototype safety', () => {
    it('blocks path traversal in artifact/manifest/release keys and loopback artifact URLs', () => {
      expect(() => updateManifestKey({ platform: 'freebsd', architecture: 'arm64' })).toThrow(/Unknown desktop platform/)
      expect(() => updateManifestKey({ platform: 'darwin', architecture: '../arm64' })).toThrow(/Unknown desktop architecture/)
      expect(() => updateArtifactKey({ platform: 'darwin', architecture: 'arm64' }, '../1.0', 'app.zip')).toThrow(/Invalid artifact name/)
      expect(() => updateArtifactKey({ platform: 'darwin', architecture: 'arm64' }, '1.0.0', '../secret')).toThrow(/Invalid artifact name/)
      expect(() => releaseRecordKey({ channel: '../prod' })).toThrow(/Invalid release channel/)

      expect(artifactUrlProblem('https://localhost/app.zip')).not.toBeNull()
      expect(artifactUrlProblem('https://app.test/app.zip')).not.toBeNull()
      expect(artifactUrlProblem('https://127.0.0.1/app.zip')).not.toBeNull()
      expect(artifactUrlProblem('https://[::1]/app.zip')).not.toBeNull()
      expect(artifactUrlProblem('ftp://cdn.example.com/app.zip')).not.toBeNull()
      expect(artifactUrlProblem('https://cdn.example.com/app.zip')).toBeNull()

      expect(updateFeedUrl('https://updates.example.com///', { platform: 'darwin', architecture: 'arm64' }, { channel: 'beta', currentVersion: '1.0.0' }))
        .toBe('https://updates.example.com/darwin/arm64?channel=beta&current=1.0.0')
    })

    it('parses HTTP byte ranges including suffix ranges, open-ended ranges, and unsatisfiable ranges', () => {
      expect(parseByteRange(null, 100)).toBeNull()
      expect(parseByteRange('bytes=-', 100)).toBeNull()
      expect(parseByteRange('items=0-10', 100)).toBeNull()
      expect(parseByteRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 })
      expect(parseByteRange('bytes=50-', 100)).toEqual({ start: 50, end: 99 })
      expect(parseByteRange('bytes=0-9999', 100)).toEqual({ start: 0, end: 99 })
      expect(parseByteRange('bytes=-20', 100)).toEqual({ start: 80, end: 99 })
      expect(parseByteRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 })
      expect(parseByteRange('bytes=-0', 100)).toBe(false)
      expect(parseByteRange('bytes=100-105', 100)).toBe(false)
      expect(parseByteRange('bytes=10-5', 100)).toBe(false)
      expect(parseByteRange('bytes=0-0', 0)).toBe(false)
    })

    it('slices ReadableStream accurately across chunk boundaries and guards prototype file extensions in serveUpdateArtifact', async () => {
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0, 1, 2, 3]))
          controller.enqueue(new Uint8Array([4, 5, 6, 7]))
          controller.enqueue(new Uint8Array([8, 9]))
          controller.close()
        },
      })
      const sliced = sliceStream(source, 2, 6)
      const bytes = new Uint8Array(await new Response(sliced).arrayBuffer())
      expect([...bytes]).toEqual([2, 3, 4, 5, 6])

      const data = new TextEncoder().encode('hello world')
      const res = await serveUpdateArtifact({
        store: {
          read: async () => null,
          write: async () => {},
          publicUrl: async k => k,
          open: async () => ({
            size: data.byteLength,
            stream: async () => new Blob([data]).stream() as ReadableStream<Uint8Array>,
          }),
        },
        channel: 'stable',
        target: 'darwin-arm64',
        version: '1.0.0',
        file: 'bundle.toString',
        method: 'HEAD',
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/octet-stream')
    })

    it('detects update folder collisions and merges partial release records safely', () => {
      expect(desktopUpdatesCollision({ webview: { updates: {} }, macos: { updates: {} } })).toContain('same folder')
      expect(desktopUpdatesCollision({ webview: { updates: { prefix: 'a' } }, macos: { updates: { prefix: 'b' } } })).toBeUndefined()

      const next = {
        version: '2.0.0',
        channel: 'stable',
        sourceRevision: 'a'.repeat(40),
        publishedAt: '2026-01-01T00:00:00Z',
        targets: [{ target: 'darwin-arm64', update: { url: 'https://x/a', sha256: 'a'.repeat(64), bytes: 1 }, downloads: [] }],
      }
      expect(mergeReleaseRecord('{bad-json', next)).toEqual(next)
      const merged = mergeReleaseRecord(JSON.stringify({
        ...next,
        targets: [{ target: 'linux-x64', update: { url: 'https://x/b', sha256: 'b'.repeat(64), bytes: 2 }, downloads: [] }],
      }), next)
      expect(merged.targets.map(t => t.target)).toEqual(['darwin-arm64', 'linux-x64'])
    })
  })

  describe('probe stats NaN/Infinity resilience, invites, and support matrix', () => {
    it('handles NaN and Infinity cleanly in percentile, histogram, snapRefreshRate, droppedFrames, and framePacing', () => {
      expect(percentile([], 50)).toBeNull()
      expect(percentile([Number.NaN, Number.POSITIVE_INFINITY], 50)).toBeNull()
      expect(percentile([10, Number.NaN, 30, 20], 50)).toBe(20)
      expect(() => percentile([1], -1)).toThrow(RangeError)
      expect(() => percentile([1], 101)).toThrow(RangeError)

      const hist = histogram([0.5, Number.NaN, -5, 2.5, Number.POSITIVE_INFINITY], 1, 3)
      expect(hist.counts).toEqual([2, 0, 1])
      expect(hist.overflow).toBe(1)
      expect('NaN' in hist.counts).toBe(false)

      expect(() => snapRefreshRate(Number.POSITIVE_INFINITY)).toThrow(RangeError)
      expect(() => snapRefreshRate(0)).toThrow(RangeError)
      expect(snapRefreshRate(8.33)).toBe(120)

      expect(() => droppedFrames([16], Number.POSITIVE_INFINITY)).toThrow(RangeError)
      expect(droppedFrames([16.67, Number.NaN, 33.34], 16.67)).toBe(1)

      expect(() => framePacing([0, 16, 32], Number.POSITIVE_INFINITY)).toThrow(RangeError)
      expect(framePacing([0, 16], 60)).toBeNull()
      expect(intervals([10])).toEqual([])
      expect(latency([Number.NaN, -1])).toBeNull()
      expect(parseRefreshHz('1512 x 982 @ 120.00Hz')).toBe(120)
      expect(parseRefreshHz('1512 x 982 @ 0Hz')).toBeNull()
    })

    it('handles uppercase schemes, invalid dates, and partial recipient failures in invites, plus support matrix checks', async () => {
      expect(createInviteLink('HTTPS://app.example.com', 'tok123')).toBe('https://app.example.com/invite?token=tok123')
      expect(() => createInviteLink('app.example.com', '   ')).toThrow('Invite token is required')
      expect(() => createInviteLink('app.example.com', 'tok', { expiresAt: 'not-a-date' })).toThrow('valid date')

      const deliveries = await sendDesktopInvites(['bad-email', 'good@example.com'], {
        baseUrl: 'app.example.com',
        createToken: () => 't-1',
        send: () => {},
      })
      expect(deliveries[0]!.delivered).toBe(false)
      expect(deliveries[1]!.delivered).toBe(true)

      expect(desktopSupport('unknown-os', 'x64')).toBeUndefined()
      expect(() => assertDesktopReleaseChannel('stable', 'darwin', 'arm64')).toThrow(/cannot be released as stable/)
      expect(assertDesktopReleaseChannel('experimental', 'darwin', 'arm64').status).toBe('experimental')
    })
  })
})
