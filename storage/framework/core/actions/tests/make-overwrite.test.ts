import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { path as p } from '@stacksjs/path'
import { createAction, createComponent, createFactory, createFunction, createLanguage, createMiddleware, createModel, createNotification, createPage, setDryRun } from '../src/make'
import { makeCommand } from '../src/make-command'
import { makeJob } from '../src/make-job'
import { makePolicy } from '../src/make-policy'
import { makeResource } from '../src/make-resource'
import { parseFields, scaffoldCrud } from '../src/scaffold-crud'

/**
 * No generator replaces a file somebody already wrote. `buddy make:action
 * Checkout` a second time used to put the empty stub over the working action.
 */

const created = new Set<string>()
const MINE = '// written by hand\n'

function occupy(path: string): string {
  created.add(path)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, MINE)
  return path
}

afterEach(() => {
  setDryRun(false)
  for (const path of created)
    rmSync(path, { force: true })
  created.clear()
})

type Maker = (options: { name: string, force?: boolean }) => Promise<unknown>

const makers: Array<[string, Maker, string]> = [
  ['action', createAction, p.userActionsPath('ZzOverwrite.ts')],
  ['component', createComponent, p.userComponentsPath('ZzOverwrite.stx')],
  ['factory', createFactory, p.userDatabasePath('factories/ZzOverwriteFactory.ts')],
  ['function', createFunction, p.userFunctionsPath('ZzOverwrite.ts')],
  ['language', createLanguage, p.projectPath('locales/ZzOverwrite.yml')],
  ['middleware', createMiddleware, p.userMiddlewarePath('ZzOverwrite.ts')],
  ['model', createModel, p.userModelsPath('ZzOverwrite.ts')],
  ['notification', createNotification, p.userNotificationsPath('ZzOverwrite.ts')],
  ['page', createPage, p.userViewsPath('ZzOverwrite.stx')],
  ['command', options => makeCommand({ ...options, register: false }), p.commandsPath('ZzOverwrite.ts')],
  ['job', makeJob, p.userJobsPath('ZzOverwriteJob.ts')],
  ['policy', options => makePolicy({ ...options, register: false }), p.appPath('Policies/ZzOverwritePolicy.ts')],
  ['resource', makeResource, p.appPath('Resources/ZzOverwriteResource.ts')],
]

describe('make:* and existing files', () => {
  for (const [kind, maker, path] of makers) {
    it(`${kind}: keeps the file, says it failed, and overwrites only with force`, async () => {
      occupy(path)

      // A maker reports failure by throwing or by answering `false`.
      const outcome = await maker({ name: 'ZzOverwrite' }).then(result => result, (error: Error) => error)
      expect(outcome === false || outcome instanceof Error).toBe(true)
      expect(readFileSync(path, 'utf8')).toBe(MINE)

      await maker({ name: 'ZzOverwrite', force: true })
      expect(readFileSync(path, 'utf8')).not.toBe(MINE)
    })
  }

  it('changes nothing on a dry run, forced or not', async () => {
    const path = occupy(p.userJobsPath('ZzOverwriteJob.ts'))
    setDryRun(true)
    expect(await makeJob({ name: 'ZzOverwrite', force: true })).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(MINE)
  })

  it('writes a translation file where the app loads translations from', async () => {
    const path = p.projectPath('locales/zz-overwrite.yml')
    created.add(path)
    await createLanguage({ name: 'zz-overwrite' })
    expect(existsSync(path)).toBe(true)
  })
})

describe('scaffold:crud', () => {
  it('writes nothing when one of its files exists', async () => {
    const mine = occupy(p.userActionsPath('ZzCrudShowAction.ts'))
    const model = p.userModelsPath('ZzCrud.ts')
    created.add(model)

    await expect(scaffoldCrud('ZzCrud', { fields: 'title:string' })).rejects.toThrow('--force')
    expect(readFileSync(mine, 'utf8')).toBe(MINE)
    expect(existsSync(model)).toBe(false)
  })

  it('keeps decimals as decimals', () => {
    expect(parseFields('price:decimal, rate:float, qty:int')).toEqual([
      { name: 'price', type: 'decimal' },
      { name: 'rate', type: 'decimal' },
      { name: 'qty', type: 'number' },
    ])
  })

  it('names every field it cannot use', () => {
    expect(() => parseFields('first-name:string')).toThrow('first-name')
    expect(() => parseFields('price:money')).toThrow('unknown type')
    expect(() => parseFields('kind:constructor')).toThrow('unknown type')
    expect(() => parseFields('id:int')).toThrow('every table already')
    expect(() => parseFields('title,Title:text')).toThrow('listed twice')
  })
})

describe('published stubs and generator flags', () => {
  it('lets a flag that asks for a variant win over the stub', async () => {
    occupy(p.projectPath('stubs/action.stub'))
    occupy(p.projectPath('stubs/job.stub'))
    const action = p.userActionsPath('ZzStubbed.ts')
    const job = p.userJobsPath('ZzStubbedJob.ts')
    created.add(action)
    created.add(job)

    await createAction({ name: 'ZzStubbed' })
    expect(readFileSync(action, 'utf8')).toBe(MINE)
    await createAction({ name: 'ZzStubbed', withAuth: true, force: true })
    expect(readFileSync(action, 'utf8')).toContain('new Action(')

    await makeJob({ name: 'ZzStubbed' })
    expect(readFileSync(job, 'utf8')).toBe(MINE)
    await makeJob({ name: 'ZzStubbed', class: true, force: true } as Parameters<typeof makeJob>[0])
    expect(readFileSync(job, 'utf8')).toContain('export default class ZzStubbedJob')
  })
})
