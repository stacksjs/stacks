import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyLocalSourceUpgrade, LOCAL_SOURCE_DIR, LocalSourceError, previewLocalSourceUpgrade, readLocalSourceRecord, resolveLocalSource, returnToRegistryPackages } from '../src/upgrade/local-source'

/**
 * `buddy upgrade --from <checkout>` in a package-based app (stacksjs/stacks#3539).
 *
 * A private registry serves `stacks` and `@stacksjs/greeting` 1.0.0, whose code
 * says "registry". A git checkout carries the same versions, and its greeting
 * builds to "local". The app installs from the registry, then takes the
 * checkout's source at the same version and returns.
 */
const scratch = mkdtempSync(join(tmpdir(), 'stacks-local-source-'))
const packages = join(import.meta.dir, '../src/upgrade/packages.ts')
const quiet = (): void => {}
let registry: ReturnType<typeof Bun.serve>
const published: Record<string, { version: string, dependencies: Record<string, string>, bytes: Uint8Array }> = {}

async function exec(command: string[], cwd: string, env: Record<string, string> = {}): Promise<{ code: number, output: string }> {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', ...env } })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, output: stdout + stderr }
}

async function publish(name: string, dependencies: Record<string, string>, code: string): Promise<void> {
  const source = join(scratch, 'published', name.replace('/', '__'))
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', dependencies }))
  writeFileSync(join(source, 'index.js'), code)
  const archive = join(source, 'package.tgz')
  expect((await exec(['bun', 'pm', 'pack', '--ignore-scripts', '--filename', archive], source)).code).toBe(0)
  published[name] = { version: '1.0.0', dependencies, bytes: readFileSync(archive) }
}

/** A Stacks checkout with the registry's versions and different code. */
async function checkout(name: string, message = 'local'): Promise<string> {
  const root = join(scratch, name)
  const core = join(root, 'storage/framework/core')
  mkdirSync(join(core, 'greeting'), { recursive: true })
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  writeFileSync(join(root, '.gitignore'), 'dist\nnode_modules\n')
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'stacks', version: '1.0.0', main: 'index.js', files: ['index.js'], dependencies: { '@stacksjs/greeting': '1.0.0' } }, null, 2))
  writeFileSync(join(core, 'index.js'), 'module.exports = require(\'@stacksjs/greeting\')\n')
  writeFileSync(join(core, 'greeting/package.json'), JSON.stringify({ name: '@stacksjs/greeting', version: '1.0.0', main: 'dist/index.js', files: ['dist'], scripts: { build: 'bun build.ts' } }, null, 2))
  writeFileSync(join(core, 'greeting/build.ts'), 'import { mkdirSync, readFileSync, writeFileSync } from \'node:fs\'\nmkdirSync(\'dist\', { recursive: true })\nwriteFileSync(\'dist/index.js\', `module.exports = ${JSON.stringify(readFileSync(\'message.txt\', \'utf8\').trim())}\\n`)\n')
  writeFileSync(join(core, 'greeting/message.txt'), `${message}\n`)
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init']])
    expect((await exec(['git', ...args], root)).code).toBe(0)
  return root
}

/** A package-based app installed from the registry. */
async function app(name: string, ignoreRuntime = true): Promise<string> {
  const root = join(scratch, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'bunfig.toml'), `[install]\nregistry = "http://127.0.0.1:${registry.port}/"\ncache = { dir = "${join(scratch, `cache-${name}`)}" }\n\n[install.scopes]\n"@stacksjs" = "http://127.0.0.1:${registry.port}/"\n`)
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name, private: true, dependencies: { stacks: '^1.0.0' }, overrides: { 'left-pad': '1.3.0' } }, null, 2)}\n`)
  writeFileSync(join(root, '.gitignore'), ignoreRuntime ? 'node_modules\nstorage/framework/runtime/\n' : 'node_modules\n')
  expect((await exec(['git', 'init', '-q'], root)).code).toBe(0)
  const installed = await exec(['bun', 'install'], root)
  expect(installed.code, installed.output).toBe(0)
  return root
}

async function greeting(root: string): Promise<string> {
  return (await exec(['bun', '-e', 'console.log(require(\'stacks\'))'], root)).output.trim()
}

function files(root: string): Record<string, string> {
  const hashes: Record<string, string> = {}
  for (const file of ['package.json', 'bun.lock', 'pantry.lock']) {
    const path = join(root, file)
    hashes[file] = existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'absent'
  }
  return hashes
}

async function gitStatus(root: string): Promise<string> {
  return (await exec(['git', 'status', '--porcelain'], root)).output
}

beforeAll(async () => {
  registry = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname.slice(1))
      if (path.startsWith('tarballs/')) {
        const entry = published[path.slice('tarballs/'.length)]
        return entry ? new Response(new Uint8Array(entry.bytes)) : new Response('not found', { status: 404 })
      }
      const entry = published[path]
      if (!entry) return new Response('not found', { status: 404 })
      return Response.json({ name: path, 'dist-tags': { latest: entry.version }, versions: { [entry.version]: {
        name: path,
        version: entry.version,
        dependencies: entry.dependencies,
        dist: { tarball: new URL(`/tarballs/${encodeURIComponent(path)}`, request.url).href, integrity: `sha512-${createHash('sha512').update(entry.bytes).digest('base64')}` },
      } } })
    },
  })
  await publish('@stacksjs/greeting', {}, 'module.exports = "registry"\n')
  await publish('stacks', { '@stacksjs/greeting': '1.0.0' }, 'module.exports = require(\'@stacksjs/greeting\')\n')
})

afterAll(() => {
  registry.stop(true)
  rmSync(scratch, { recursive: true, force: true })
})

describe('a package-based app on a Stacks checkout', () => {
  test('a path that is not a Stacks checkout is refused before anything changes', async () => {
    const root = await app('refuse')
    const before = files(root)
    expect(() => resolveLocalSource(join(scratch, 'nowhere'), root)).toThrow(/is not a Stacks checkout/)
    const unversioned = join(scratch, 'unversioned')
    cpSync(await checkout('versioned'), unversioned, { recursive: true })
    rmSync(join(unversioned, '.git'), { recursive: true, force: true })
    expect(() => resolveLocalSource(unversioned, root)).toThrow(/is not a git checkout/)
    expect(files(root)).toEqual(before)
  })

  test('the dry run names the source, the packages and the lockfile moves, and changes nothing', async () => {
    const root = await app('preview')
    const source = await checkout('preview-checkout')
    const before = files(root)
    const status = await gitStatus(source)
    const lines: string[] = []
    previewLocalSourceUpgrade(root, resolveLocalSource(source, root), line => lines.push(line))
    const text = lines.join('\n')
    expect(text).toContain(source)
    expect(text).toContain((await exec(['git', 'rev-parse', 'HEAD'], source)).output.trim().slice(0, 12))
    expect(text).toContain('stacks 1.0.0 and 1 @stacksjs packages')
    expect(text).toContain('bun.lock: 2 entries move from the registry')
    expect(text).toContain('your 1 other override stays')
    expect(text).toContain('Nothing was built, written or installed.')
    expect(files(root)).toEqual(before)
    expect(await gitStatus(source)).toBe(status)
    expect(existsSync(join(source, 'storage/framework/core/greeting/dist'))).toBe(false)
    expect(existsSync(join(root, LOCAL_SOURCE_DIR))).toBe(false)
  })

  test('the app runs the checkout\'s code at the same version, and the checkout stays clean', async () => {
    const root = await app('apply')
    const source = await checkout('apply-checkout')
    const status = await gitStatus(source)
    expect(await greeting(root)).toBe('registry')

    const record = await applyLocalSourceUpgrade(root, resolveLocalSource(source, root), { log: quiet })
    expect(await greeting(root)).toBe('local')
    expect(await gitStatus(source)).toBe(status)
    expect(record).toMatchObject({ checkout: source, version: '1.0.0', changes: 0, packages: ['@stacksjs/greeting', 'stacks'] })
    expect(readLocalSourceRecord(root)).toEqual(record)

    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    expect(manifest.overrides['left-pad']).toBe('1.3.0')
    expect(manifest.overrides.stacks).toBe(`file:./${LOCAL_SOURCE_DIR}/${record.directory}/stacks-1.0.0.tgz`)
    const lock = readFileSync(join(root, 'bun.lock'), 'utf8')
    expect(lock).toContain(`"@stacksjs/greeting@./${LOCAL_SOURCE_DIR}/${record.directory}/stacksjs-greeting-1.0.0.tgz"`)
    expect(lock).not.toContain(scratch)
  })

  test('a later change in the checkout reaches the app, and the return restores the registry byte for byte', async () => {
    const root = await app('roundtrip')
    const source = await checkout('roundtrip-checkout')
    const original = { manifest: readFileSync(join(root, 'package.json')), lock: readFileSync(join(root, 'bun.lock')) }

    await applyLocalSourceUpgrade(root, resolveLocalSource(source, root), { log: quiet })
    expect(await greeting(root)).toBe('local')
    writeFileSync(join(source, 'storage/framework/core/greeting/message.txt'), 'local, edited\n')
    const second = await applyLocalSourceUpgrade(root, resolveLocalSource(source, root), { log: quiet })
    expect(second.changes).toBe(1)
    expect(await greeting(root)).toBe('local, edited')

    expect(await returnToRegistryPackages(root, { log: quiet })).toBe(true)
    expect(readFileSync(join(root, 'package.json')).equals(original.manifest)).toBe(true)
    expect(readFileSync(join(root, 'bun.lock')).equals(original.lock)).toBe(true)
    expect(await greeting(root)).toBe('registry')
    expect(existsSync(join(root, LOCAL_SOURCE_DIR))).toBe(false)
    expect(await returnToRegistryPackages(root, { log: quiet })).toBe(false)
  })

  test('a failed build leaves the app as it was', async () => {
    const root = await app('broken-build')
    const source = await checkout('broken-build-checkout')
    writeFileSync(join(source, 'storage/framework/core/greeting/build.ts'), 'console.error(\'greeting does not compile\')\nprocess.exit(1)\n')
    const before = files(root)
    const error = await applyLocalSourceUpgrade(root, resolveLocalSource(source, root), { log: quiet }).catch(caught => caught)
    expect(error).toBeInstanceOf(LocalSourceError)
    expect(error.message).toContain('Building @stacksjs/greeting in the checkout failed')
    expect(error.message).toContain('greeting does not compile')
    expect(error.message).toContain('Nothing in this project changed.')
    expect(files(root)).toEqual(before)
    expect(existsSync(join(root, LOCAL_SOURCE_DIR))).toBe(false)
    expect(await greeting(root)).toBe('registry')
  })

  test('a failed install puts back the files and the installed packages', async () => {
    const root = await app('broken-install')
    const source = await checkout('broken-install-checkout')
    const manifest = join(source, 'storage/framework/core/greeting/package.json')
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), dependencies: { '@stacksjs/unpublished': '9.9.9' } }, null, 2))
    const before = files(root)
    const error = await applyLocalSourceUpgrade(root, resolveLocalSource(source, root), { log: quiet }).catch(caught => caught)
    expect(error).toBeInstanceOf(LocalSourceError)
    expect(error.message).toContain('Installing the local packages failed')
    expect(error.message).toContain('Restored package.json, the lockfiles and the installed packages.')
    expect(files(root)).toEqual(before)
    expect(existsSync(join(root, LOCAL_SOURCE_DIR))).toBe(false)
    expect(await greeting(root)).toBe('registry')
  })

  test('tarballs that git would not ignore are refused', async () => {
    const root = await app('unignored', false)
    const source = await checkout('unignored-checkout')
    const before = files(root)
    await expect(applyLocalSourceUpgrade(root, resolveLocalSource(source, root), { log: quiet })).rejects.toThrow(/is not ignored by git/)
    expect(files(root)).toEqual(before)
  })
})

describe('buddy upgrade in a package-based app', () => {
  async function upgrade(root: string, options: Record<string, unknown>): Promise<{ code: number, output: string }> {
    return exec(['bun', '-e', `import { upgradeStacksPackages } from ${JSON.stringify(packages)}\nawait upgradeStacksPackages(${JSON.stringify(root)}, ${JSON.stringify(options)})`], root)
  }

  test('--from previews the checkout instead of resolving the registry', async () => {
    const root = await app('dispatch-preview')
    const source = await checkout('dispatch-preview-checkout')
    const before = files(root)
    const result = await upgrade(root, { from: source, dryRun: true })
    expect(result.output).toContain('Local Stacks source (dry run)')
    expect(result.output).not.toContain('Upgrading the Stacks framework')
    expect(result.code).toBe(0)
    expect(files(root)).toEqual(before)
  })

  test('--from installs the checkout, and a plain dry run then describes the way back', async () => {
    const root = await app('dispatch-apply')
    const source = await checkout('dispatch-apply-checkout')
    const applied = await upgrade(root, { from: source, noPostinstall: true })
    expect(applied.code, applied.output).toBe(0)
    expect(await greeting(root)).toBe('local')

    const before = files(root)
    const preview = await upgrade(root, { dryRun: true })
    expect(preview.code, preview.output).toBe(0)
    expect(preview.output).toContain('This app runs Stacks from')
    expect(preview.output).toContain('first restores package.json, bun.lock and pantry.lock')
    expect(files(root)).toEqual(before)
  })
})
