import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSoftwareUpdate, startSoftwareRestart } from '../../storage/framework/core/actions/src/dev/dashboard-software-update-job'
import {
  parseEnvironmentEntries,
  readEnvironmentFile,
  updateEnvironmentFile,
  validateEnvironmentFile,
} from '../../storage/framework/defaults/app/Actions/Dashboard/Infrastructure/environment-file'

const ROOT = join(import.meta.dir, '../..')
let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'stacks-r3-ops-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('Phase 2a: operations, .env, subprocess, deploy script, and software update hardening', () => {
  it('parses escaped backslashes without corruption and validates multiline PEM .env values', () => {
    const escaped = parseEnvironmentEntries('ESCAPED="\\\\n"\nNEWLINE="a\\nb"\nQUOTE="a\\"b"\n')
    expect(escaped.ESCAPED).toBe('\\n')
    expect(escaped.NEWLINE).toBe('a\nb')
    expect(escaped.QUOTE).toBe('a"b')

    const pem = [
      'APP_NAME=Stacks',
      'JWT_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ==',
      '-----END PRIVATE KEY-----"',
      'APP_ENV=local',
    ].join('\n')
    expect(validateEnvironmentFile(pem)).toEqual([])
    expect(parseEnvironmentEntries(pem).JWT_PRIVATE_KEY).toContain('BEGIN PRIVATE KEY')
    expect(parseEnvironmentEntries(pem).APP_ENV).toBe('local')

    const unterminated = 'APP_NAME="unterminated\nNEXT=1'
    expect(validateEnvironmentFile(unterminated)).toEqual([
      { line: 1, message: 'Unterminated quoted value.' },
    ])
  })

  it('serializes concurrent .env saves so a second stale writer gets a conflict instead of overwriting', async () => {
    const envOptions = {
      envPath: join(tempDir, '.env'),
      backupPath: join(tempDir, '.env.backup'),
    }
    const initial = await readEnvironmentFile(envOptions)
    const [first, second] = await Promise.all([
      updateEnvironmentFile('APP_NAME=First\n', initial.revision, envOptions),
      updateEnvironmentFile('APP_NAME=Second\n', initial.revision, envOptions),
    ])

    const successes = [first, second].filter(res => Boolean(res.state))
    const conflicts = [first, second].filter(res => res.conflict === true)
    expect(successes.length).toBe(1)
    expect(conflicts.length).toBe(1)
  })

  it('creates missing parent dirs in startSoftwareRestart and reads cleanly in WAL mode', () => {
    const dbPath = join(tempDir, 'nested/state/status.sqlite')
    expect(startSoftwareRestart(dbPath, 'missing-id')).toBeNull()
    expect(readSoftwareUpdate(dbPath)).toBeNull()
  })

  it('enforces mutexes, sanitized errors, required revision, 422 silence validation, and process-group reaping', () => {
    const migrations = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Operations/migration-operations.ts'), 'utf8')
    expect(migrations).toContain('migrationApplyInFlight')
    expect(migrations).not.toContain('throw new MigrationOperationError(result.stderr.trim()')

    const scheduler = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Operations/scheduler-operations.ts'), 'utf8')
    expect(scheduler).toContain('runningScheduledTasks')
    expect(scheduler).not.toContain('throw new SchedulerOperationError(result.stderr.trim()')

    const incident = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Operations/IncidentUpdateAction.ts'), 'utf8')
    expect(incident.indexOf('A future silence expiry is required.')).toBeLessThan(incident.indexOf('trackOperatorOperation('))

    const deployScript = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Deployments/UpdateDeployScript.ts'), 'utf8')
    expect(deployScript).toContain("typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)")

    const subprocess = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/dashboard-subprocess.ts'), 'utf8')
    expect(subprocess).not.toContain('if (child.exitCode === null)')

    const commandRun = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Infrastructure/command-run.ts'), 'utf8')
    expect(commandRun).toContain("signalGroup('SIGKILL')")
  })
})
