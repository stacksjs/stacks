import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireInstanceLock, redactSessionTokens, releaseInstanceLock } from '../src/agent-launcher'
import { createWebviewGate } from '../src/webview-agent'
import { isWrapperScript } from '../src/webview-app'

describe('Wave 3 desktop hardening (#208, #210, #211, #217)', () => {
  test('#208 createWebviewGate collapses protocol-relative redirect paths and validates session cookies in constant time', () => {
    const gate = createWebviewGate({ port: () => 4321, appName: 'TestApp' })
    const token = gate.mint()

    // Protocol-relative //evil.example must redirect to /evil.example (single leading slash)
    const req = new Request(`http://127.0.0.1:4321//evil.example?session=${token}`, {
      headers: { host: '127.0.0.1:4321' },
    })
    const res = gate.check(req)
    expect('response' in res).toBe(true)
    if ('response' in res) {
      expect(res.response.status).toBe(302)
      const location = res.response.headers.get('location')
      expect(location).toBe('/evil.example')
      expect(location?.startsWith('//')).toBe(false)

      const setCookie = res.response.headers.get('set-cookie') ?? ''
      const cookiePair = setCookie.split(';')[0]!
      const authed = gate.check(new Request('http://127.0.0.1:4321/app', {
        headers: { host: '127.0.0.1:4321', cookie: cookiePair },
      }))
      expect(authed).toEqual({ allow: 'window' })
    }
  })

  test('#210 & #211 acquireInstanceLock uses atomic 0600 files and redactSessionTokens scrubs both session= and launch=', () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-desktop-lock-'))
    const lockFile = join(dir, 'agent.pid')
    try {
      expect(acquireInstanceLock(lockFile, process.pid)).toBe(true)
      const mode = statSync(lockFile).mode & 0o777
      expect(mode).toBe(0o600)
      releaseInstanceLock(lockFile, process.pid)

      const redacted = redactSessionTokens('open http://127.0.0.1:9999/?launch=secretLaunch123&session=secretSess456&tab=1')
      expect(redacted).toContain('launch=[redacted]')
      expect(redacted).toContain('session=[redacted]')
      expect(redacted).not.toContain('secretLaunch123')
      expect(redacted).not.toContain('secretSess456')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#217 isWrapperScript detects shebangs and non-scripts by reading only 2 bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-wrapper-'))
    try {
      const script = join(dir, 'craft-shim')
      const binary = join(dir, 'craft-bin')
      writeFileSync(script, '#!/bin/sh\necho hi\n')
      writeFileSync(binary, new Uint8Array([0xCF, 0xFA, 0xED, 0xFE, 0x00, 0x01]))
      expect(isWrapperScript(script)).toBe(true)
      expect(isWrapperScript(binary)).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
