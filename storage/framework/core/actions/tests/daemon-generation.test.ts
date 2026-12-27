import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generationForPath } from '../src/daemon/generation'
import { generationConfigPath, generationTasks, readGenerationConfig, writeGenerationConfig } from '../src/daemon/generation-config'

describe('generationForPath', () => {
  it('triggers imports for actions, controllers, jobs, listeners, middleware, policies, and validators', () => {
    expect(generationForPath('app/Actions/Auth/LoginAction.ts')).toEqual(['imports'])
    expect(generationForPath('app/Controllers/OrderController.ts')).toEqual(['imports'])
    expect(generationForPath('app/Jobs/SendReceipt.ts')).toEqual(['imports'])
    expect(generationForPath('app/Listeners/SendWelcome.ts')).toEqual(['imports'])
    expect(generationForPath('app/Middleware/EnsureTeam.ts')).toEqual(['imports'])
    expect(generationForPath('app/Policies/PostPolicy.ts')).toEqual(['imports'])
    expect(generationForPath('app/Validators/EmailValidator.ts')).toEqual(['imports'])
    expect(generationForPath('app/Validators.ts')).toEqual(['imports'])
    expect(generationForPath('storage/framework/defaults/app/Validators/SlugValidator.ts')).toEqual(['imports'])
  })

  it('triggers types for SQL and TypeScript migrations and route files', () => {
    expect(generationForPath('database/migrations/20260101-create-posts.sql')).toEqual(['types'])
    expect(generationForPath('database/migrations/20260101-add-tags.ts')).toEqual(['types'])
    expect(generationForPath('routes/api.ts')).toEqual(['types'])
    expect(generationForPath('app/Routes.ts')).toEqual(['types'])
  })

  it('triggers all tasks for models, enums, and config files', () => {
    expect(generationForPath('app/Models/Post.ts')).toEqual(generationTasks)
    expect(generationForPath('app/Enums/Status.ts')).toEqual(generationTasks)
    expect(generationForPath('config/database.ts')).toEqual(generationTasks)
  })

  it('does not wastefully trigger generation for zero-codegen app files or tests/declarations', () => {
    expect(generationForPath('app/Gates.ts')).toEqual([])
    expect(generationForPath('app/Events.ts')).toEqual([])
    expect(generationForPath('app/Middleware.ts')).toEqual([])
    expect(generationForPath('app/Mail/WelcomeMail.ts')).toEqual([])
    expect(generationForPath('app/Commands/SyncCommand.ts')).toEqual([])
    expect(generationForPath('app/Models/Post.test.ts')).toEqual([])
    expect(generationForPath('app/Actions/LoginAction.spec.ts')).toEqual([])
    expect(generationForPath('database/migrations/types.d.ts')).toEqual([])
    expect(generationForPath('routes/api.test-d.ts')).toEqual([])
  })
})

describe('writeGenerationConfig', () => {
  it('writes generation settings while preserving sibling keys in config/buddy.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-gen-config-'))
    try {
      const file = writeGenerationConfig(dir, { enabled: true, autoCommit: true })
      expect(file).toBe(join(dir, generationConfigPath))
      expect(readGenerationConfig(dir)).toEqual({
        tasks: ['imports', 'migrations', 'types'],
        autoCommit: true,
        commitApproval: false,
      })

      writeFileSync(file, JSON.stringify({ customKey: 'keep', generation: { enabled: true, migrations: false } }, null, 2))
      writeGenerationConfig(dir, { enabled: false })
      expect(readGenerationConfig(dir)).toBeNull()
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { customKey?: string, generation?: { enabled?: boolean, migrations?: boolean } }
      expect(saved.customKey).toBe('keep')
      expect(saved.generation?.enabled).toBe(false)
      expect(saved.generation?.migrations).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
