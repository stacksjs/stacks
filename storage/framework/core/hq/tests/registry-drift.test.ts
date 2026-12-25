/**
 * stacksjs/stacks#3563: the HQ services are listed once, in
 * `src/registry.ts`. Everything else derives from it, and this fails when a
 * source file lists services by hand again, or a derived list disagrees.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { HQ_SERVICE_ENV_KEYS, HQ_SERVICE_LABELS, HQ_SERVICE_NAMES, HQ_SERVICE_REGISTRY, hqServiceConnectionDefaults } from '../src/registry'

const framework = join(import.meta.dir, '../../..')
const repo = join(framework, '../..')

/**
 * Files allowed to name services one by one: the registry, and an app's own
 * config/services.ts (the user's file, checked below against the registry
 * instead).
 */
const ALLOWED = new Set(['storage/framework/core/hq/src/registry.ts', 'config/services.ts', 'storage/framework/defaults/scaffold/config/services.ts'])

/** Source files that name three or more services as object keys or string literals. */
function handListed(): string[] {
  const offenders: string[] = []
  const pattern = new RegExp(`(?:^|[\\s{,'"])(${HQ_SERVICE_NAMES.join('|')})(?:['"]|\\??:)`, 'gm')
  const glob = new Bun.Glob('{core/*/src/**/*.ts,defaults/**/*.ts}')
  for (const file of glob.scanSync({ cwd: framework })) {
    if (file.includes('/node_modules/') || file.includes('/dist/') || /\.test(-d)?\.ts$/.test(file) || file.startsWith('core/defaults/'))
      continue
    const path = relative(repo, join(framework, file))
    if (ALLOWED.has(path))
      continue
    const source = readFileSync(join(framework, file), 'utf8')
    const named = new Set([...source.matchAll(pattern)].map(match => match[1]))
    if (named.size >= 3)
      offenders.push(`${path} (${[...named].join(', ')})`)
  }
  return offenders
}

describe('the HQ service registry', () => {
  test('no source file lists services by hand', () => {
    expect(handListed()).toEqual([])
  })

  test('derived lists cover exactly the registry', async () => {
    const names = [...HQ_SERVICE_NAMES].sort()
    expect(Object.keys(HQ_SERVICE_LABELS).sort()).toEqual(names)
    const connectionDefaults = hqServiceConnectionDefaults(() => undefined)
    expect(Object.keys(connectionDefaults).sort()).toEqual(names)
    expect(connectionDefaults.mapshq.url).toBe('https://mapshq.org')
    expect(connectionDefaults.mapshq.apiUrl).toBe('https://api.mapshq.org')
    expect(hqServiceConnectionDefaults(key => ({ MAPSHQ_URL: 'https://dash.maps.test', MAPSHQ_API_URL: 'https://api.maps.test' })[key]).mapshq)
      .toMatchObject({ url: 'https://dash.maps.test', apiUrl: 'https://api.maps.test' })
    expect(hqServiceConnectionDefaults(key => ({ MAPSHQ_API_URL: 'https://api.maps.test' })[key]).mapshq)
      .toMatchObject({ url: 'https://mapshq.org', apiUrl: 'https://api.maps.test' })

    const { HQ_SERVICES, HQ_CONNECTION_ENV_KEYS } = await import('../../buddy/src/hq')
    expect(Object.keys(HQ_SERVICES).sort()).toEqual(names)
    expect([...HQ_CONNECTION_ENV_KEYS].sort()).toEqual([...HQ_SERVICE_ENV_KEYS].sort())

    const { defaults } = await import('../../config/src/defaults')
    for (const name of HQ_SERVICE_NAMES)
      expect((defaults.services as Record<string, { url: string }>)[name]?.url, name).toBe(HQ_SERVICE_REGISTRY[name].defaultUrl)
  })

  test('the app\'s config/services.ts has an entry for every service, and no other', async () => {
    const source = readFileSync(join(repo, 'config/services.ts'), 'utf8')
    const entries = [...source.matchAll(/^ {2}(\w+): \{/gm)].map(match => match[1]!).filter(key => key.endsWith('hq'))
    expect(entries.sort()).toEqual([...HQ_SERVICE_NAMES].sort())
  })

  test('every service\'s env keys are unique to it', () => {
    const seen = new Map<string, string>()
    for (const name of HQ_SERVICE_NAMES) {
      const service = HQ_SERVICE_REGISTRY[name]
      for (const key of [...Object.values(service.env), service.urlEnv, ...(service.apiUrlEnv ? [service.apiUrlEnv] : []), ...((service as { extraEnv?: readonly string[] }).extraEnv ?? [])]) {
        expect(seen.get(key), `${key} is claimed by ${seen.get(key)} and ${name}`).toBeUndefined()
        seen.set(key, name)
      }
    }
  })
})
