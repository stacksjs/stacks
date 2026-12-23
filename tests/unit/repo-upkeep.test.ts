import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const read = (path: string): string => readFileSync(join(root, path), 'utf8')

test('every published core package has a README, which is its page on the registry', () => {
  const core = join(root, 'storage/framework/core')
  const missing = readdirSync(core).filter((name) => {
    const manifest = join(core, name, 'package.json')
    return existsSync(manifest) && !JSON.parse(readFileSync(manifest, 'utf8')).private && !existsSync(join(core, name, 'README.md'))
  })
  expect(missing).toEqual([])
})

test('no page, component or email shows an em-dash', () => {
  const offenders: string[] = []
  for (const folder of ['resources', 'storage/framework/defaults/resources', 'storage/framework/defaults/views']) {
    for (const file of new Bun.Glob('**/*.stx').scanSync({ cwd: join(root, folder) })) {
      const shown = read(join(folder, file))
        .replace(/<!--[\s\S]*?-->|\{\{--[\s\S]*?--\}\}|\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|\s)\/\/.*$/gm, '')
      for (const line of shown.split('\n')) {
        // A lone dash is the mark for "no value", not punctuation.
        if (/[\w}.,)]\s?—|—\s?[\w{]/.test(line))
          offenders.push(`${folder}/${file}: ${line.trim().slice(0, 120)}`)
      }
    }
  }
  expect(offenders).toEqual([])
})

test('a push runs the lockfile and generated-docs checks, and only scripts that exist', () => {
  const { scripts, 'git-hooks': hooks } = JSON.parse(read('package.json'))
  expect(hooks['pre-push']).toBe('bun run check:push')
  expect(scripts['check:push']).toContain('deps:lockfile:check')
  for (const [, name] of scripts['check:push'].matchAll(/bun run ([\w:-]+)/g))
    expect(scripts).toHaveProperty(name)
  for (const [, path] of scripts['check:push'].matchAll(/bun (\.\S+)/g))
    expect(existsSync(join(root, path))).toBe(true)
})
