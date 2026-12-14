import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planNativeLibraryRelease } from '../src/library/release-plan'

describe('planNativeLibraryRelease for minimal apps without config/library.ts', () => {
  it('returns undefined as a clean no-op when the app has no config/library.ts', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'stacks-minimal-no-library-'))
    try {
      const plan = await planNativeLibraryRelease({ cwd: appDir })
      expect(plan).toBeUndefined()
    }
    finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })
})
