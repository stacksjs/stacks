import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

/**
 * Build `@stacksjs/defaults` where nobody has yet: a fresh clone or git
 * worktree. A test that installs feature migrations copies them out of the
 * built package, and there it failed on a missing directory that had nothing
 * to do with the change under test. Takes about a second, once.
 */
export function buildDefaultsPackage(): void {
  const directory = join(import.meta.dir, '../../../defaults')
  if (existsSync(join(directory, 'project/database/migrations')))
    return

  const { exitCode, stderr } = Bun.spawnSync([process.execPath, 'build.ts'], { cwd: directory, stdout: 'ignore', stderr: 'pipe' })
  if (exitCode !== 0)
    throw new Error(`Could not build @stacksjs/defaults: ${stderr.toString()}`)
}
