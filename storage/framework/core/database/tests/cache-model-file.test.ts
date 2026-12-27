import { describe, expect, it } from 'bun:test'
import process from 'node:process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cacheModelFile, deleteTypeScriptFiles } from '../src/drivers/helpers'

// `cache/models` used to be written with `mkdir -p && cp`, and `cp` answers
// "File exists" when another process creates the destination between its
// check and its write. Two test files refreshing their databases at the same
// moment made one of them fail in setup.
describe('cacheModelFile', () => {
  it('creates the directory, replaces an older copy and leaves no temporary files', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-cache-model-'))
    try {
      const source = join(root, 'Team.ts')
      const destination = join(root, 'cache', 'models', 'Team.ts')
      writeFileSync(source, 'export default { name: "Team" }\n')
      cacheModelFile(source, destination)
      writeFileSync(source, 'export default { name: "Team", attributes: {} }\n')
      cacheModelFile(source, destination)
      expect(readFileSync(destination, 'utf8')).toBe('export default { name: "Team", attributes: {} }\n')
      expect(readdirSync(join(root, 'cache', 'models'))).toEqual(['Team.ts'])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets many processes record the same model at once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-cache-model-'))
    try {
      const source = join(root, 'PaymentMethod.ts')
      const destination = join(root, 'cache', 'models', 'PaymentMethod.ts')
      const body = `export default ${JSON.stringify({ attributes: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`field${i}`, i])) })}\n`
      writeFileSync(source, body)
      const helpers = join(import.meta.dir, '../src/drivers/helpers.ts')
      const script = `const { cacheModelFile } = await import(${JSON.stringify(helpers)}); for (let i = 0; i < 25; i++) cacheModelFile(${JSON.stringify(source)}, ${JSON.stringify(destination)})`
      const children = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' }))
      const results = await Promise.all(children.map(async child => ({ code: await child.exited, stderr: await new Response(child.stderr).text() })))
      for (const result of results)
        expect(result.code, result.stderr).toBe(0)
      expect(readFileSync(destination, 'utf8')).toBe(body)
      expect(readdirSync(join(root, 'cache', 'models'))).toEqual(['PaymentMethod.ts'])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('rewrites relative imports so cached models remain importable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-cache-model-rel-'))
    try {
      mkdirSync(join(root, 'defaults', 'app', 'Models'), { recursive: true })
      writeFileSync(join(root, 'defaults', 'app', 'password-policy.ts'), 'export const PASSWORD_MIN_LENGTH = 12\n')
      const source = join(root, 'defaults', 'app', 'Models', 'User.ts')
      const destination = join(root, 'cache', 'models', 'User.ts')
      writeFileSync(source, `import { PASSWORD_MIN_LENGTH } from '../password-policy'\nexport default { name: 'User', min: PASSWORD_MIN_LENGTH }\n`)

      cacheModelFile(source, destination)

      const loaded = (await import(`${destination}?t=${Date.now()}`)).default as { name: string, min: number }
      expect(loaded).toEqual({ name: 'User', min: 12 })
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Clearing the same directory used to check that a file existed and then spawn
// `rm`, which failed with "No such file or directory" when another run got there
// between the two.
describe('deleteTypeScriptFiles', () => {
  it('removes only TypeScript files and accepts a missing directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-delete-models-'))
    try {
      for (const name of ['A.ts', 'B.ts', 'keep.json'])
        writeFileSync(join(root, name), '')
      await deleteTypeScriptFiles(root)
      expect(readdirSync(root)).toEqual(['keep.json'])
      await deleteTypeScriptFiles(join(root, 'missing'))
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets several callers clear one directory at once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-delete-models-'))
    try {
      for (let i = 0; i < 100; i++)
        writeFileSync(join(root, `Model${i}.ts`), '')
      await Promise.all(Array.from({ length: 6 }, () => deleteTypeScriptFiles(root)))
      expect(readdirSync(root)).toEqual([])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
