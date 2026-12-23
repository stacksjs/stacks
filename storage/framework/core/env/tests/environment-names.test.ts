import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { encryptEnv, environmentKey, resolveEnvFile } from '../src'
import { declaredEnvironmentName, environmentFileName, withDeployedEnvironmentNames } from '../src/environment-names'
import { environmentFiles, loadEnv } from '../src/plugin'

let directory = ''
const write = (file: string, content = ''): void => writeFileSync(join(directory, file), content)

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'environment-names-'))
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
  delete process.env.ENVIRONMENT_NAMES_PROBE
})

describe('the name an environment is deployed under', () => {
  it('keeps stage for a project that declares it, however it was typed', () => {
    expect(declaredEnvironmentName('stage', ['production', 'stage'])).toBe('stage')
    expect(declaredEnvironmentName('staging', ['production', 'stage'])).toBe('stage')
    expect(declaredEnvironmentName('Stage', ['production', 'staging'])).toBe('staging')
    expect(declaredEnvironmentName('stage')).toBe('staging')
    // Two environments, as they were before either name reached the other.
    expect(declaredEnvironmentName('stage', ['stage', 'staging'])).toBe('stage')
    expect(declaredEnvironmentName('staging', ['stage', 'staging'])).toBe('staging')
  })

  it('deploys dev and prod under their long names', () => {
    expect(declaredEnvironmentName('dev', ['dev'])).toBe('development')
    expect(declaredEnvironmentName('prod', ['prod'])).toBe('production')
    expect(declaredEnvironmentName('qa', ['qa'])).toBe('qa')
  })

  it('reads a config that declares them short', () => {
    const config = { project: { slug: 'x' }, environments: { prod: { region: 'eu-west-1' }, dev: { type: 'dev', domainPrefix: 'dev', region: 'a' }, development: { region: 'b' }, stage: { domainPrefix: 'stage' } } }
    expect(withDeployedEnvironmentNames(config)).toEqual({
      project: { slug: 'x' },
      environments: {
        stage: { domainPrefix: 'stage' },
        production: { type: 'production', region: 'eu-west-1' },
        development: { type: 'development', domainPrefix: 'dev', region: 'b' },
      },
    } as any)
    const long = { environments: { production: {} } }
    expect(withDeployedEnvironmentNames(long)).toBe(long)
    expect(withDeployedEnvironmentNames(undefined)).toBeUndefined()
  })
})

describe('the env file of an environment', () => {
  it('is the one that exists, under either spelling', () => {
    expect(environmentFileName('staging', directory)).toBe('.env.staging')
    write('.env.stage')
    expect(environmentFileName('staging', directory)).toBe('.env.stage')
    expect(environmentFileName('stage', directory)).toBe('.env.stage')
    write('.env.staging')
    expect(environmentFileName('staging', directory)).toBe('.env.staging')
    expect(environmentFileName('qa', directory)).toBe('.env.qa')
  })

  it('is the same one buddy env:set writes and the app loads', () => {
    write('.env')
    write('.env.stage')
    write('.env.stage.local')
    expect(resolveEnvFile(undefined, 'staging', directory)).toBe('.env.stage')
    expect(environmentFiles('staging', directory)).toEqual(['.env', '.env.stage', '.env.stage.local'])
  })

  it('opens with the key it was encrypted under', () => {
    write('.env.stage', 'ENVIRONMENT_NAMES_PROBE=opened\n')
    expect(encryptEnv({ file: '.env.stage', cwd: directory }).success).toBe(true)
    expect(readFileSync(join(directory, '.env.stage'), 'utf8')).not.toContain('opened')
    loadEnv({ path: '.env.stage', env: 'staging', keysFile: '.env.keys', cwd: directory, quiet: true })
    expect(process.env.ENVIRONMENT_NAMES_PROBE).toBe('opened')
  })

  it('prefers the key of the name that was asked for', () => {
    expect(environmentKey({ DOTENV_PRIVATE_KEY_STAGE: 'short', DOTENV_PRIVATE_KEY_STAGING: 'long' }, 'staging')).toBe('long')
    expect(environmentKey({ DOTENV_PRIVATE_KEY_STAGE: 'short' }, 'staging')).toBe('short')
    expect(environmentKey({ DOTENV_PRIVATE_KEY_STAGING: 'long' }, 'qa')).toBeUndefined()
  })
})
