import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCommandArgs } from '../deploy'
import { cleanCopy, removeMatchingFiles } from '../../../server/src/utils'

describe('core/deploy command parsing & config loading', () => {
  it('parses quoted and escaped build commands safely', () => {
    expect(parseCommandArgs('bun run build')).toEqual(['bun', 'run', 'build'])
    expect(parseCommandArgs('bun build --outdir "dist/my app" --define \'NODE_ENV="production"\'')).toEqual([
      'bun',
      'build',
      '--outdir',
      'dist/my app',
      '--define',
      'NODE_ENV="production"',
    ])
    expect(parseCommandArgs('bun run build\\ script.ts')).toEqual(['bun', 'run', 'build script.ts'])
    expect(parseCommandArgs('   ')).toEqual([])
    expect(() => parseCommandArgs('bun run "unterminated')).toThrow('Unterminated double quote')
    expect(() => parseCommandArgs("bun run 'unterminated")).toThrow('Unterminated single quote')
  })

  it('does not import app-only ~/config/cloud in deploy.ts', () => {
    const src = readFileSync(join(import.meta.dir, '../deploy.ts'), 'utf-8')
    expect(src).not.toContain("~/config/cloud")
    expect(src).toContain('@stacksjs/config')
    expect(src).toContain('parseCommandArgs(buildCommand)')
  })
})

describe('storage/framework/server build, staging, dev script & manifest fixes', () => {
  it('rewrites server import paths cleanly without stateful /g on .test()', () => {
    const buildSrc = readFileSync(join(import.meta.dir, '../../../server/build.ts'), 'utf-8')
    expect(buildSrc).toContain('original.replace(importPathPattern')
    expect(buildSrc).toContain('hasServerImport.test(original)')
    expect(buildSrc).not.toContain('if (importPathPattern.test(')
  })

  it('excludes storage/framework/server during cleanCopy and removes glob matches via Bun.Glob', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-server-utils-'))
    try {
      const storageDir = join(dir, 'storage')
      const serverStage = join(storageDir, 'framework', 'server')
      const nestedKeep = join(storageDir, 'logs')
      mkdirSync(serverStage, { recursive: true })
      mkdirSync(nestedKeep, { recursive: true })
      writeFileSync(join(nestedKeep, 'app.log'), 'hello')
      writeFileSync(join(nestedKeep, '.DS_Store'), 'junk')
      writeFileSync(join(serverStage, 'Dockerfile'), 'FROM oven/bun')

      const target = join(dir, 'out-storage')
      await cleanCopy(storageDir, target, { excludePaths: [serverStage] })

      expect(existsSync(join(target, 'logs', 'app.log'))).toBe(true)
      expect(existsSync(join(target, 'framework', 'server'))).toBe(false)

      const removed = removeMatchingFiles(target, '**/.DS_Store')
      expect(removed).toBe(1)
      expect(existsSync(join(target, 'logs', '.DS_Store'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never copies plaintext .env into storage/framework/server/.env, fixes dev mounts, and declares runtime deps', () => {
    const utilsSrc = readFileSync(join(import.meta.dir, '../../../server/src/utils.ts'), 'utf-8')
    expect(utilsSrc).not.toContain("frameworkPath('server/.env')")
    expect(utilsSrc).toContain("excludePaths: [frameworkPath('server')]")

    const devScript = readFileSync(join(import.meta.dir, '../../../server/dev'), 'utf-8')
    expect(devScript).toContain('"$APP_DIR:/usr/src/app"')
    expect(devScript).toContain('"$CONFIG_DIR:/usr/src/config"')
    expect(devScript).toContain('"$DOCS_DIR:/usr/src/docs"')
    expect(devScript).toContain('"$ROUTES_DIR:/usr/src/routes"')
    expect(devScript).toContain('"$STORAGE_DIR:/usr/src/storage"')
    expect(devScript).not.toContain('/usr/src/app/app')

    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '../../../server/package.json'), 'utf-8'))
    expect(pkg.dependencies).toHaveProperty('@stacksjs/server')
    expect(pkg.dependencies).toHaveProperty('@stacksjs/config')
    expect(pkg.dependencies).toHaveProperty('@stacksjs/build')
    expect(pkg.dependencies).toHaveProperty('@stacksjs/cli')
    expect(pkg.dependencies).toHaveProperty('@stacksjs/strings')
  })
})
