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

// Known upstream package still awaiting npm Trusted Publisher update for
// stacksjs/ts-dns so @stacksjs/dnsx@0.2.7+ can publish (stacksjs/stacks#3383).
// Drop this entry once @stacksjs/dnsx is bumped past 0.2.3.
const ALLOWED_GIT_HOOKS_POSTINSTALL = new Set(['@stacksjs/dnsx@0.2.3'])

test('no installed dependency runs git-hooks in an install lifecycle script (stacksjs/stacks#3383)', () => {
  const nodeModules = join(root, 'node_modules')
  if (!existsSync(nodeModules))
    return

  const offenders: string[] = []
  const scan = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.'))
        continue

      const full = join(dir, entry.name)
      if (entry.name.startsWith('@') && entry.isDirectory()) {
        scan(full)
        continue
      }

      if (entry.isSymbolicLink())
        continue

      const manifestPath = join(full, 'package.json')
      if (existsSync(manifestPath)) {
        try {
          const pkg = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
            name?: string
            version?: string
            scripts?: Record<string, unknown>
          }
          const id = `${pkg.name ?? entry.name}@${pkg.version ?? 'unknown'}`
          const scripts = pkg.scripts ?? {}
          for (const hook of ['preinstall', 'install', 'postinstall'] as const) {
            const cmd = scripts[hook]
            if (typeof cmd === 'string' && /\b(?:bun-)?git-hooks\b/i.test(cmd) && !ALLOWED_GIT_HOOKS_POSTINSTALL.has(id))
              offenders.push(`${id} (${hook}: ${cmd})`)
          }
        }
        catch {
          // Ignore unreadable third-party manifests.
        }
      }

      const nested = join(full, 'node_modules')
      if (existsSync(nested))
        scan(nested)
    }
  }

  scan(nodeModules)
  expect(offenders.sort()).toEqual([])
})
