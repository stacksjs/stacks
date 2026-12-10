import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeypair, getEnv } from '@stacksjs/env'
import { decrypt, openSealed, seal } from '@stacksjs/security'
import { generateAppKey } from '@stacksjs/security/key'
import { runIsolated } from '@stacksjs/testing/isolated'
import { reencryptAttribute } from '@stacksjs/orm'

const cli = join(import.meta.dir, '../src/cli.ts')
const seed = join(import.meta.dir, 'fixtures/app-key-rotation-seed.ts')
const checkout = join(import.meta.dir, '../../../../..')

async function projectFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-app-key-rotation-'))
  await mkdir(join(directory, 'app/Models'), { recursive: true })
  await mkdir(join(directory, 'config'))
  await symlink(join(checkout, 'node_modules'), join(directory, 'node_modules'), 'junction')
  await writeFile(join(directory, 'bunfig.toml'), 'preload = []\n')
  await writeFile(join(directory, 'package.json'), '{"name":"app-key-rotation-fixture","private":true}')
  await writeFile(join(directory, 'config/app.ts'), 'export default {}')
  await writeFile(join(directory, 'app/Models/Patient.ts'), 'export default { name: "Patient", table: "patients", attributes: { diagnosis: { encrypted: true } } }')
  return directory
}

function keyFromFile(directory: string, name: string, file = '.env'): string {
  const result = getEnv(name, { cwd: directory, file })
  expect(result.success, result.error).toBe(true)
  return result.output!
}

test('key:rotate keeps the old secrets readable; key:reencrypt rewrites each stored format and is idempotent', async () => {
  const directory = await projectFixture()
  const old = generateAppKey()
  const existingPrevious = generateAppKey()
  const file = join(directory, 'database.sqlite')
  const base = { cwd: directory, envFile: false, timeoutMs: 15_000 } as const
  const env = { DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: file, APP_ENV: 'local', APP_KEY: old, APP_PREVIOUS_KEYS: existingPrevious }
  const buddy = (args: string[], variables = env) => runIsolated(cli, { ...base, env: variables, args })
  try {
    await writeFile(join(directory, '.env'), `# local settings\nAPP_KEY=${old}\nAPP_PREVIOUS_KEYS=${existingPrevious}\nAPP_NAME=Fixture\n`)
    const seeded = await runIsolated(seed, { ...base, env })
    expect(seeded.code, seeded.stderr).toBe(0)
    const rotated = await buddy(['key:rotate'])
    expect(rotated.code, rotated.stdout + rotated.stderr).toBe(0)
    const current = keyFromFile(directory, 'APP_KEY')
    expect(current).not.toEqual(old)
    expect(keyFromFile(directory, 'APP_PREVIOUS_KEYS')).toBe(`${old},${existingPrevious}`)
    expect(await readFile(join(directory, '.env'), 'utf8')).toContain('APP_NAME=Fixture')
    expect(rotated.stdout + rotated.stderr).not.toContain(old)
    expect(rotated.stdout + rotated.stderr).not.toContain(current)

    const database = new Database(file)
    try {
      const read = () => ({
        attribute: database.query<{ diagnosis: string }, []>('SELECT diagnosis FROM patients WHERE id = 1').get()!.diagnosis,
        twoFactor: database.query<{ two_factor_secret: string }, []>('SELECT two_factor_secret FROM users WHERE id = 1').get()!.two_factor_secret,
        webhook: database.query<{ secret: string, previous_secret: string }, []>('SELECT secret, previous_secret FROM outbound_webhook_endpoints').get()!,
      })
      const before = read()
      expect(await decrypt(before.webhook.secret, { key: current, previousKeys: [old] })).toBe('current webhook secret')
      const variables = { ...env, APP_KEY: current, APP_PREVIOUS_KEYS: keyFromFile(directory, 'APP_PREVIOUS_KEYS') }
      const dry = await buddy(['key:reencrypt', '--dry-run'], variables)
      expect(dry.code, dry.stdout + dry.stderr).toBe(0)
      expect(dry.stdout).toContain('patients.diagnosis: 1 would be rewritten')
      expect(read()).toEqual(before)

      const rewritten = await buddy(['key:reencrypt'], variables)
      expect(rewritten.code, rewritten.stdout + rewritten.stderr).toBe(0)
      expect(rewritten.stdout).toContain('0 value(s) remain.')
      const after = read()
      expect(after.attribute).not.toEqual(before.attribute)
      expect(reencryptAttribute(after.attribute, current, [])).toBeUndefined()
      expect(await openSealed(after.twoFactor, current)).toBe('old TOTP secret')
      expect(await decrypt(after.webhook.secret, current)).toBe('current webhook secret')
      expect(await decrypt(after.webhook.previous_secret, current)).toBe('older webhook secret')
      expect(database.query('SELECT diagnosis FROM patients WHERE id = 2').get()).toEqual({ diagnosis: 'legacy plaintext' })
      expect(database.query('SELECT two_factor_secret FROM users WHERE id = 2').get()).toEqual({ two_factor_secret: 'legacy TOTP' })
      expect(rewritten.stdout + rewritten.stderr).not.toContain('old TOTP secret')

      const retry = await buddy(['key:reencrypt'], { ...variables, APP_PREVIOUS_KEYS: '' })
      expect(retry.code, retry.stdout + retry.stderr).toBe(0)
      expect(read()).toEqual(after)

      const unknown = await seal('unavailable', generateAppKey())
      database.run('INSERT INTO users VALUES (3, ?)', [unknown])
      const incomplete = await buddy(['key:reencrypt'], variables)
      expect(incomplete.code).not.toBe(0)
      expect(incomplete.stdout).toContain('users.two_factor_secret: 0 rewritten, 1 remaining.')
      expect(database.query('SELECT two_factor_secret FROM users WHERE id = 3').get()).toEqual({ two_factor_secret: unknown })
    }
    finally { database.close() }
  }
  finally { await rm(directory, { recursive: true, force: true }) }
}, 90_000)

test('key:rotate preserves the env encryption keypair and refuses an unreadable production file', async () => {
  const directory = await projectFixture()
  try {
    const old = generateAppKey()
    const previous = generateAppKey()
    const pair = generateKeypair()
    const { encryptValue } = await import('@stacksjs/env/crypto')
    const file = join(directory, '.env.production')
    const original = `DOTENV_PUBLIC_KEY_PRODUCTION="${pair.publicKey}"\nAPP_KEY="${encryptValue(old, pair.publicKey)}"\nAPP_PREVIOUS_KEYS="${encryptValue(previous, pair.publicKey)}"\nAPP_NAME=Fixture\n`
    await writeFile(file, original)
    const rotate = (privateKey?: string) => runIsolated(cli, {
      cwd: directory,
      args: ['key:rotate', '--env', 'production'],
      env: { DOTENV_PRIVATE_KEY: undefined, DOTENV_PRIVATE_KEY_PRODUCTION: privateKey },
      envFile: false,
      timeoutMs: 15_000,
    })
    const refusal = await rotate()
    expect(refusal.code).not.toBe(0)
    expect(await readFile(file, 'utf8')).toBe(original)
    const success = await rotate(pair.privateKey)
    expect(success.code, success.stdout + success.stderr).toBe(0)
    const updated = await readFile(file, 'utf8')
    expect(updated).toContain(pair.publicKey)
    expect(updated).not.toContain(old)
    expect(updated).not.toContain(previous)
    await writeFile(join(directory, '.env.keys'), `DOTENV_PRIVATE_KEY_PRODUCTION=${pair.privateKey}\n`, { mode: 0o600 })
    expect(keyFromFile(directory, 'APP_KEY', '.env.production')).not.toEqual(old)
    expect(keyFromFile(directory, 'APP_PREVIOUS_KEYS', '.env.production')).toBe(`${old},${previous}`)
  }
  finally { await rm(directory, { recursive: true, force: true }) }
}, 40_000)
