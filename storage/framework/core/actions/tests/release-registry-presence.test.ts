import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkRegistryPresence, formatMissingPackages, frameworkPackages } from '../src/release-registry-presence'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function workspace(manifests: Record<string, object>): string {
  const root = mkdtempSync(join(tmpdir(), 'stacks-registry-presence-'))
  roots.push(root)
  for (const [dir, manifest] of Object.entries(manifests)) {
    mkdirSync(join(root, 'storage/framework/core', dir), { recursive: true })
    writeFileSync(join(root, 'storage/framework/core', dir, 'package.json'), JSON.stringify(manifest))
  }
  return root
}

test('only public, versioned framework packages are checked', () => {
  const root = workspace({
    maps: { name: '@stacksjs/maps', version: '1.0.0' },
    orm: { name: '@stacksjs/orm', version: '1.0.0' },
    internal: { name: '@stacksjs/internal', version: '1.0.0', private: true },
    draft: { name: '@stacksjs/draft' },
  })
  mkdirSync(join(root, 'storage/framework/core/no-manifest'))
  expect(frameworkPackages(root).map(pkg => pkg.name)).toEqual(['@stacksjs/maps', '@stacksjs/orm'])
})

test('a package npm has never seen blocks the release, an unreachable registry does not', async () => {
  const packages = [
    { name: '@stacksjs/maps', dir: 'storage/framework/core/maps' },
    { name: '@stacksjs/orm', dir: 'storage/framework/core/orm' },
    { name: '@stacksjs/cache', dir: 'storage/framework/core/cache' },
  ]
  const states = { '@stacksjs/maps': 'missing', '@stacksjs/orm': 'present', '@stacksjs/cache': 'unknown' } as const
  const result = await checkRegistryPresence(packages, async name => states[name as keyof typeof states])
  expect(result.missing.map(pkg => pkg.name)).toEqual(['@stacksjs/maps'])
  expect(result.unknown.map(pkg => pkg.name)).toEqual(['@stacksjs/cache'])
})

test('the refusal names the package and the one-time steps that unblock it', () => {
  const message = formatMissingPackages([{ name: '@stacksjs/maps', dir: 'storage/framework/core/maps' }])
  expect(message).toContain('this package does not exist on npm yet')
  expect(message).toContain('@stacksjs/maps (storage/framework/core/maps)')
  expect(message).toContain('npm publish --access public --tag bootstrap')
  expect(message).toContain('npm trust github @stacksjs/maps --file release.yml --repository stacksjs/stacks --allow-publish --yes')
})
