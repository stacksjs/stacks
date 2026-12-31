import type { DebugbarConfig } from '@stacksjs/types'
import type { DebugbarRuntime } from '../src/runtime'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootDebugbar, shutdownDebugbar } from '../src/runtime'

export const LOCAL = { env: { APP_ENV: 'local' }, appEnv: 'local' } as const
export const PRODUCTION = { env: { APP_ENV: 'production' }, appEnv: 'production' } as const

const directories: string[] = []

export function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-debugbar-'))
  directories.push(directory)
  return directory
}

/** Boot against a throwaway storage directory, as a local development process. */
export function bootLocal(process: 'api' | 'views' = 'api', config: DebugbarConfig = {}): DebugbarRuntime {
  const runtime = bootDebugbar(process, {
    ...LOCAL,
    config: { ...config, storage: { path: temporaryDirectory(), ...config.storage } },
  })
  if (!runtime)
    throw new Error('The debugbar did not boot in a local environment.')

  return runtime
}

export function teardown(): void {
  shutdownDebugbar()
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true })
}

/** Wait for a finished request's record to reach disk. */
export async function recordOf(runtime: DebugbarRuntime, id: string): Promise<import('../src/types').DebugbarRecord> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const record = await runtime.store.read(id)
    if (record)
      return record

    await new Promise(resolve => setTimeout(resolve, 10))
  }

  throw new Error(`No record ${id} was written.`)
}
