/**
 * `loadDeploymentEnvironment` puts a deployed environment's env file into
 * the process, over what was there. Every command that acts on a deployed
 * environment goes through it: the deploy, a rollback, a preview, and
 * `cloud:harden --env`.
 *
 * It changes `process.env`, and the env layer remembers which file it
 * loaded, so each case runs in a process of its own, in a project directory
 * of its own. Every credential here is made up and opens nothing.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const helper = join(import.meta.dir, '../src/deploy-environment.ts')
const KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'APP_NAME'] as const

const SHELL_KEY_ID = 'AKIAFAKEFAKEFAKEFAKE'
const FILE_KEY_ID = 'AKIASTAGINGFAKEFAKE0'

describe('loadDeploymentEnvironment', () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-deploy-environment-'))
  // A deployed environment with static credentials of its own.
  writeFileSync(join(directory, '.env.staging'), `APP_NAME=staging-app\nAWS_ACCESS_KEY_ID=${FILE_KEY_ID}\nAWS_SECRET_ACCESS_KEY=file-secret\n`)
  // One whose credentials are not in its file: they come from the shell or the CI runner.
  writeFileSync(join(directory, '.env.qa'), 'APP_NAME=qa-app\n')
  // One that carries temporary credentials, token and all.
  writeFileSync(join(directory, '.env.sandbox'), `AWS_ACCESS_KEY_ID=${FILE_KEY_ID}\nAWS_SECRET_ACCESS_KEY=file-secret\nAWS_SESSION_TOKEN=file-token\n`)

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  /** Load `environment` in a process whose shell holds `shell`, and report what the process holds afterwards. */
  function load(environment: string, shell: Record<string, string> = {}) {
    const script = [
      `const { loadDeploymentEnvironment } = await import(${JSON.stringify(helper)})`,
      `const found = await loadDeploymentEnvironment(${JSON.stringify(environment)}, { projectRoot: process.cwd() })`,
      `console.log(JSON.stringify({ found, env: Object.fromEntries(${JSON.stringify(KEYS)}.map(key => [key, process.env[key] ?? null])) }))`,
    ].join('\n')
    const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', script], {
      cwd: directory,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), ...shell },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (child.exitCode !== 0)
      throw new Error(`the loader failed (exit ${child.exitCode})\n${child.stderr.toString()}`)
    return JSON.parse(child.stdout.toString().trim().split('\n').pop()!) as { found: boolean, env: Record<typeof KEYS[number], string | null> }
  }

  const shell = { APP_NAME: 'shell-app', AWS_ACCESS_KEY_ID: SHELL_KEY_ID, AWS_SECRET_ACCESS_KEY: 'shell-secret' }

  it('puts the environment\'s values over what the shell had', () => {
    const { found, env } = load('staging', shell)
    expect(found).toBe(true)
    expect(env).toEqual({ APP_NAME: 'staging-app', AWS_ACCESS_KEY_ID: FILE_KEY_ID, AWS_SECRET_ACCESS_KEY: 'file-secret', AWS_SESSION_TOKEN: null })
  }, 30_000)

  it('says the project has no such file, and changes nothing', () => {
    const { found, env } = load('preview', { ...shell, AWS_SESSION_TOKEN: 'shell-token' })
    expect(found).toBe(false)
    expect(env).toEqual({ ...shell, AWS_SESSION_TOKEN: 'shell-token' })
  }, 30_000)

  it('does not send a session token left in the shell with the access key the file brings', () => {
    // Temporary credentials in the shell: a key, a secret and the token issued with them.
    const { env } = load('staging', { ...shell, AWS_SESSION_TOKEN: 'shell-token' })
    expect(env.AWS_ACCESS_KEY_ID).toBe(FILE_KEY_ID)
    // The token belonged to the shell's key. With the file's key, AWS would refuse the pair.
    expect(env.AWS_SESSION_TOKEN).toBeNull()
  }, 30_000)

  it('keeps the shell\'s whole credential when the file brings none', () => {
    const { found, env } = load('qa', { ...shell, AWS_SESSION_TOKEN: 'shell-token' })
    expect(found).toBe(true)
    expect(env).toEqual({ APP_NAME: 'qa-app', AWS_ACCESS_KEY_ID: SHELL_KEY_ID, AWS_SECRET_ACCESS_KEY: 'shell-secret', AWS_SESSION_TOKEN: 'shell-token' })
  }, 30_000)

  it('takes a token the file brings with its own key', () => {
    const { env } = load('sandbox', { ...shell, AWS_SESSION_TOKEN: 'shell-token' })
    expect(env).toMatchObject({ AWS_ACCESS_KEY_ID: FILE_KEY_ID, AWS_SECRET_ACCESS_KEY: 'file-secret', AWS_SESSION_TOKEN: 'file-token' })
  }, 30_000)
})
