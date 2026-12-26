import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InfrastructureGenerator } from '@stacksjs/ts-cloud'
import { deployedImage, useContainerImage } from '../src/deploy/container-image'
import { runAfterDeployHook } from '../src/deploy/hooks'
import { findStack, settledStack } from '../src/deploy/stack-state'
import { staticCacheControl } from '../src/deploy/static-assets'

describe('the caching of a static site', () => {
  it('is for good only when the name changes with the content', () => {
    for (const key of ['_stx/runtime.316565e1.js', '_stx/css.c1b7f7b1.css', 'assets/chunk-4f4k9shk.js', 'img/hero.0a1b2c3d4e5f.png'])
      expect(staticCacheControl(key), key).toBe('public, max-age=31536000, immutable')
    for (const key of ['favicon.ico', 'assets/styles/main.css', 'sitemap.xml', 'images/logo-business.png', 'images/iphone-15promax.png', 'photos/trip-20240101.jpg', 'js/jquery-3.6.0.min.js', 'fonts/inter.woff2'])
      expect(staticCacheControl(key), key).toBe('public, max-age=0, must-revalidate')
  })

  it('is never for a page, wherever it sits', () => {
    for (const key of ['index.html', 'about.html', 'docs/guide/index.html', 'page.316565e1.html'])
      expect(staticCacheControl(key), key).toBe('no-cache, no-store, must-revalidate')
  })
})

describe('the container image a deploy pushed', () => {
  const generate = () => new InfrastructureGenerator({
    config: {
      project: { name: 'Acme', slug: 'acme', region: 'us-east-1' },
      mode: 'serverless',
      environments: { staging: { type: 'staging' } },
      infrastructure: { containers: { api: { port: 3000 } } },
    } as never,
    environment: 'staging',
  }).generate().getBuilder().build() as Parameters<typeof useContainerImage>[0]

  it('is the one every container of the generated stack runs', () => {
    const { repository, uri } = deployedImage({ accountId: '123456789012', region: 'us-east-1', projectName: 'acme', environment: 'staging', tag: 't1' })
    expect(repository).toBe('acme-staging-api')
    expect(JSON.stringify(generate())).toContain('/acme:latest')

    const template = JSON.stringify(useContainerImage(generate(), 'acme', uri))
    expect(template).toContain('123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-staging-api:t1')
    expect(template).not.toContain('/acme:latest')
  })

  it('stops the deploy when the stack has no container for it', () => {
    expect(() => useContainerImage(generate(), 'other', 'image:t1')).toThrow('would not be deployed')
    expect(useContainerImage({ Resources: {} }, 'acme', 'image:t1')).toEqual({ Resources: {} })
  })
})

describe('the state of a stack', () => {
  const reader = (...answers: Array<string | Error>) => {
    const waits: string[] = []
    return {
      waits,
      describeStacks: async () => {
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!
        if (answer instanceof Error)
          throw answer
        return { Stacks: [{ StackStatus: answer }] }
      },
      waitForStack: async (_name: string, type: string) => { waits.push(type) },
    }
  }
  const missing = new Error('ValidationError: Stack with id acme-cloud does not exist')
  const expired = new Error('ExpiredToken: The security token included in the request is expired')

  it('is missing only when CloudFormation says so', async () => {
    expect(await findStack(reader(missing), 'acme-cloud')).toBeUndefined()
    expect(await findStack(reader('DELETE_COMPLETE'), 'acme-cloud')).toBeUndefined()
    await expect(findStack(reader(expired), 'acme-cloud')).rejects.toThrow('security token')
    await expect(settledStack(reader('UPDATE_IN_PROGRESS', expired), 'acme-cloud')).rejects.toThrow('security token')
  })

  it('is read again after a running operation', async () => {
    const updating = reader('UPDATE_IN_PROGRESS', 'UPDATE_ROLLBACK_COMPLETE')
    expect((await settledStack(updating, 'acme-cloud'))?.StackStatus).toBe('UPDATE_ROLLBACK_COMPLETE')
    expect(updating.waits).toEqual(['stack-update-complete'])
    expect(await settledStack(reader('DELETE_IN_PROGRESS', missing), 'acme-cloud')).toBeUndefined()
  })
})

describe('the afterDeploy hook', () => {
  const roots: string[] = []
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
  const project = (source?: string) => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-after-deploy-'))
    roots.push(root)
    mkdirSync(join(root, 'cloud'))
    if (source !== undefined)
      writeFileSync(join(root, 'cloud/deploy-script.ts'), source)
    return root
  }
  const context = async () => ({ environment: 'staging', region: 'us-east-1', outputs: { Url: 'x' } })

  it('gets the outputs, is optional, and fails when it or an import of it fails', async () => {
    const root = project('export const afterDeploy = (given: object) => { Object.assign(globalThis, { afterDeployGot: given }) }')
    expect(await runAfterDeployHook(root, context)).toBe(true)
    expect((globalThis as { afterDeployGot?: object }).afterDeployGot).toEqual(await context())
    delete (globalThis as { afterDeployGot?: object }).afterDeployGot

    expect(await runAfterDeployHook(project(), async () => { throw new Error('read for nothing') })).toBe(false)
    await expect(runAfterDeployHook(project('import "./gone"\nexport const afterDeploy = () => {}'), context)).rejects.toThrow()
  })
})

describe('the deploy action', () => {
  const source = readFileSync(join(import.meta.dir, '../src/deploy/index.ts'), 'utf8')

  it('counts every step that failed', () => {
    for (const step of ['Documentation build', 'Blog build', 'afterDeploy hook', '404 page configuration', 'Tunnel deployment', 'DNS reconciliation'])
      expect(source).toMatch(new RegExp(`deployStepFailures\\.push\\(\`${step} failed`))
  })

  it('reconciles no domain the project did not name', () => {
    expect(source).not.toContain('stacksjs.com\'')
    expect(readFileSync(join(import.meta.dir, '../src/deploy/stack.ts'), 'utf8')).not.toContain('stacksjs.com')
  })

  it('builds the blog after the migrations it reads', () => {
    expect(source.indexOf('await buildBlogSite(')).toBeGreaterThan(source.indexOf('databaseMigrated = true'))
    expect(source).not.toContain('blogHtmlIsFresh')
  })
})
