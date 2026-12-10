import { test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertIsolatedOk, runIsolated } from '../../testing/src/isolated'

test('generated API and dashboard persist one audit entry per model read', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'stacks-model-read-audit-')))
  try {
    const result = await runIsolated(join(import.meta.dir, 'fixtures/model-read-audit.ts'), {
      cwd: project,
      preload: [],
      envFile: false,
      timeoutMs: 60_000,
      env: {
        APP_ENV: 'test',
        NODE_ENV: 'test',
        DB_CONNECTION: 'sqlite',
        DB_DATABASE_PATH: join(project, 'fixture.sqlite'),
        STACKS_SKIP_DEFAULT_ROUTES: '1',
        STACKS_MODEL_APIS: 'AuditedNote,PlainNote,MedicalNote,DisabledNote,Folder',
      },
    })
    assertIsolatedOk(result, 'model read audits OK')
  }
  finally {
    await rm(project, { recursive: true, force: true })
  }
}, 65_000)
