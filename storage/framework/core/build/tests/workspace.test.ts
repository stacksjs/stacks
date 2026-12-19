import { expect, test } from 'bun:test'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { dependencyLayers } from '../src/dependency-layers'
import { buildWorkspacePackages, workspaceBuildTargets } from '../src/workspace'

test.each(['missing', 'stale'])('a consumer builds once after its provider with %s output, regardless of directory order', async (output) => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-workspace-build-'))
  try {
    const provider = join(root, 'z-provider'), consumer = join(root, 'a-consumer'), ledger = join(root, 'executions.txt')
    for (const dir of [provider, consumer]) await mkdir(join(dir, 'dist'), { recursive: true })
    await writeFile(join(provider, 'package.json'), JSON.stringify({ name: 'provider', type: 'module', scripts: { build: 'bun build.ts' } }))
    await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', type: 'module', dependencies: { provider: '1.2.3' }, scripts: { build: 'bun build.ts' } }))
    if (output === 'stale') await writeFile(join(provider, 'dist/index.js'), 'export const obsolete = true')
    await writeFile(join(provider, 'build.ts'), `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(ledger)}, 'provider\\n'); await Bun.write('./dist/index.js', 'export const current = 42')`)
    await writeFile(join(consumer, 'build.ts'), `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(ledger)}, 'consumer\\n'); await Bun.write('./dist/index.js', 'import {current} from "../../z-provider/dist/index.js"; if(current !== 42) throw new Error("wrong provider"); export {current}'); await import('./dist/index.js')`)
    const results = await buildWorkspacePackages([consumer, provider])
    expect(results.map(result => result.exitCode)).toEqual([0, 0])
    expect(await readFile(ledger, 'utf8')).toBe('provider\nconsumer\n')
    expect((await import(join(consumer, 'dist/index.js'))).current).toBe(42)
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test('failed dependencies block their consumers while independent link failures are retained', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-workspace-failures-'))
  try {
    const packages = [
      { name: 'provider', dependencies: {}, code: 'throw new Error("provider compile failed")' },
      { name: 'consumer', dependencies: { provider: '*' }, code: 'throw new Error("blocked consumer must not run")' },
      { name: 'transitive', dependencies: { consumer: '*' }, code: 'throw new Error("blocked transitive consumer must not run")' },
      { name: 'independent', dependencies: { external: '*' }, code: 'await Bun.write("dist.js", "export {missing}"); await import("./dist.js")' },
    ]
    for (const pkg of packages) {
      const dir = join(root, pkg.name)
      await mkdir(dir)
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: pkg.name, type: 'module', dependencies: pkg.dependencies, scripts: { build: 'bun build.ts' } }))
      await writeFile(join(dir, 'build.ts'), `await Bun.write('executed', 'yes'); ${pkg.code}`)
    }
    const results = await buildWorkspacePackages(packages.map(pkg => join(root, pkg.name)))
    expect(results.filter(result => result.exitCode !== null).map(result => [result.name, result.exitCode])).toEqual([['independent', 1], ['provider', 1]])
    expect(results.filter(result => result.exitCode === null).map(result => [result.name, result.blockedBy])).toEqual([['consumer', ['provider']], ['transitive', ['consumer']]])
    for (const name of ['consumer', 'transitive']) expect(await Bun.file(join(root, name, 'executed')).exists()).toBe(false)
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test.each(['cycle', 'duplicate'])('invalid %s graph is rejected before any package runs', async (kind) => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-workspace-graph-'))
  try {
    for (const name of ['a', 'b']) {
      const dir = join(root, name)
      await mkdir(dir)
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: kind === 'duplicate' ? 'a' : name, dependencies: { [name === 'a' ? 'b' : 'a']: '*' }, scripts: { build: 'bun build.ts' } }))
      await writeFile(join(dir, 'build.ts'), 'await Bun.write("executed", "yes")')
    }
    await expect(buildWorkspacePackages(['a', 'b'].map(name => join(root, name)))).rejects.toThrow(kind === 'duplicate' ? 'duplicate package name: a' : 'dependency cycle: a -> b -> a')
    for (const name of ['a', 'b']) await expect(access(join(root, name, 'executed'))).rejects.toThrow()
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test('devDependencies and peerDependencies establish workspace build order across layers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-workspace-devpeer-'))
  try {
    const ledger = join(root, 'order.txt')
    const base = join(root, 'z-base')
    const mid = join(root, 'm-mid')
    const top = join(root, 'a-top')
    for (const dir of [base, mid, top]) await mkdir(dir, { recursive: true })
    await writeFile(join(base, 'package.json'), JSON.stringify({ name: 'base', type: 'module', scripts: { build: 'bun build.ts' } }))
    await writeFile(join(mid, 'package.json'), JSON.stringify({ name: 'mid', type: 'module', devDependencies: { base: '*' }, scripts: { build: 'bun build.ts' } }))
    await writeFile(join(top, 'package.json'), JSON.stringify({ name: 'top', type: 'module', peerDependencies: { mid: '*' }, scripts: { build: 'bun build.ts' } }))
    for (const [dir, label] of [[base, 'base'], [mid, 'mid'], [top, 'top']] as const)
      await writeFile(join(dir, 'build.ts'), `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(ledger)}, '${label}\\n')`)
    const results = await buildWorkspacePackages([top, mid, base])
    expect(results.map(r => [r.name, r.exitCode])).toEqual([['base', 0], ['mid', 0], ['top', 0]])
    expect(await readFile(ledger, 'utf8')).toBe('base\nmid\ntop\n')
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test('a dev or peer dependency that would close a cycle is an ordering preference, not an error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-workspace-softcycle-'))
  try {
    const ledger = join(root, 'order.txt')
    // The shape the framework has: events peers on database, database depends on
    // config, config depends on events. Only the last two are a contract.
    const manifests = [
      { name: 'events', peerDependencies: { database: '*' }, devDependencies: { config: '*' } },
      { name: 'config', dependencies: { events: '*' } },
      { name: 'database', dependencies: { config: '*' } },
    ]
    for (const manifest of manifests) {
      const dir = join(root, manifest.name)
      await mkdir(dir)
      await writeFile(join(dir, 'package.json'), JSON.stringify({ ...manifest, type: 'module', scripts: { build: 'bun build.ts' } }))
      await writeFile(join(dir, 'build.ts'), `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(ledger)}, '${manifest.name}\\n')`)
    }
    const results = await buildWorkspacePackages(manifests.map(manifest => join(root, manifest.name)))
    expect(results.map(result => [result.name, result.exitCode])).toEqual([['events', 0], ['config', 0], ['database', 0]])
    expect(await readFile(ledger, 'utf8')).toBe('events\nconfig\ndatabase\n')
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test('ordering hints are honored until one would close a cycle, and never hide a hard cycle', () => {
  const names = (layers: Array<Array<{ name: string }>>) => layers.map(layer => layer.map(pkg => pkg.name))
  // Without the hint a and b share a layer; with it, b waits for a.
  expect(names(dependencyLayers([{ name: 'a', dependencies: [] }, { name: 'b', dependencies: [] }]))).toEqual([['a', 'b']])
  expect(names(dependencyLayers([{ name: 'a', dependencies: [] }, { name: 'b', dependencies: [], orderingHints: ['a'] }]))).toEqual([['a'], ['b']])
  // Two hints that cannot both hold: the first in name order is kept.
  expect(names(dependencyLayers([
    { name: 'a', dependencies: [], orderingHints: ['b'] },
    { name: 'b', dependencies: [], orderingHints: ['a'] },
  ]))).toEqual([['b'], ['a']])
  // A hint against a hard dependency loses to it.
  expect(names(dependencyLayers([
    { name: 'a', dependencies: [], orderingHints: ['b'] },
    { name: 'b', dependencies: ['a'] },
  ]))).toEqual([['a'], ['b']])
  expect(() => dependencyLayers([
    { name: 'a', dependencies: ['b'], orderingHints: ['b'] },
    { name: 'b', dependencies: ['a'] },
  ])).toThrow('dependency cycle: a -> b -> a')
})

test('the framework\'s own packages have a build order', () => {
  // `bun run build` in storage/framework/core is this call on these manifests.
  // Reading dev and peer dependencies as hard edges made it throw a dependency
  // cycle before building anything, which only the scaffold smoke noticed.
  const core = join(import.meta.dir, '../..')
  const packages = workspaceBuildTargets(core).map((dir) => {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined> & { name: string }
    return {
      name: manifest.name,
      dependencies: Object.keys(manifest.dependencies ?? {}),
      orderingHints: [...Object.keys(manifest.devDependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})],
    }
  })
  expect(packages.length).toBeGreaterThan(50)
  const layers = dependencyLayers(packages)
  expect(layers.flat().length).toBe(packages.length)
  const layerOf = new Map(layers.flatMap((layer, index) => layer.map(pkg => [pkg.name, index] as const)))
  for (const pkg of packages) {
    for (const dep of pkg.dependencies) {
      if (dep !== pkg.name && layerOf.has(dep)) expect(`${pkg.name} after ${dep}: ${layerOf.get(pkg.name)! > layerOf.get(dep)!}`).toBe(`${pkg.name} after ${dep}: true`)
    }
  }
})

test('ready dependents start immediately without waiting for unrelated slow siblings in earlier layers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-workspace-dag-'))
  try {
    const events = join(root, 'events.txt')
    const specs = [
      { name: 'slow-leaf', deps: {}, script: `await Bun.sleep(350); import('node:fs').then(fs => fs.appendFileSync(${JSON.stringify(events)}, 'slow-done\\n'))` },
      { name: 'fast-base', deps: {}, script: `import('node:fs').then(fs => fs.appendFileSync(${JSON.stringify(events)}, 'fast-base-done\\n'))` },
      { name: 'fast-child', deps: { 'fast-base': '*' }, script: `import('node:fs').then(fs => fs.appendFileSync(${JSON.stringify(events)}, 'fast-child-done\\n'))` },
    ]
    for (const spec of specs) {
      const dir = join(root, spec.name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: spec.name, type: 'module', dependencies: spec.deps, scripts: { build: 'bun build.ts' } }))
      await writeFile(join(dir, 'build.ts'), spec.script)
    }
    const results = await buildWorkspacePackages(specs.map(s => join(root, s.name)), { concurrency: 2 })
    expect(results.map(r => r.exitCode)).toEqual([0, 0, 0])
    const order = (await readFile(events, 'utf8')).trim().split('\n')
    expect(order.indexOf('fast-base-done')).toBeLessThan(order.indexOf('fast-child-done'))
    expect(order.indexOf('fast-child-done')).toBeLessThan(order.indexOf('slow-done'))
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test('workers stay available when one provider unlocks several consumers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-fanout-'))
  try {
    for (const name of ['base', 'left', 'right']) {
      const dir = join(root, name)
      await mkdir(dir)
      await writeFile(join(dir, 'package.json'), JSON.stringify({
        name,
        dependencies: name === 'base' ? {} : { base: '*' },
        scripts: { build: 'bun build.ts' },
      }))
      // A serial scheduler cannot cross this barrier.
      const peer = name === 'left' ? 'right' : 'left'
      await writeFile(join(dir, 'build.ts'), name === 'base' ? 'export {}' : `
        await Bun.write('started', 'yes')
        const deadline = Date.now() + 1200
        while (!await Bun.file('../${peer}/started').exists()) {
          if (Date.now() > deadline) process.exit(1)
          await Bun.sleep(10)
        }
      `)
    }
    const results = await buildWorkspacePackages(['base', 'left', 'right'].map(name => join(root, name)), { concurrency: 2 })
    expect(results.map(result => result.exitCode)).toEqual([0, 0, 0])
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test.each([Number.NaN, Number.POSITIVE_INFINITY])('rejects non-finite concurrency %s before starting a workspace build', async (concurrency) => {
  await expect(buildWorkspacePackages([], { concurrency })).rejects.toThrow('concurrency')
})

test('an optional workspace provider runs before the consumer and its failure remains optional', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-optional-'))
  try {
    const consumer = join(root, 'consumer'), provider = join(root, 'provider')
    await mkdir(consumer)
    await mkdir(provider)
    const scripts = { build: 'bun build.ts' }
    await writeFile(join(provider, 'package.json'), JSON.stringify({ name: 'provider', scripts }))
    await writeFile(join(provider, 'build.ts'), 'await Bun.write("attempted", "yes"); process.exit(1)')
    await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', scripts, optionalDependencies: { provider: '*' } }))
    await writeFile(join(consumer, 'build.ts'), 'if (!await Bun.file("../provider/attempted").exists()) process.exit(1)')
    const results = await buildWorkspacePackages([consumer, provider], { concurrency: 1 })
    expect(results.map(result => [result.name, result.exitCode])).toEqual([['provider', 1], ['consumer', 0]])
  }
  finally { await rm(root, { recursive: true, force: true }) }
})
