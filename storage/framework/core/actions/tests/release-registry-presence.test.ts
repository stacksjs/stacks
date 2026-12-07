import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootstrapNpmPackages, checkRegistryPresence, formatMissingPackages, frameworkPackages, githubRepositoryFromRemote, npmRegistryLookup, parseTrustedPublishers } from '../src/release-registry-presence'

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

test('the refusal names the package and the command that unblocks it', () => {
  const message = formatMissingPackages([{ name: '@stacksjs/maps', dir: 'storage/framework/core/maps' }])
  expect(message).toContain('this package does not exist on npm yet')
  expect(message).toContain('@stacksjs/maps (storage/framework/core/maps)')
  expect(message).toContain('buddy release:bootstrap-npm')
})

const maps = { name: '@stacksjs/maps', dir: 'storage/framework/core/maps' }

test('bootstrap signs in when needed, publishes a placeholder from its own directory and trusts the workflow', async () => {
  const calls: { command: string, args: string[], manifest?: Record<string, unknown> }[] = []
  await bootstrapNpmPackages({
    packages: [maps],
    repository: 'stacksjs/stacks',
    workflow: 'release.yml',
    signedIn: () => false,
    run: (command, args, { cwd }) => {
      const manifest = args[0] === 'publish' ? JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) : undefined
      calls.push({ command, args, manifest })
      return 0
    },
  })
  expect(calls.map(call => [call.command, ...call.args].join(' '))).toEqual([
    'npm login --auth-type=web',
    'npm publish --access public --tag bootstrap --auth-type=web',
    'npm trust github @stacksjs/maps --file release.yml --repository stacksjs/stacks --allow-publish --yes',
  ])
  expect(calls[1]!.manifest).toMatchObject({ name: '@stacksjs/maps', version: '0.0.0-bootstrap.0', repository: { directory: 'storage/framework/core/maps' } })
})

test('a dry run touches nothing, and a failed step stops before trusting', async () => {
  let ran = 0
  const steps = await bootstrapNpmPackages({ packages: [maps], repository: 'stacksjs/stacks', workflow: 'release.yml', dryRun: true, run: () => ++ran })
  expect(ran).toBe(0)
  expect(steps.map(step => step.action)).toEqual(['publish-placeholder', 'trust'])
  const seen: string[] = []
  await expect(bootstrapNpmPackages({ packages: [maps], repository: 'stacksjs/stacks', workflow: 'release.yml', signedIn: () => true, run: (_command, args) => { seen.push(args[0]!); return args[0] === 'publish' ? 1 : 0 } }))
    .rejects.toThrow('failed for @stacksjs/maps')
  expect(seen).toEqual(['publish'])
  await expect(bootstrapNpmPackages({ packages: [maps], repository: 'not a repo', workflow: 'release.yml', dryRun: true })).rejects.toThrow('owner/name')
})

test('a package already on npm is only trusted, never republished', async () => {
  const commands: string[] = []
  await bootstrapNpmPackages({ packages: [{ ...maps, exists: true }], repository: 'stacksjs/stacks', workflow: 'release.yml', signedIn: () => true, trustedPublishers: () => [], run: (command, args) => { commands.push([command, ...args].join(' ')); return 0 } })
  expect(commands).toEqual(['npm trust github @stacksjs/maps --file release.yml --repository stacksjs/stacks --allow-publish --yes'])
})

// npm answers a second matching GitHub configuration with 409 Conflict: a
// package an owner had already trusted on npmjs.com stopped the whole run.
test('a package that already trusts the workflow is not asked again, and the rest still run', async () => {
  const commands: string[] = []
  const elements = { name: '@stacksjs/support-elements', dir: 'storage/framework/core/support-elements', exists: true }
  const steps = await bootstrapNpmPackages({
    packages: [maps, elements],
    repository: 'stacksjs/stacks',
    workflow: 'release.yml',
    signedIn: () => true,
    trustedPublishers: name => name === elements.name ? [{ id: 'da6b', type: 'github', file: 'release.yml', repository: 'StacksJS/stacks' }] : [],
    run: (command, args) => { commands.push([command, ...args].join(' ')); return 0 },
  })
  expect(steps.map(step => `${step.package} ${step.action}`)).toEqual([
    '@stacksjs/maps publish-placeholder',
    '@stacksjs/maps trust',
    '@stacksjs/support-elements already-trusted',
  ])
  expect(commands).toEqual([
    'npm publish --access public --tag bootstrap --auth-type=web',
    'npm trust github @stacksjs/maps --file release.yml --repository stacksjs/stacks --allow-publish --yes',
  ])
})

test('a package trusting another workflow is refused before anything runs, with the revoke command', async () => {
  const commands: string[] = []
  const elements = { name: '@stacksjs/support-elements', dir: 'storage/framework/core/support-elements', exists: true }
  await expect(bootstrapNpmPackages({
    packages: [maps, elements],
    repository: 'stacksjs/stacks',
    workflow: 'release.yml',
    signedIn: () => true,
    trustedPublishers: () => [{ id: 'da6b', type: 'github', file: 'publish.yml', repository: 'someone/fork' }],
    run: (command, args) => { commands.push([command, ...args].join(' ')); return 0 },
  })).rejects.toThrow('npm trust revoke @stacksjs/support-elements --id=da6b')
  expect(commands).toEqual([])
})

test('when npm cannot list a package\'s publishers the trust step still runs', async () => {
  const commands: string[] = []
  await bootstrapNpmPackages({ packages: [{ ...maps, exists: true }], repository: 'stacksjs/stacks', workflow: 'release.yml', signedIn: () => true, trustedPublishers: () => 'unknown', run: (command, args) => { commands.push([command, ...args].join(' ')); return 0 } })
  expect(commands).toHaveLength(1)
})

test('npm trust list --json is nothing, one object or several', () => {
  expect(parseTrustedPublishers('\n')).toEqual([])
  const one = { id: '2cc1', type: 'github', file: 'release.yml', repository: 'stacksjs/stacks', permissions: ['createPackage'] }
  expect(parseTrustedPublishers(`\n${JSON.stringify(one, null, 2)}\n`)).toEqual([one])
  expect(parseTrustedPublishers(JSON.stringify([one, { ...one, id: 'b' }]))).toHaveLength(2)
})

test('the repository comes from an https or ssh GitHub remote', () => {
  expect(githubRepositoryFromRemote('https://github.com/stacksjs/stacks.git')).toBe('stacksjs/stacks')
  expect(githubRepositoryFromRemote('git@github.com:stacksjs/stacks.git\n')).toBe('stacksjs/stacks')
  expect(githubRepositoryFromRemote('https://gitlab.com/a/b.git')).toBeUndefined()
})

test('the registry lookup reads the install document, which a fresh package has at once', async () => {
  const realFetch = globalThis.fetch
  const seen: Array<{ url: string, method?: string, accept: string | null }> = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const accept = new Headers(init?.headers).get('accept')
    seen.push({ url: String(input), method: init?.method, accept })
    // The full document is still a cached 404 at the CDN; the install document is current.
    return new Response(null, { status: accept === 'application/vnd.npm.install-v1+json' ? 200 : 404 })
  }) as typeof fetch
  try {
    expect(await npmRegistryLookup('@stacksjs/settings')).toBe('present')
    expect(seen).toEqual([{ url: 'https://registry.npmjs.org/@stacksjs%2Fsettings', method: 'HEAD', accept: 'application/vnd.npm.install-v1+json' }])
  }
  finally {
    globalThis.fetch = realFetch
  }
})
