import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import client, { CodebaseClient, createCodebaseClient, inspectCodebase } from '../src/client'
import * as codebaseIndex from '../src/index'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('codebase client and inspectCodebase', () => {
  test('exports CodebaseClient, createCodebaseClient, inspectCodebase, and default client', () => {
    expect(client).toBeInstanceOf(CodebaseClient)
    expect(typeof codebaseIndex.inspectCodebase).toBe('function')
    expect(typeof codebaseIndex.createCodebaseClient).toBe('function')
    expect(codebaseIndex.client).toBe(client)
  })

  test('inspects packages, models, routes, actions, jobs, events, listeners, tests, and LOC totals', () => {
    const root = makeTempDir('stacks-codebase-')
    mkdirSync(join(root, 'storage/framework/core/router'), { recursive: true })
    mkdirSync(join(root, 'packages/custom-pkg'), { recursive: true })
    mkdirSync(join(root, 'app/Models'), { recursive: true })
    mkdirSync(join(root, 'routes'), { recursive: true })
    mkdirSync(join(root, 'app/Actions/Auth'), { recursive: true })
    mkdirSync(join(root, 'app/Jobs'), { recursive: true })
    mkdirSync(join(root, 'app/Events'), { recursive: true })
    mkdirSync(join(root, 'app/Listeners'), { recursive: true })
    mkdirSync(join(root, 'tests/unit'), { recursive: true })
    mkdirSync(join(root, 'node_modules/ignored-pkg'), { recursive: true })

    writeFileSync(
      join(root, 'storage/framework/core/router/package.json'),
      JSON.stringify({ name: '@stacksjs/router', version: '1.0.0', scripts: { build: 'bun build.ts' } }),
    )
    writeFileSync(
      join(root, 'packages/custom-pkg/package.json'),
      JSON.stringify({ name: '@acme/custom', version: '0.1.0' }),
    )
    writeFileSync(join(root, 'app/Models/User.ts'), 'export default { name: "User" }\n// line 2\n')
    writeFileSync(join(root, 'routes/api.ts'), 'export default []\n')
    writeFileSync(join(root, 'app/Actions/Auth/LoginAction.ts'), 'export default {}\n')
    writeFileSync(join(root, 'app/Jobs/SendEmailJob.ts'), 'export default {}\n')
    writeFileSync(join(root, 'app/Events/UserCreated.ts'), 'export class UserCreated {}\n')
    writeFileSync(join(root, 'app/Listeners/SendWelcome.ts'), 'export default {}\n')
    writeFileSync(join(root, 'tests/unit/auth.test.ts'), 'export {}\n')
    writeFileSync(join(root, 'node_modules/ignored-pkg/should-ignore.ts'), 'ignored\n')

    const summary = inspectCodebase(root)
    expect(summary.packages.map(p => p.name)).toEqual(['@acme/custom', '@stacksjs/router'])
    expect(summary.packages.find(p => p.name === '@stacksjs/router')?.hasBuildScript).toBe(true)
    expect(summary.packages.find(p => p.name === '@acme/custom')?.hasBuildScript).toBe(false)

    expect(summary.models.map(m => m.name)).toEqual(['User'])
    expect(summary.routes.map(r => r.name)).toEqual(['api'])
    expect(summary.actions.map(a => a.name)).toEqual(['LoginAction'])
    expect(summary.jobs.map(j => j.name)).toEqual(['SendEmailJob'])
    expect(summary.events.map(e => e.name)).toEqual(['UserCreated'])
    expect(summary.listeners.map(l => l.name)).toEqual(['SendWelcome'])
    expect(summary.tests.map(t => t.name)).toEqual(['auth.test'])

    expect(summary.totals.files).toBe(9) // 7 .ts files + 2 package.json files (node_modules ignored)
    expect(summary.totals.lines).toBeGreaterThan(0)
    expect(summary.totals.byExtension['.ts']?.files).toBe(7)
    expect(summary.totals.byExtension['.json']?.files).toBe(2)

    const instance = createCodebaseClient(root)
    expect(instance.listModels()).toHaveLength(1)
    expect(instance.listRoutes()).toHaveLength(1)
    expect(instance.listActions()).toHaveLength(1)
    expect(instance.listJobs()).toHaveLength(1)
    expect(instance.listPackages()).toHaveLength(2)
    expect(instance.listTests()).toHaveLength(1)
    expect(instance.countLines().files).toBe(9)
  })
})
