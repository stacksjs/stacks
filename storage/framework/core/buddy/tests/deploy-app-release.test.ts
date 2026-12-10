import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APP_RELEASE_FILE, loadAppRelease } from '@stacksjs/env/app-release'
import { applyAppReleaseMetadata, resolveAppRelease } from '../src/deploy-app-release'

let scratch: string
beforeEach(() => { scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-app-release-'))) })
afterEach(() => { rmSync(scratch, { force: true, recursive: true }) })

test('reads the packaged checkout, with a valid CI SHA as the archive fallback', () => {
  const fallback = 'e'.repeat(40)
  expect(resolveAppRelease(scratch, fallback)).toBe(fallback)
  expect(resolveAppRelease(scratch, 'main')).toBeUndefined()
  const git = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: scratch, stderr: 'pipe' })
  expect(git('init', '--quiet').exitCode).toBe(0)
  expect(git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--quiet', '-m', 'fixture').exitCode).toBe(0)
  const commit = git('rev-parse', 'HEAD').stdout.toString().trim()
  expect(commit).toMatch(/^[a-f0-9]{40,64}$/)
  expect(resolveAppRelease(scratch, fallback)).toBe(commit)
})

test('the box preStart stamps the release directory and an older release keeps its own metadata', () => {
  const sites = { web: { start: 'bun start', preStart: ['bun install --frozen-lockfile'] }, docs: { root: 'docs' } }
  const web = new Map<string, string>()
  const first = 'a'.repeat(40)
  const second = 'b'.repeat(40)
  const names = ['old-release', 'new-release']
  for (const [index, sha] of [first, second].entries()) {
    web.set('web', sha)
    const directory = join(scratch, names[index]!)
    mkdirSync(directory)
    const prepared = applyAppReleaseMetadata(sites, web)
    expect(prepared.docs).toBe(sites.docs)
    expect(prepared.web.preStart[1]).toBe(sites.web.preStart[0])
    const outcome = Bun.spawnSync(['bash', '-eu', '-c', prepared.web.preStart[0]!], { cwd: directory, stderr: 'pipe' })
    expect(outcome.exitCode, outcome.stderr.toString()).toBe(0)
    expect(existsSync(join(directory, '.env'))).toBe(false)
  }
  const old: NodeJS.ProcessEnv = {}
  loadAppRelease(join(scratch, names[0]!), old)
  expect(old).toEqual({ APP_RELEASE: first, APP_RELEASE_ID: names[0] })
  const next: NodeJS.ProcessEnv = { APP_RELEASE: 'manual-override' }
  loadAppRelease(join(scratch, names[1]!), next)
  expect(next).toEqual({ APP_RELEASE: 'manual-override', APP_RELEASE_ID: names[1] })
  expect(existsSync(join(scratch, APP_RELEASE_FILE))).toBe(false)
})
