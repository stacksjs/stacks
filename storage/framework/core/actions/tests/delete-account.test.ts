import { test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertIsolatedOk, runIsolated } from '../../testing/src/isolated'

test('account erasure confirms credentials, respects team and billing blockers, and commits revocation and erasure together', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'stacks-delete-account-')))
  try {
    const result = await runIsolated(join(import.meta.dir, 'fixtures/delete-account.ts'), {
      cwd: project,
      preload: [],
      envFile: false,
      timeoutMs: 45_000,
      env: {
        APP_ENV: 'test',
        NODE_ENV: 'test',
        DB_CONNECTION: 'sqlite',
        DB_DATABASE_PATH: join(project, 'fixture.sqlite'),
        STACKS_SKIP_DEFAULT_ROUTES: '1',
      },
    })
    assertIsolatedOk(result, 'account erasure HTTP OK')
  }
  finally {
    await rm(project, { recursive: true, force: true })
  }
}, 50_000)
