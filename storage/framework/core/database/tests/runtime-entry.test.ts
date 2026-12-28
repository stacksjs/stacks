import type { BuildOutput, BunPlugin } from 'bun'
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { db as rootDb } from '../src'
import * as runtime from '../src/runtime'
import { db as runtimeDb } from '../src/runtime'

const sourceAliases: BunPlugin = {
  name: 'database-runtime-source-aliases',
  setup(build) {
    build.onResolve({ filter: /^@stacksjs\/env(?:\/runtime)?$/ }, ({ path }) => ({
      path: join(import.meta.dir, `../../env/src/${path.endsWith('/runtime') ? 'runtime' : 'index'}.ts`),
    }))
    build.onResolve({ filter: /^@stacksjs\/query-builder$/ }, () => ({
      path: join(import.meta.dir, '../../query-builder/src/index.ts'),
    }))
  },
}

function runtimeBuild(): Promise<BuildOutput> {
  return Bun.build({
    entrypoints: [join(import.meta.dir, '../src/runtime.ts')],
    target: 'bun',
    metafile: true,
    plugins: [sourceAliases],
    write: false,
  })
}

function staticInputs(result: BuildOutput): Set<string> {
  const inputs = result.metafile?.inputs ?? {}
  const entry = Object.keys(inputs).find(source => source.endsWith('/database/src/runtime.ts'))
    ?? Object.keys(inputs).find(source => source === 'src/runtime.ts')
  expect(entry).toBeDefined()

  const reachable = new Set<string>()
  const pending = [entry!]
  while (pending.length > 0) {
    const source = pending.pop()!
    if (reachable.has(source)) continue
    reachable.add(source)
    for (const dependency of inputs[source]?.imports ?? []) {
      if (dependency.kind !== 'dynamic-import' && dependency.path in inputs)
        pending.push(dependency.path)
    }
  }
  return reachable
}

describe('database runtime entry', () => {
  it('shares the root query facade singleton', () => {
    expect(runtimeDb).toBe(rootDb)
  })

  it('keeps migration and tooling modules outside the static graph', async () => {
    const result = await runtimeBuild()

    expect(result.success).toBe(true)
    const inputs = staticInputs(result)
    for (const module of [
      'auth-tables.ts',
      'erd.ts',
      'migrations.ts',
      'model-sources.ts',
      'package-models.ts',
      'schema-drift.ts',
      'schema.ts',
      'seeder.ts',
      'trait-tables.ts',
      'vschema.ts',
    ]) {
      expect([...inputs].some(source => source.endsWith(`/database/src/${module}`))).toBe(false)
    }
    expect([...inputs].some(source => source.includes('/database/src/drivers/'))).toBe(false)
  })

  // The framework's API keys ask on their first request whether an app model
  // owns api_keys. That answer has to come from this entry: the root barrel
  // (migrations, the generator, model staging) took ~300 ms to load on that
  // request, inside disableUser's row lock when an account was disabled first.
  it('answers which auth tables the app owns without the tooling barrel', async () => {
    expect(typeof runtime.appOwnedAuthTables).toBe('function')
    expect(runtime.APP_CLAIMABLE_AUTH_TABLES.api_keys).toEqual(['key_hash', 'owner_type', 'owner_id', 'prefix', 'uuid'])

    const result = await runtimeBuild()
    expect(result.success).toBe(true)
    const inputs = staticInputs(result)
    expect([...inputs].some(source => source.endsWith('/database/src/app-owned-tables.ts'))).toBe(true)
  })

  it('uses the env runtime entry without evaluating the env root', async () => {
    const result = await runtimeBuild()

    expect(result.success).toBe(true)
    const inputs = staticInputs(result)
    expect([...inputs].some(source => source.endsWith('/env/src/runtime.ts'))).toBe(true)
    expect([...inputs].some(source => source.endsWith('/env/src/index.ts'))).toBe(false)
    // Bun includes the lazy decryption require in the bundle inputs. Its
    // plaintext.ts predicate is runtime support, not an env tooling import.
    const toolingModules = ['cli.ts', 'deployment.ts', 'tenants.ts', 'utils.ts']
    expect([...inputs].filter(source => toolingModules.some(module => source.endsWith(`/env/src/${module}`)))).toEqual([])
  })

  it('keeps heavy framework root barrels out of its static import statements', () => {
    const transpiler = new Bun.Transpiler({ loader: 'ts' })
    const srcRoot = resolve(import.meta.dir, '../src')
    const visited = new Set<string>()
    const forbidden: string[] = []
    const forbiddenRoots = new Set([
      '@stacksjs/config',
      '@stacksjs/env',
      '@stacksjs/logging',
      '@stacksjs/path',
      '@stacksjs/query-builder',
      '@stacksjs/strings',
      'node:crypto',
    ])
    const pending = [join(srcRoot, 'runtime.ts')]

    while (pending.length > 0) {
      const file = pending.pop()!
      if (visited.has(file))
        continue
      visited.add(file)
      const source = readFileSync(file, 'utf8')
      for (const dep of transpiler.scanImports(source)) {
        if (dep.kind !== 'import-statement')
          continue
        if (dep.path.startsWith('.')) {
          const next = resolve(dirname(file), dep.path.endsWith('.ts') ? dep.path : `${dep.path}.ts`)
          pending.push(next)
        }
        else if (forbiddenRoots.has(dep.path)) {
          forbidden.push(`${file.slice(srcRoot.length + 1)} -> ${dep.path}`)
        }
      }
    }

    expect(forbidden).toEqual([])
  })

  it('defers @stacksjs/query-builder, bun-query-builder, bunfig, and @stacksjs/path root until first query', () => {
    const runtimeEntry = resolve(import.meta.dir, '../src/runtime.ts')
    const script = [
      `const mod = await import(${JSON.stringify(runtimeEntry)})`,
      'const before = Object.keys(require.cache)',
      'const rows = await mod.db.unsafe("SELECT 1 AS n").execute()',
      'const after = Object.keys(require.cache)',
      'console.log(JSON.stringify({ before, after, rows }))',
    ].join('\n')

    const run = Bun.spawnSync({
      cmd: [process.execPath, '--no-env-file', '-e', script],
      cwd: resolve(import.meta.dir, '../../../../..'),
      env: { ...process.env, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: ':memory:' },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    expect(run.exitCode).toBe(0)
    const { before, after, rows } = JSON.parse(run.stdout.toString().trim()) as {
      before: string[]
      after: string[]
      rows: Array<{ n: number }>
    }

    expect(before.some(path => path.includes('bun-query-builder'))).toBe(false)
    expect(before.some(path => path.includes('/bunfig/'))).toBe(false)
    expect(before.some(path => path.includes('/core/query-builder/'))).toBe(false)
    expect(before.some(path => path.endsWith('/core/path/dist/index.js') || path.endsWith('/core/path/src/index.ts'))).toBe(false)

    expect(rows).toEqual([{ n: 1 }])
    expect(after.some(path => path.includes('bun-query-builder'))).toBe(true)
  })

  it('preserves a connection configured directly via @stacksjs/query-builder before first db access', () => {
    const runtimeEntry = resolve(import.meta.dir, '../src/runtime.ts')
    const script = [
      `const mod = await import(${JSON.stringify(runtimeEntry)})`,
      'const qb = await import("@stacksjs/query-builder")',
      'qb.setConfig({ dialect: "sqlite", database: { database: ":memory:" } })',
      'await mod.db.unsafe("CREATE TABLE t_lazy_cfg (id INTEGER PRIMARY KEY)").execute()',
      'await mod.db.unsafe("INSERT INTO t_lazy_cfg (id) VALUES (7)").execute()',
      'const rows = await mod.db.unsafe("SELECT id FROM t_lazy_cfg").execute()',
      'console.log(JSON.stringify({ dialect: qb.config.dialect, dbPath: qb.config.database?.database, rows }))',
    ].join('\n')

    const run = Bun.spawnSync({
      cmd: [process.execPath, '--no-env-file', '-e', script],
      cwd: resolve(import.meta.dir, '../../../../..'),
      env: { ...process.env, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: 'database/should-not-overwrite.sqlite' },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    expect(run.exitCode).toBe(0)
    const parsed = JSON.parse(run.stdout.toString().trim()) as {
      dialect: string
      dbPath: string
      rows: Array<{ id: number }>
    }
    expect(parsed.dialect).toBe('sqlite')
    expect(parsed.dbPath).toBe(':memory:')
    expect(parsed.rows).toEqual([{ id: 7 }])
  })

  it('keeps CLI-only model-verify and acorn out of @stacksjs/database root and runtime bundles (stacksjs/stacks#3763)', async () => {
    const rootExports = await import('../src')
    expect('verifyModelDrivenMigrationCorpus' in rootExports).toBe(false)
    expect('applySchemaTables' in rootExports).toBe(false)

    const resolvedForbidden: string[] = []
    const rootBuild = await Bun.build({
      entrypoints: [join(import.meta.dir, '../src/index.ts'), join(import.meta.dir, '../src/runtime.ts')],
      target: 'bun',
      metafile: true,
      write: false,
      external: ['bun', 'bun:sqlite', 'dynamodb-tooling', 'confbox', 'confbox/*', '@stacksjs/*', 'bun-query-builder'],
      plugins: [{
        name: 'no-acorn-or-model-verify',
        setup(build) {
          build.onResolve({ filter: /^acorn$|(?:^|\/)model-verify(?:\.[cm]?[jt]s)?$/ }, ({ path }) => {
            resolvedForbidden.push(path)
            return { path, external: true }
          })
        },
      }],
    })

    expect(rootBuild.success).toBe(true)
    expect(resolvedForbidden).toEqual([])
    const inputPaths = Object.keys(rootBuild.metafile?.inputs ?? {})
    expect(inputPaths.some(p => p.includes('model-verify') || p.includes('acorn'))).toBe(false)

    const modelVerify = await import('@stacksjs/database/model-verify')
    expect(typeof modelVerify.verifyModelDrivenMigrationCorpus).toBe('function')
    expect(typeof modelVerify.applySchemaTables).toBe('function')
  })
})
