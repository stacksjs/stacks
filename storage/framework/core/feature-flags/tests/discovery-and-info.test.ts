import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeatureRolloutRefusedError } from '../src/errors'
import { createFeatureFlags } from '../src/manager'

const dirs: string[] = []
async function featureDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'stacks-features-ready-'))
  dirs.push(dir)
  for (const [file, source] of Object.entries(files)) await writeFile(join(dir, file), source)
  return dir
}

afterAll(async () => {
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
})

describe('discovery before the first read', () => {
  it('registers app/Features-style definitions, with their description and rollout policy', async () => {
    const dir = await featureDir({
      'InternalAccount.ts': `export default {
        name: 'internal-account',
        description: 'Our own apps: metered, never billed.',
        rollout: false,
        resolve: () => false,
      }`,
      'NewTiles.ts': `export default class NewTiles {
        static description = 'The new tile style.'
        resolve() { return true }
      }`,
    })
    const flags = createFeatureFlags({ discover: dir })
    expect(flags.defined('internal-account')).toBe(false)

    expect(await flags.value('new-tiles', 'team-1')).toBe(true)
    expect(await flags.flags()).toEqual([
      { name: 'internal-account', description: 'Our own apps: metered, never billed.', rollout: false },
      { name: 'new-tiles', description: 'The new tile style.', rollout: true },
    ])
  })

  it('lists flags without a read first, and refuses a rollout of a flag defined without one', async () => {
    const dir = await featureDir({
      'internal.ts': `export const internal = { name: 'internal-account', rollout: false, resolve: () => false }`,
    })
    const flags = createFeatureFlags({ discover: dir })
    await expect(flags.rollout('internal-account', 10)).rejects.toThrow(FeatureRolloutRefusedError)
    expect(await flags.rolloutOf('internal-account')).toBeNull()
    // A decision for one scope is still allowed.
    await flags.activate('internal-account', true, 'team-1')
    expect(await flags.active('internal-account', 'team-1')).toBe(true)
  })

  it('fails the read when a feature file does not import, and retries on the next one', async () => {
    const dir = await featureDir({ 'Broken.ts': 'export default {' })
    const flags = createFeatureFlags({ discover: dir })
    await expect(flags.value('anything')).rejects.toThrow()
    // Replaced under another name: the module loader keeps a failed import's result per path.
    await rm(join(dir, 'Broken.ts'))
    await writeFile(join(dir, 'Fixed.ts'), `export default { name: 'fixed', resolve: () => 'yes' }`)
    expect(await flags.value('fixed')).toBe('yes')
  })

  it('does nothing when the directory does not exist', async () => {
    const flags = createFeatureFlags({ discover: join(tmpdir(), 'stacks-no-such-features-dir') })
    expect(await flags.value('anything')).toBe(false)
    expect(await flags.flags()).toEqual([])
  })
})

describe('definition options in code', () => {
  it('records a description and rollout policy given to define()', async () => {
    const flags = createFeatureFlags()
    flags.define('beta', false, { description: '  The beta.  ', rollout: false })
    flags.define({ plain: true })
    expect(flags.info('beta')).toEqual({ name: 'beta', description: 'The beta.', rollout: false })
    expect(flags.info('plain')).toEqual({ name: 'plain', description: null, rollout: true })
    expect(flags.info('undefined-flag')).toBeUndefined()
    await expect(flags.rollout('beta', 50)).rejects.toThrow(FeatureRolloutRefusedError)
    await flags.rollout('plain', 50)
    flags.clearDefinitions()
    expect(flags.info('beta')).toBeUndefined()
  })
})
