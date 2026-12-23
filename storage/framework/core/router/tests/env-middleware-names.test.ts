import { afterEach, describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import EnvMiddleware from '../../../defaults/app/Middleware/Env'
import EnvNotStaging from '../../../defaults/app/Middleware/EnvNotStaging'
import EnvStaging from '../../../defaults/app/Middleware/EnvStaging'

// Read through `config` each time: the section object is replaced once the
// app's own config files are layered in.
const settings = config as unknown as { app: { env?: string } }
const original = settings.app.env

afterEach(() => { settings.app.env = original })

async function passes(middleware: { handle: (...args: any[]) => unknown }, env: string): Promise<boolean> {
  settings.app.env = env
  try {
    await middleware.handle({} as any)
    return true
  }
  catch {
    return false
  }
}

describe('the environment middleware', () => {
  test('knows staging by both of its names', async () => {
    for (const env of ['staging', 'stage']) {
      expect(await passes(EnvStaging, env)).toBe(true)
      // The one that failed open: a route kept off staging was served there.
      expect(await passes(EnvNotStaging, env)).toBe(false)
      expect(await passes(EnvMiddleware, env)).toBe(true)
    }
    expect(await passes(EnvNotStaging, 'production')).toBe(true)
  })
})
