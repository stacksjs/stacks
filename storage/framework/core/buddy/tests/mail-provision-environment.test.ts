import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { resolveProvisionEnvironment } from '../src/commands/mail'

/**
 * `mail:provision` reconciles a shared mail server and restarts it, mints DKIM
 * keys, calls ACME and rewrites a zone's MX, SPF, DKIM and DMARC records. It
 * resolved its target as `options.env || APP_ENV || 'production'`, so a bare
 * invocation from a developer machine did all of that against the live server
 * (stacksjs/stacks#2865). The fallback is the bug: nothing about typing no
 * environment at all says production.
 */
describe('mail:provision environment', () => {
  it('takes the explicitly named environment', () => {
    expect(resolveProvisionEnvironment('staging', 'production')).toBe('staging')
    expect(resolveProvisionEnvironment('production', undefined)).toBe('production')
  })

  it('falls back to APP_ENV, which is also something somebody set', () => {
    expect(resolveProvisionEnvironment(undefined, 'staging')).toBe('staging')
  })

  it('refuses to guess when nobody named one', () => {
    expect(resolveProvisionEnvironment(undefined, undefined)).toBeNull()
    expect(resolveProvisionEnvironment('', '')).toBeNull()
    // An env file that sets APP_ENV to nothing is not a vote for production.
    expect(resolveProvisionEnvironment(undefined, '   ')).toBeNull()
  })

  it('never answers production on its own', () => {
    expect(resolveProvisionEnvironment(undefined, undefined)).not.toBe('production')
  })
})

/**
 * `mail:provision --env production` loaded `.env.production` and then read
 * `config.email`, which `@stacksjs/config` had evaluated while buddy started,
 * against the local `.env`. Every env-driven email setting kept its local
 * value: the command published a DMARC record reporting to
 * `no-reply@<app>.localhost`. The target environment's values have to reach
 * the config the provisioning reads.
 *
 * Config and env are process-wide, so this runs in a process of its own, in
 * a project directory of its own.
 */
describe('mail:provision config', () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-mail-provision-'))
  mkdirSync(join(directory, 'config'))
  writeFileSync(join(directory, 'config', 'email.ts'), [
    'export default {',
    '  domain: \'app.test\',',
    '  from: { name: \'App\', address: process.env.MAIL_FROM_ADDRESS || \'unset@app.test\' },',
    '  server: { dmarc: { reportTo: \'support@app.test\' } },',
    '}',
    '',
  ].join('\n'))
  writeFileSync(join(directory, '.env.production'), 'MAIL_FROM_ADDRESS=no-reply@app.test\n')

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('reads email.from.address from the target environment\'s env file', () => {
    const configModule = join(import.meta.dir, '../../config/src/index.ts')
    const mailModule = join(import.meta.dir, '../src/commands/mail.ts')
    const script = [
      `const { config, overridesReady } = await import(${JSON.stringify(configModule)})`,
      // What buddy's startup does: config evaluated against the local env.
      'await overridesReady.catch(() => {})',
      'const before = config.email.from.address',
      `const { loadProvisionEnvironment } = await import(${JSON.stringify(mailModule)})`,
      'const returned = await loadProvisionEnvironment(\'production\', process.cwd())',
      'console.log(JSON.stringify({ before, returned: returned?.from?.address, live: config.email.from.address, dmarc: config.email.server?.dmarc?.reportTo, appEnv: process.env.APP_ENV }))',
      'process.exit(0)',
    ].join('\n')
    const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', script], {
      cwd: directory,
      // The local `.env` buddy started with.
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), MAIL_FROM_ADDRESS: 'no-reply@app.localhost' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    })
    if (child.exitCode !== 0)
      throw new Error(`the child failed (exit ${child.exitCode})\n${child.stderr.toString()}`)
    const result = JSON.parse(child.stdout.toString().trim().split('\n').pop()!)
    expect(result.before).toBe('no-reply@app.localhost')
    expect(result.returned).toBe('no-reply@app.test')
    // What provisionMailTenant and reconcileMailDns read.
    expect(result.live).toBe('no-reply@app.test')
    expect(result.dmarc).toBe('support@app.test')
    expect(result.appEnv).toBe('production')
  }, 90_000)
})
