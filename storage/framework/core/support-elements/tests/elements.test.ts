import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const tags = [
  'hq-support-help-search',
  'hq-support-launcher',
  'hq-support-messenger',
  'hq-support-ticket-form',
  'hq-support-ticket-status',
] as const

test('builds standalone support web components, declarations, manifest, and loader', async () => {
  const build = Bun.spawn([process.execPath, '--no-env-file', join(root, 'build.ts')], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([
    build.exited,
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
  ])
  expect(code, `${stdout}\n${stderr}`).toBe(0)

  const dist = join(root, 'dist')
  for (const file of ['bundle.js', 'index.d.ts', 'ssr.js', 'ssr.d.ts', 'custom-elements.json', 'loader.js', 'loader.d.ts'])
    expect(existsSync(join(dist, file)), `missing ${file}`).toBe(true)

  for (const tag of tags) {
    for (const ext of ['.js', '.d.ts', '.css'])
      expect(existsSync(join(dist, `${tag}${ext}`)), `missing ${tag}${ext}`).toBe(true)
  }

  const manifest = JSON.parse(readFileSync(join(dist, 'custom-elements.json'), 'utf8')) as {
    modules?: Array<{ declarations?: Array<{ tagName?: string }> }>
  }
  const declaredTags = (manifest.modules ?? [])
    .flatMap(mod => mod.declarations ?? [])
    .map(decl => decl.tagName)
    .filter((tag): tag is string => typeof tag === 'string')
    .sort()
  expect(declaredTags).toEqual([...tags])

  const bundle = readFileSync(join(dist, 'bundle.js'), 'utf8')
  const loader = readFileSync(join(dist, 'loader.js'), 'utf8')
  const blocked = /process\.env|SUPPORTHQ_(?:READ_)?KEY|STRIPE_SECRET_KEY|AWS_SECRET_ACCESS_KEY|app\/Support\//
  expect(blocked.test(bundle)).toBe(false)
  expect(blocked.test(loader)).toBe(false)
  expect(loader).toContain('./bundle.js')
}, 60000)
