import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearProjectService,
  findProject,
  findProjectRoot,
  forgetProject,
  isCompiledBinary,
  isInstalledDefaultsRoot,
  isProcessAlive,
  isProjectRoot,
  isTransientCheckout,
  listProjectServiceInstances,
  readProjectService,
  recordProjectService,
  registerProject,
  reserveProjectPort,
  resolveModulePath,
} from '../src/index'
import { loadRegisteredActionResolver } from '../src/module-resolution'

const tempDirs: string[] = []
const originalStacksHome = process.env.STACKS_HOME

function makeTempDir(prefix = 'stacks-path-deep-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeProject(parent: string, name: string): string {
  const root = join(parent, name)
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name }))
  writeFileSync(join(root, 'config/app.ts'), 'export default {}\n')
  return root
}

afterEach(() => {
  if (originalStacksHome === undefined)
    delete process.env.STACKS_HOME
  else
    process.env.STACKS_HOME = originalStacksHome

  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/path deep edge cases', () => {
  test('forgetProject refuses path traversal IDs and never deletes files outside registryDir', () => {
    const home = makeTempDir('stacks-home-')
    process.env.STACKS_HOME = home
    const outsideFile = join(home, 'victim.json')
    writeFileSync(outsideFile, '{"keep":true}')

    expect(forgetProject({ id: '../victim' })).toBe(false)
    expect(forgetProject({ id: '../../victim' })).toBe(false)
    expect(forgetProject({ id: 'a/b' })).toBe(false)
    expect(forgetProject({ id: 'a\\b' })).toBe(false)
    expect(forgetProject({ id: 'foo\0bar' })).toBe(false)
    expect(forgetProject({ id: '' })).toBe(false)
    expect(forgetProject({ id: '.' })).toBe(false)
    expect(forgetProject({ id: '..' })).toBe(false)
    expect(existsSync(outsideFile)).toBe(true)
  })

  test('reserveProjectPort rejects invalid base ports and ignores prototype keys like toString', () => {
    const home = makeTempDir('stacks-home-')
    process.env.STACKS_HOME = home
    const workspace = makeTempDir('stacks-ws-')
    const projA = makeFakeProject(workspace, 'app-a')
    const projB = makeFakeProject(workspace, 'app-b')

    expect(() => reserveProjectPort(projA, 'api', 0)).toThrow(RangeError)
    expect(() => reserveProjectPort(projA, 'api', -1)).toThrow(RangeError)
    expect(() => reserveProjectPort(projA, 'api', 65536)).toThrow(RangeError)
    expect(() => reserveProjectPort(projA, 'api', Number.NaN)).toThrow(RangeError)
    expect(() => reserveProjectPort(projA, 'api', Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => reserveProjectPort(projA, 'api', 3000.5)).toThrow(RangeError)

    // Prototype property name as service must not return Object.prototype.toString
    const p1 = reserveProjectPort(projA, 'toString', 4100)
    expect(p1).toBe(4100)
    const p2 = reserveProjectPort(projB, 'toString', 4100)
    expect(p2).toBe(4101)
  })

  test('readProjectService handles corrupt JSON, null/array payloads, and dead PIDs safely', () => {
    const root = makeTempDir('stacks-svc-')
    const servicesDir = join(root, 'storage/framework/runtime/services')
    mkdirSync(servicesDir, { recursive: true })

    writeFileSync(join(servicesDir, 'nullsvc.json'), 'null')
    expect(readProjectService(root, 'nullsvc')).toBeNull()

    writeFileSync(join(servicesDir, 'arrsvc.json'), '[1,2,3]')
    expect(readProjectService(root, 'arrsvc')).toBeNull()

    writeFileSync(join(servicesDir, 'badjson.json'), '{not-json')
    expect(readProjectService(root, 'badjson')).toBeNull()

    // Live process record works and clearProjectService honors PID ownership
    recordProjectService(root, {
      name: 'dashboard',
      pid: process.pid,
      port: 3333,
      url: 'http://localhost:3333',
      startedAt: new Date().toISOString(),
    })
    const live = readProjectService(root, 'dashboard')
    expect(live?.pid).toBe(process.pid)
    expect(live?.port).toBe(3333)

    // Another PID cannot clear our service record
    clearProjectService(root, 'dashboard', process.pid + 99999)
    expect(readProjectService(root, 'dashboard')).not.toBeNull()

    // Owner PID clears it
    clearProjectService(root, 'dashboard', process.pid)
    expect(readProjectService(root, 'dashboard')).toBeNull()
  })

  test('isProcessAlive rejects non-integers, 0, negative, NaN, and Infinity PIDs', () => {
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(0)).toBe(false)
    expect(isProcessAlive(-1)).toBe(false)
    expect(isProcessAlive(1.5)).toBe(false)
    expect(isProcessAlive(Number.NaN)).toBe(false)
    expect(isProcessAlive(Number.POSITIVE_INFINITY)).toBe(false)
  })

  test('isCompiledBinary matches exact virtual root segments only', () => {
    expect(isCompiledBinary(undefined)).toBe(false)
    expect(isCompiledBinary('')).toBe(false)
    expect(isCompiledBinary('/$bunfs/root/buddy')).toBe(true)
    expect(isCompiledBinary('B:\\~BUN\\root\\buddy.exe')).toBe(true)
    expect(isCompiledBinary('/Users/dev/my-$bunfs-notes/app.ts')).toBe(false)
    expect(isCompiledBinary('/Users/dev/my-~BUN-dir/app.ts')).toBe(false)
  })

  test('isInstalledDefaultsRoot rejects Bun auto-install cache paths', () => {
    expect(isInstalledDefaultsRoot('/app/node_modules/@stacksjs/defaults')).toBe(true)
    expect(isInstalledDefaultsRoot('/Users/me/.bun/install/cache/@stacksjs/defaults')).toBe(false)
    expect(isInstalledDefaultsRoot('/repo/pantry/install/cache/@stacksjs/defaults')).toBe(false)
    expect(isInstalledDefaultsRoot('/app/storage/framework/defaults')).toBe(false)
  })

  test('loadRegisteredActionResolver ignores prototype keys like toString and constructor', async () => {
    const dir = makeTempDir('stacks-modres-')
    writeFileSync(join(dir, 'actions.ts'), `export const actions = { hello: './hello.ts' }\n`)
    writeFileSync(join(dir, 'hello.ts'), 'export default 1\n')

    const resolver = await loadRegisteredActionResolver(dir)
    expect(resolver('hello')).toBe(join(dir, 'hello.ts'))
    expect(resolver('toString')).toBeUndefined()
    expect(resolver('constructor')).toBeUndefined()
    expect(resolver('__proto__')).toBeUndefined()
    expect(resolver('missing')).toBeUndefined()

    expect(resolveModulePath(`file://${join(dir, 'hello.ts')}`, dir)).toBe(join(dir, 'hello.ts'))
    expect(resolveModulePath('./hello.ts', dir)).toBe(join(dir, 'hello.ts'))
  })

  test('isProjectRoot handles malformed package.json and findProject handles empty/whitespace/ambiguous queries', () => {
    const home = makeTempDir('stacks-home-')
    process.env.STACKS_HOME = home
    const ws = makeTempDir('stacks-find-')

    const broken = join(ws, 'broken')
    mkdirSync(join(broken, 'storage/framework'), { recursive: true })
    writeFileSync(join(broken, 'package.json'), '{broken json')
    expect(isProjectRoot(broken)).toBe(false)
    expect(findProjectRoot(broken)).toBeNull()

    const shopA = makeFakeProject(ws, 'shop-api')
    const shopB = makeFakeProject(ws, 'shop-web')
    registerProject(shopA)
    registerProject(shopB)

    expect(findProject('')).toEqual({ project: null, candidates: [] })
    expect(findProject('   ')).toEqual({ project: null, candidates: [] })

    const ambiguous = findProject('shop')
    expect(ambiguous.project).toBeNull()
    expect(ambiguous.candidates).toHaveLength(2)

    const exact = findProject('shop-api')
    expect(exact.project?.name).toBe('shop-api')
    expect(listProjectServiceInstances(shopA, 'dashboard')).toEqual([])
    expect(isTransientCheckout(shopA)).toBe(true) // inside tmpdir()
  })
})
