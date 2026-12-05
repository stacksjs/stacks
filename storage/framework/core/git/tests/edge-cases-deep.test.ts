import { describe, expect, test } from 'bun:test'
import { gitCredentialEnvironment } from '../src/index'

function runCredentialHelper(env: Record<string, string>, action: string, stdinPayload: string): string {
  // Find the non-empty credential.helper entry
  const count = Number(env.GIT_CONFIG_COUNT)
  let helperScript = ''
  for (let i = 0; i < count; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`] === 'credential.helper' && env[`GIT_CONFIG_VALUE_${i}`])
      helperScript = env[`GIT_CONFIG_VALUE_${i}`]!
  }
  expect(helperScript.startsWith('!')).toBe(true)
  const proc = Bun.spawnSync({
    cmd: ['/bin/sh', '-c', `${helperScript.slice(1)} "$1"`, 'helper', action],
    stdin: new TextEncoder().encode(stdinPayload),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(proc.exitCode).toBe(0)
  return new TextDecoder().decode(proc.stdout)
}

describe('@stacksjs/git deep edge cases', () => {
  test('rejects non-HTTP(S) schemes, embedded credentials, query/fragment, root-only paths, and malformed percent-encoding', () => {
    const base = { username: 'bot', password: 'secret' }
    for (const badUrl of [
      '',
      'not-a-url',
      'ssh://git@github.com/org/repo',
      'file:///tmp/repo',
      'git://github.com/org/repo',
      'https://user:pass@github.com/org/repo',
      'https://user@github.com/org/repo',
      'https://github.com/org/repo?token=1',
      'https://github.com/org/repo#frag',
      'https://github.com/',
      'https://github.com/.git',
      'https://github.com/.git///',
      'https://github.com/%E0%A4%A',
      'https://github.com/org/repo%0Ainjected',
      'https://github.com/org/repo%0Dinjected',
      'https://github.com/org/repo%00null',
    ]) {
      expect(() => gitCredentialEnvironment({ ...base, url: badUrl })).toThrow(TypeError)
    }
  })

  test('rejects empty, multiline, or null-byte credentials', () => {
    const url = 'https://github.com/stacksjs/stacks'
    expect(() => gitCredentialEnvironment({ url, username: '', password: 'ok' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment({ url, username: 'ok', password: '' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment({ url, username: 'u\npassword=evil', password: 'ok' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment({ url, username: 'ok', password: 'p\r\n' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment({ url, username: 'ok', password: 'p\0x' })).toThrow(TypeError)
  })

  test('validates baseEnvironment GIT_CONFIG_COUNT integrity strictly', () => {
    const opts = { url: 'https://github.com/stacksjs/stacks', username: 'u', password: 'p' }
    expect(() => gitCredentialEnvironment(opts, { GIT_CONFIG_COUNT: '' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment(opts, { GIT_CONFIG_COUNT: '-1' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment(opts, { GIT_CONFIG_COUNT: '1.5' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment(opts, { GIT_CONFIG_COUNT: 'abc' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment(opts, { GIT_CONFIG_COUNT: '1' })).toThrow(TypeError)
    expect(() => gitCredentialEnvironment(opts, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name' })).toThrow(TypeError)

    // Existing valid entries are preserved and appended after
    const env = gitCredentialEnvironment(opts, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Chris',
    })
    expect(Number(env.GIT_CONFIG_COUNT)).toBeGreaterThan(1)
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined()
    expect(env.GIT_CONFIG_KEY_1).toBe('credential.helper')
    expect(env.GIT_CONFIG_VALUE_1).toBe('')
  })

  test('shell credential helper scopes strictly by protocol, host (case & default port), path, percent-encoding, and action', () => {
    const env = gitCredentialEnvironment({
      url: 'https://GITHUB.COM:443/org/my%20repo.git///',
      username: 'x-token',
      password: 's3cr3t$VALUE`$(id)`',
    })

    // Never leaks password into any GIT_CONFIG_VALUE_*
    for (const [k, v] of Object.entries(env)) {
      if (k.startsWith('GIT_CONFIG_'))
        expect(v).not.toContain('s3cr3t')
    }

    // Matching host with uppercase + default port + percent-encoded path + .git suffix
    const ok = runCredentialHelper(
      env,
      'get',
      'protocol=https\nhost=GitHub.Com:443\npath=org/my%20repo.git\n\n',
    )
    expect(ok).toBe('username=x-token\npassword=s3cr3t$VALUE`$(id)`\n\n')

    // Non-get actions return nothing
    expect(runCredentialHelper(env, 'store', 'protocol=https\nhost=github.com\npath=org/my%20repo\n\n')).toBe('')
    expect(runCredentialHelper(env, 'erase', 'protocol=https\nhost=github.com\npath=org/my%20repo\n\n')).toBe('')

    // Wrong protocol, wrong host, wrong port, wrong repo, or control-byte percent-encoding return nothing
    expect(runCredentialHelper(env, 'get', 'protocol=http\nhost=github.com\npath=org/my%20repo\n\n')).toBe('')
    expect(runCredentialHelper(env, 'get', 'protocol=https\nhost=evil.com\npath=org/my%20repo\n\n')).toBe('')
    expect(runCredentialHelper(env, 'get', 'protocol=https\nhost=github.com:8443\npath=org/my%20repo\n\n')).toBe('')
    expect(runCredentialHelper(env, 'get', 'protocol=https\nhost=github.com\npath=org/other\n\n')).toBe('')
    expect(runCredentialHelper(env, 'get', 'protocol=https\nhost=github.com\npath=org/my%00repo\n\n')).toBe('')
    expect(runCredentialHelper(env, 'get', 'protocol=https\nhost=github.com\npath=org/my%0arepo\n\n')).toBe('')
  })

  test('disables redirects for both canonical and raw URL forms with and without .git', () => {
    const env = gitCredentialEnvironment({
      url: 'https://git.example.com:8443/team/my%20app.git',
      username: 'bot',
      password: 'tok',
    })
    const keys = Object.entries(env)
      .filter(([k]) => k.startsWith('GIT_CONFIG_KEY_'))
      .map(([, v]) => v)

    expect(keys).toContain('http.https://git.example.com:8443/team/my%20app.followRedirects')
    expect(keys).toContain('http.https://git.example.com:8443/team/my%20app.git.followRedirects')
  })
})
