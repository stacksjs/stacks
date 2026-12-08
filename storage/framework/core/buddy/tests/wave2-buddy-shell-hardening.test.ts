import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSafeDeploySlug } from '../src/commands/deploy'
import { hetznerTarget, sshCliArgs } from '../src/commands/deploy-ssh-target'
import { developmentBrowserCommand } from '../src/commands/dev'
import { sanitizeCachedImageFilename } from '../src/commands/server'
import { hashMailUserPassword } from '../src/mail-users'

describe('Wave 2 Buddy & Shell Hardening (#101–#102, #104–#107, #110, #112, #114, #120, #125, #127, #130–#131)', () => {
  it('#101 & #106: sanitizeCachedImageFilename strips traversal and shell metacharacters', () => {
    const sanitized = sanitizeCachedImageFilename('https://example.test/img/$(whoami)`id`.img.xz?token=1', 'pi')
    expect(sanitized).toMatch(/^[A-Za-z0-9._-]+\.img\.xz$/)
    expect(sanitized).not.toContain('$')
    expect(sanitized).not.toContain('`')
    expect(sanitizeCachedImageFilename('https://example.test/../../evil.img', 'pi')).toBe('evil.img')
    expect(sanitizeCachedImageFilename('https://example.test/', 'ubuntu-24.04')).toBe('ubuntu-24.04.img.xz')
  })

  it('#102: assertSafeDeploySlug accepts valid slugs and rejects shell injection payloads', () => {
    expect(assertSafeDeploySlug('my-app_01')).toBe('my-app_01')
    expect(() => assertSafeDeploySlug('app; rm -rf /')).toThrow(/Unsafe project slug/)
    expect(() => assertSafeDeploySlug('../etc/passwd')).toThrow(/Unsafe project slug/)
    expect(() => assertSafeDeploySlug('app$(id)')).toThrow(/Unsafe project slug/)
  })

  it('#104: sshCliArgs enforces StrictHostKeyChecking=yes for pinned targets and blocks option injection', () => {
    const pinned = { ...hetznerTarget('10.0.0.5'), hostKey: 'pin' as const }
    const args = sshCliArgs(pinned)
    expect(args).toContain('StrictHostKeyChecking=yes')
    expect(args).not.toContain('StrictHostKeyChecking=accept-new')
    expect(args.slice(-2)).toEqual(['--', 'root@10.0.0.5'])

    expect(() => sshCliArgs({ ...hetznerTarget('-oProxyCommand=id') })).toThrow(/Invalid SSH host/)
    expect(() => sshCliArgs({ ...hetznerTarget('10.0.0.5'), user: '-oProxyCommand=id' })).toThrow(/Invalid SSH username/)
  })

  it('#105: hashMailUserPassword produces distinct salted scrypt hashes for identical passwords', () => {
    const h1 = hashMailUserPassword('correct-horse-battery-staple')
    const h2 = hashMailUserPassword('correct-horse-battery-staple')
    expect(h1).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/)
    expect(h2).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/)
    expect(h1).not.toBe(h2)
  })

  it('#120: developmentBrowserCommand uses rundll32 on Windows and rejects non-HTTP(S) schemes', () => {
    expect(developmentBrowserCommand('https://app.localhost/a?x=1&y=2', 'win32')).toEqual([
      'rundll32',
      'url.dll,FileProtocolHandler',
      'https://app.localhost/a?x=1&y=2',
    ])
    expect(() => developmentBrowserCommand('file:///etc/passwd', 'darwin')).toThrow(/non-HTTP\(S\)/i)
    expect(() => developmentBrowserCommand('javascript:alert(1)', 'linux')).toThrow(/non-HTTP\(S\)/i)
    expect(() => developmentBrowserCommand('not a url', 'win32')).toThrow(/invalid browser URL/i)
  })

  it('#130: buddy.plugin.zsh passes syntax check (zsh -n), forwards "$@" in shorthands, and wires completions', () => {
    const pluginPath = join(import.meta.dir, '../../shell/src/buddy.plugin.zsh')
    const content = readFileSync(pluginPath, 'utf8')
    expect(content).toContain('buddy install "$@"')
    expect(content).toContain('buddy test "$@"')
    expect(content).toContain('buddy upgrade "$@"')
    expect(content).toContain('bun run build "$@"')
    expect(content).toContain('compdef _buddy_add_completion buddy bud stacks b')

    const syntax = Bun.spawnSync(['zsh', '-n', pluginPath], { stdout: 'pipe', stderr: 'pipe' })
    expect(syntax.exitCode).toBe(0)
  })
})
