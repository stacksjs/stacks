import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHqDeepLink, readHqDesktopRegistry, recordHqDesktopProfile, syncProjectHqProfiles } from '../src/hq-desktop'

const dirs: string[] = []
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-hq-desktop-reg-'))
  dirs.push(dir)
  return join(dir, 'hq-desktop.json')
}

afterEach(() => {
  while (dirs.length > 0)
    rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('HQ desktop profile registry', () => {
  it('writes read-only profiles with 0600 permissions and deduplicates by id', () => {
    const file = tempFile()
    const first = recordHqDesktopProfile({
      service: 'statushq',
      name: 'Stacks',
      url: 'https://statushq.org/',
      readKey: 'shq_read_first',
      project: 'Stacks',
    }, file)
    recordHqDesktopProfile({
      service: 'statushq',
      name: 'Stacks',
      url: 'https://statushq.org',
      readKey: 'shq_read_updated',
      project: 'Stacks',
    }, file)

    expect(statSync(file).mode & 0o777).toBe(0o600)
    const reg = readHqDesktopRegistry(file)
    expect(reg.profiles).toHaveLength(1)
    expect(reg.profiles[0].id).toBe(first.id)
    expect(reg.profiles[0].readKey).toBe('shq_read_updated')
  })

  it('syncs all 5 HQ services from project config/env and builds deep links', () => {
    const file = tempFile()
    const synced = syncProjectHqProfiles({}, 'Stacks', {
      STATUSHQ_READ_KEY: 'shq_read_1',
      BUGHQ_READ_KEY: 'bhq_read_1',
      BUGHQ_PROJECT_ID: 'stacks-56d0ce',
      ANALYTICSHQ_READ_KEY: 'ahq_read_1',
      ANALYTICSHQ_SITE_ID: '69c8bfbf',
      LOGHQ_READ_KEY: 'lhq_read_1',
      LOGHQ_PROJECT_ID: 'stacks-d4c811',
      COMMSHQ_READ_KEY: 'chq_read_1',
    }, file)

    expect(synced).toHaveLength(5)
    const link = buildHqDeepLink('bughq', synced.find(p => p.service === 'bughq'))
    expect(link).toContain('bughq://open?')
    expect(link).toContain('project=stacks-56d0ce')
  })
})
