import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { getEnv } from '@stacksjs/env/cli'
import { passwordProtection, resetPasswordProtection } from '@stacksjs/router/password-protection'
import { writeEnvFileEntries } from '../src/env-entries'
import { accessPasswordProblem, createAccessLink, generateAccessPassword, linkLifetime, listEnvironmentProtection, protectionEnvFile } from '../src/protect'

const KEYS = ['APP_ENV', 'APP_KEY', 'APP_ACCESS_PASSWORD', 'DOTENV_PRIVATE_KEY', 'DOTENV_PRIVATE_KEY_STAGING', '__STACKS_ENV_SKIPPED_KEYS__'] as const
const before = Object.fromEntries(KEYS.map(key => [key, process.env[key]]))
let directory = ''

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'protect-'))
  for (const key of KEYS)
    delete process.env[key]
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
  for (const key of KEYS) {
    if (before[key] === undefined)
      delete process.env[key]
    else
      process.env[key] = before[key]
  }
  resetPasswordProtection()
})

describe('buddy protect', () => {
  it('writes to the file that environment is deployed with', () => {
    expect(protectionEnvFile('production', directory)).toBe('.env.production')
    expect(protectionEnvFile('qa', directory)).toBe('.env.qa')
    expect(protectionEnvFile('local', directory)).toBe('.env')
    expect(protectionEnvFile('development', directory)).toBe('.env')
    writeFileSync(join(directory, '.env.development'), '')
    expect(protectionEnvFile('development', directory)).toBe('.env.development')
  })

  it('finds an environment whose file has the short name', async () => {
    writeFileSync(join(directory, '.env'), 'APP_NAME=x\n')
    writeFileSync(join(directory, '.env.dev'), 'APP_NAME=x\n')
    writeFileSync(join(directory, '.env.stage'), 'APP_NAME=x\n')
    expect(protectionEnvFile('development', directory)).toBe('.env.dev')
    const file = protectionEnvFile('staging', directory)
    expect(file).toBe('.env.stage')
    await writeEnvFileEntries({ APP_ACCESS_PASSWORD: 'correct-horse' }, directory, file)
    expect(listEnvironmentProtection(directory, ['staging'])).toEqual([
      { environment: 'stage', file: '.env.stage', hasPassword: true, required: true },
      { environment: 'dev', file: '.env.dev', hasPassword: false, required: false },
    ])
  })

  it('never leaves the password readable in a new environment file', async () => {
    await writeEnvFileEntries({ APP_ACCESS_PASSWORD: 'correct-horse' }, directory, '.env.staging')
    expect(readFileSync(join(directory, '.env.staging'), 'utf8')).not.toContain('correct-horse')
    expect(getEnv('APP_ACCESS_PASSWORD', { file: '.env.staging', cwd: directory }).output).toBe('correct-horse')
  })

  it('reports which environments have one, without a removed one counting', async () => {
    writeFileSync(join(directory, '.env'), 'APP_NAME=x\n')
    writeFileSync(join(directory, '.env.example'), 'APP_ACCESS_PASSWORD=\n')
    writeFileSync(join(directory, '.env.production'), 'APP_NAME=x\n')
    await writeEnvFileEntries({ APP_ACCESS_PASSWORD: 'correct-horse' }, directory, '.env.staging')

    expect(listEnvironmentProtection(directory, ['prod'])).toEqual([
      { environment: 'production', file: '.env.production', hasPassword: false, required: true },
      { environment: 'staging', file: '.env.staging', hasPassword: true, required: false },
      { environment: 'development', file: '.env', hasPassword: false, required: false },
    ])

    await writeEnvFileEntries({ APP_ACCESS_PASSWORD: '' }, directory, '.env.staging')
    expect(listEnvironmentProtection(directory).find(entry => entry.environment === 'staging')?.hasPassword).toBe(false)
  })

  it('generates a password that is hard to guess and easy to read', () => {
    const password = generateAccessPassword()
    expect(password).toMatch(/^[2-9a-hjkmnp-z]{5}(?:-[2-9a-hjkmnp-z]{5}){3}$/)
    expect(generateAccessPassword()).not.toBe(password)
    expect(accessPasswordProblem(password)).toBeUndefined()
  })

  it('turns down a password that would not work', () => {
    expect(accessPasswordProblem('short')).toContain('at least 8')
    expect(accessPasswordProblem('two\nlines of text')).toContain('one line')
    expect(accessPasswordProblem('encrypted:v2:abcdef')).toContain('encrypted')
  })
})

describe('buddy protect:link', () => {
  it('opens the environment it was made for, and no other password\'s', async () => {
    await writeEnvFileEntries({ APP_URL: 'staging.app.test', APP_KEY: 'base64:abc', APP_ACCESS_PASSWORD: 'correct-horse' }, directory, '.env.staging')
    const link = new URL(createAccessLink({ environment: 'staging', directory, expiresIn: 3600, path: '/pricing?plan=pro' }))
    expect(`${link.origin}${link.pathname}`).toBe('https://staging.app.test/pricing')
    expect(link.searchParams.get('plan')).toBe('pro')
    expect(link.href).not.toContain('correct-horse')

    const open = async (password: string): Promise<number | undefined> => {
      Object.assign(process.env, { APP_ENV: 'staging', APP_KEY: 'base64:abc', APP_ACCESS_PASSWORD: password })
      resetPasswordProtection()
      return (await passwordProtection()!.onRequest(new Request(link, { headers: { accept: 'text/html' } })))?.status
    }
    expect(await open('correct-horse')).toBe(303)
    expect(await open('another-password')).toBe(401)
  })

  it('says what is missing', async () => {
    expect(() => createAccessLink({ environment: 'staging', directory, expiresIn: 60 })).toThrow('buddy protect staging')
    await writeEnvFileEntries({ APP_ACCESS_PASSWORD: 'correct-horse' }, directory, '.env.staging')
    expect(() => createAccessLink({ environment: 'staging', directory, expiresIn: 60 })).toThrow('--url')
  })

  it('reads how long it lasts', () => {
    expect(linkLifetime('90m')).toBe(5400)
    expect(linkLifetime('7d')).toBe(604_800)
    for (const bad of ['', '7', 'forever', '0h', '53w', '-1d'])
      expect(() => linkLifetime(bad)).toThrow('a link can last')
  })
})
