import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  buildNativeWebviewManifest,
  compileNativeWebviewLauncher,
  NATIVE_WEBVIEW_MANIFEST,
  renderWebviewEntitlements,
} from '../src/index'

const isMac = process.platform === 'darwin'

describe('native macOS static-views webview launcher', () => {
  it('omits Bun JIT entitlements when noJit is set', () => {
    const xml = renderWebviewEntitlements({ macos: {} }, { noJit: true })
    expect(xml).not.toContain('com.apple.security.cs.allow-jit')
    expect(xml).not.toContain('com.apple.security.cs.allow-unsigned-executable-memory')
    expect(xml).not.toContain('com.apple.security.cs.disable-library-validation')
  })

  it('builds a clean native manifest with routes, aliases, and redirects', () => {
    const manifest = buildNativeWebviewManifest(
      {
        appName: 'Demo App',
        appId: 'org.example.demo',
        version: '1.2.3',
        runtime: 'beside',
        startPath: '/play',
        window: { title: 'Demo App', width: 1280, height: 800, darkMode: true, devtools: false },
        runtimeFlags: ['--app-name', '--single-instance'],
      },
      {
        health: true,
        probe: true,
        jsonRoutes: { '/api/highscores': { entries: [], offline: true } },
        fileAliases: { '/api/voices/manifest': { path: '/audio/manifest.json', fallbackJson: { cues: {} } } },
        redirects: { '/login': '/multiplayer' },
      },
    )
    expect(manifest.startPath).toBe('/play')
    expect(manifest.health).toBe(true)
    expect(manifest.probe).toBe(true)
    expect(JSON.parse(manifest.jsonRoutes['/api/highscores']!)).toEqual({ entries: [], offline: true })
    expect(manifest.fileAliases['/api/voices/manifest']!.path).toBe('/audio/manifest.json')
    expect(JSON.parse(manifest.fileAliases['/api/voices/manifest']!.fallbackJson!)).toEqual({ cues: {} })
    expect(manifest.redirects['/login']).toBe('/multiplayer')
  })

  it.skipIf(!isMac)('compiles a tiny Mach-O binary and enforces loopback auth, gzip, aliases, redirects, and traversal guards', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-native-webview-'))
    const homeDir = join(root, 'home')
    const appDir = join(root, 'TestApp.app')
    const macosDir = join(appDir, 'Contents', 'MacOS')
    const resourcesDir = join(appDir, 'Contents', 'Resources')
    const viewsDir = join(resourcesDir, 'views')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(macosDir, { recursive: true })
    mkdirSync(join(viewsDir, 'audio'), { recursive: true })
    mkdirSync(join(viewsDir, 'images'), { recursive: true })

    let child: Bun.Subprocess | undefined

    try {
      const target = process.arch === 'x64' ? 'darwin-x64' : 'darwin-arm64'
      const binaryPath = join(macosDir, 'TestApp')
      const compiled = compileNativeWebviewLauncher({
        outfile: binaryPath,
        scratchDir: join(root, 'scratch'),
        target,
      })
      // Native Objective-C/C launcher should be ~60-120 KB, far below 250 KB.
      expect(compiled.bytes).toBeGreaterThan(20_000)
      expect(compiled.bytes).toBeLessThan(250_000)

      // Fake craft-runtime stub that records its arguments and stays alive until terminated.
      const argsOut = join(root, 'craft-args.txt')
      const runtimeStub = join(macosDir, 'craft-runtime')
      writeFileSync(runtimeStub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsOut}"\nsleep 30\n`, 'utf8')
      chmodSync(runtimeStub, 0o755)

      const manifest = buildNativeWebviewManifest(
        {
          appName: 'TestApp',
          appId: 'org.example.testapp',
          version: '2.0.0',
          runtime: 'beside',
          startPath: '/',
          window: { title: 'TestApp', width: 1024, height: 768, darkMode: true, devtools: false },
          runtimeFlags: ['--app-name'],
        },
        {
          health: true,
          probe: false,
          jsonRoutes: {
            '/api/highscores': { entries: [{ score: 9001 }], offline: true },
          },
          fileAliases: {
            '/api/voices/manifest': { path: '/audio/manifest.json', fallbackJson: { fallback: true } },
            '/api/missing-alias': { path: '/audio/does-not-exist.json', fallbackJson: { fallback: true } },
          },
          redirects: {
            '/login': '/multiplayer',
          },
        },
      )
      writeFileSync(join(resourcesDir, NATIVE_WEBVIEW_MANIFEST), JSON.stringify(manifest, null, 2), 'utf8')

      const htmlBody = '<!doctype html><html><body><h1>Hello Native Webview</h1></body></html>'
      writeFileSync(join(viewsDir, 'index.html.gz'), gzipSync(Buffer.from(htmlBody, 'utf8')))
      const voiceManifest = JSON.stringify({ schema: 'test/v1', cues: { intro: 'intro.wav' } })
      writeFileSync(join(viewsDir, 'audio', 'manifest.json.gz'), gzipSync(Buffer.from(voiceManifest, 'utf8')))
      writeFileSync(join(viewsDir, 'images', 'icon.webp'), Buffer.from('RIFF0000WEBP'))

      child = Bun.spawn([binaryPath], {
        env: { ...process.env, HOME: homeDir },
        stdout: 'pipe',
        stderr: 'pipe',
      })

      // Wait for craft-runtime stub to write its arguments (including --url http://127.0.0.1:<port>/?session=<token>).
      let argsLines: string[] = []

      for (let i = 0; i < 60; i++) {
        try {
          const text = readFileSync(argsOut, 'utf8').trim()

          if (text) {
            argsLines = text.split('\n')
            break
          }
        }
        catch {}
        await Bun.sleep(50)
      }

      const urlIdx = argsLines.indexOf('--url')
      expect(urlIdx).toBeGreaterThanOrEqual(0)
      const launchUrl = new URL(argsLines[urlIdx + 1]!)
      const origin = launchUrl.origin
      const token = launchUrl.searchParams.get('session')
      expect(token).toBeTruthy()
      expect(token!.length).toBe(64)

      // 1. Unauthenticated root request must be rejected with 401.
      const unauth = await fetch(`${origin}/`, { redirect: 'manual' })
      expect(unauth.status).toBe(401)

      // 2. Wrong Host header must be rejected with 403 (use raw TCP so fetch doesn't overwrite Host).
      const badHostResp = await new Promise<string>((resolveResp, rejectResp) => {
        Bun.connect({
          hostname: '127.0.0.1',
          port: Number(launchUrl.port),
          socket: {
            open(sock) {
              sock.write('GET / HTTP/1.1\r\nHost: evil.example:80\r\nConnection: close\r\n\r\n')
            },
            data(_sock, data) {
              resolveResp(Buffer.from(data).toString('utf8'))
            },
            error(_sock, err) {
              rejectResp(err)
            },
          },
        }).catch(rejectResp)
      })
      expect(badHostResp).toContain('HTTP/1.1 403 Forbidden')

      // 3. Static asset under /images/ is allowed and marked immutable.
      const assetResp = await fetch(`${origin}/images/icon.webp`)
      expect(assetResp.status).toBe(200)
      expect(assetResp.headers.get('content-type')).toBe('image/webp')
      expect(assetResp.headers.get('cache-control')).toContain('immutable')

      // 4. Exchange one-time launch token for HttpOnly SameSite=Strict cookie.
      const authRedirect = await fetch(launchUrl.toString(), { redirect: 'manual' })
      expect(authRedirect.status).toBe(302)
      expect(authRedirect.headers.get('location')).toBe('/')
      const setCookie = authRedirect.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('stacks_desktop=')
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Strict')
      const cookieHeader = setCookie.split(';')[0]!

      // 5. Reusing the one-time token must fail with 401.
      const replay = await fetch(launchUrl.toString(), { redirect: 'manual' })
      expect(replay.status).toBe(401)

      // 6. Authenticated GET / with gzip serves precompressed .gz bytes.
      const gzResp = await fetch(`${origin}/`, {
        headers: { Cookie: cookieHeader, 'Accept-Encoding': 'gzip' },
        decompress: false,
      })
      expect(gzResp.status).toBe(200)
      expect(gzResp.headers.get('content-encoding')).toBe('gzip')
      const rawGz = Buffer.from(await gzResp.arrayBuffer())
      expect(gunzipSync(rawGz).toString('utf8')).toBe(htmlBody)

      // 7. Authenticated GET / with identity transparently inflates via libz.
      const plainResp = await fetch(`${origin}/`, {
        headers: { Cookie: cookieHeader, 'Accept-Encoding': 'identity' },
        decompress: false,
      })
      expect(plainResp.status).toBe(200)
      expect(plainResp.headers.get('content-encoding')).toBeNull()
      expect(await plainResp.text()).toBe(htmlBody)

      // 8. Built-in /api/desktop/health route.
      const health = await fetch(`${origin}/api/desktop/health`, { headers: { Cookie: cookieHeader } })
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true, app: 'TestApp', version: '2.0.0', mode: 'desktop' })

      // 9. Declarative jsonRoutes.
      const scores = await fetch(`${origin}/api/highscores`, { headers: { Cookie: cookieHeader } })
      expect(scores.status).toBe(200)
      expect(await scores.json()).toEqual({ entries: [{ score: 9001 }], offline: true })

      // 10. Declarative fileAliases (both compressed file match and fallbackJson).
      const aliasHit = await fetch(`${origin}/api/voices/manifest`, { headers: { Cookie: cookieHeader } })
      expect(aliasHit.status).toBe(200)
      expect(await aliasHit.json()).toEqual({ schema: 'test/v1', cues: { intro: 'intro.wav' } })

      const aliasFallback = await fetch(`${origin}/api/missing-alias`, { headers: { Cookie: cookieHeader } })
      expect(aliasFallback.status).toBe(200)
      expect(await aliasFallback.json()).toEqual({ fallback: true })

      // 11. Declarative redirects.
      const redir = await fetch(`${origin}/login`, { headers: { Cookie: cookieHeader }, redirect: 'manual' })
      expect(redir.status).toBe(302)
      expect(redir.headers.get('location')).toBe('/multiplayer')

      // 12. Path traversal outside views/ must be rejected.
      const traversal = await fetch(`${origin}/..%2fwebview-native.json`, { headers: { Cookie: cookieHeader } })
      expect(traversal.status).toBe(404)
    }
    finally {
      if (child) {
        try { child.kill('SIGTERM') } catch {}
        await Promise.race([child.exited, Bun.sleep(2000)])
        try { child.kill('SIGKILL') } catch {}
      }

      rmSync(root, { recursive: true, force: true })
    }
  })
})
