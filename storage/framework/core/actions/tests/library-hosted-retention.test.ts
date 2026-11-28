import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostedLibraryHandler, retainHostedLibraryRevision } from '../src/library/hosted-retention'

const pkg = {
  name: '@fixture/hosted',
  hosted: { outputDir: 'public/widgets', base: '/widgets', entry: 'public/elements.js', retainRevisions: true },
}
const revisionA = `1.0.0-${'a'.repeat(32)}`
const revisionB = `1.1.0-${'b'.repeat(32)}`
const legacyRevision = `0.9.0-${'c'.repeat(16)}`

async function writeRelease(root: string, revision: string, message: string, legacy = false) {
  const dir = join(root, 'public/widgets', revision)
  const source = `export default ${JSON.stringify(message)}`
  const nested = 'assets/icon.svg'
  const immutableEntrypoint = `/widgets/${revision}/bundle.js`
  const stable = `export { default } from '${immutableEntrypoint}'\n`
  const icon = '<svg xmlns="http://www.w3.org/2000/svg"/>'
  const files = new Map([[immutableEntrypoint, source], [`/widgets/${revision}/${nested}`, icon], ['/elements.js', stable]])
  const manifest = JSON.stringify({
    schemaVersion: 1,
    ...(legacy ? { version: revision } : { name: pkg.name, version: revision.split('-')[0], revision }),
    entrypoint: '/elements.js',
    immutableEntrypoint,
    files: [...files].map(([path, content]) => ({
      path,
      bytes: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    })),
  })
  await mkdir(join(dir, 'assets'), { recursive: true })
  await Bun.write(join(dir, 'bundle.js'), source)
  await Bun.write(join(dir, nested), icon)
  await Bun.write(join(dir, 'manifest.json'), manifest)
  await Bun.write(join(root, 'public/widgets/manifest.json'), manifest)
  await Bun.write(join(root, 'public/elements.js'), stable)
  return { immutableEntrypoint, source, manifest, stable, icon }
}

test('immutable files survive a release switch and rollback while stable aliases follow the active release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hosted-revisions-'))
  let server: Bun.Server<undefined> | undefined
  try {
    const first = join(root, 'release-a'), second = join(root, 'release-b'), legacy = join(root, 'old-release')
    const storage = join(root, 'shared')
    const [a, b, old] = await Promise.all([
      writeRelease(first, revisionA, 'first'), writeRelease(second, revisionB, 'second'), writeRelease(legacy, legacyRevision, 'previous format', true),
    ])
    await Promise.all([
      retainHostedLibraryRevision(legacy, storage, pkg, legacyRevision),
      retainHostedLibraryRevision(legacy, storage, pkg, legacyRevision),
    ])
    let active = first
    const handlers = { first: await createHostedLibraryHandler(first, storage, [pkg]), second: await createHostedLibraryHandler(second, storage, [pkg]) }
    let handler = handlers.first
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname
        return await handler(request, path) ?? (['/elements.js', '/widgets/manifest.json'].includes(path)
          ? new Response(Bun.file(join(active, 'public', path)))
          : new Response('Missing', { status: 404 }))
      },
    })
    const get = (path: string, options?: RequestInit) => fetch(new URL(path, server!.url), options)
    for (const [install, selected, expected] of [[second, handlers.second, b], [first, handlers.first, a]] as const) {
      active = install
      handler = selected
      expect(await (await get('/elements.js')).text()).toBe(expected.stable)
      expect(await (await get('/widgets/manifest.json')).text()).toBe(expected.manifest)
      for (const release of [a, b, old]) {
        const retained = await get(release.immutableEntrypoint, { headers: { Origin: 'https://customer.example' } })
        expect(retained.status).toBe(200)
        expect(retained.headers.get('Content-Type')).toMatch(/javascript/)
        expect(retained.headers.get('Access-Control-Allow-Origin')).toBe('*')
        expect(retained.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')
        expect(await retained.text()).toBe(release.source)
        const head = await get(release.immutableEntrypoint, { method: 'HEAD' })
        expect(head.headers.get('Content-Length')).toBe(String(Buffer.byteLength(release.source)))
        expect(await head.text()).toBe('')
      }
      expect(await (await get(`/widgets/${revisionA}/manifest.json`)).text()).toBe(a.manifest)
      expect(await (await get(`/widgets/${revisionA}/assets/icon.svg`)).text()).toBe(a.icon)
      for (const path of ['/api/secret', '/elements.js/private', `/widgets/${revisionA}/.env`, `/widgets/${revisionA}%2f.env`, `/widgets/${revisionA}/assets/`])
        expect((await get(path)).status).toBe(404)
      expect((await get(a.immutableEntrypoint, { method: 'POST' })).status).toBe(404)
    }
  }
  finally {
    server?.stop(true)
    await rm(root, { recursive: true, force: true })
  }
})

test('digest failures, aliases and revision collisions cannot publish new bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hosted-revision-validation-'))
  try {
    const first = join(root, 'first'), broken = join(root, 'broken'), outside = join(root, 'outside.js')
    const storage = join(root, 'shared')
    const a = await writeRelease(first, revisionA, 'first')
    await writeRelease(broken, revisionB, 'second')
    const file = join(broken, 'public/widgets', revisionB, 'bundle.js')
    await Bun.write(file, 'export default "damage"')
    await expect(retainHostedLibraryRevision(broken, storage, pkg)).rejects.toThrow('SHA-256')
    await Bun.write(outside, 'export default "second"')
    await rm(file)
    await symlink(outside, file)
    await expect(retainHostedLibraryRevision(broken, storage, pkg)).rejects.toThrow('symbolic link')
    const handler = await createHostedLibraryHandler(first, storage, [pkg])
    const path = `/widgets/${revisionB}/bundle.js`
    expect(await handler(new Request(`https://example.test${path}`), path)).toBeUndefined()

    await writeRelease(broken, revisionA, 'conflict')
    await expect(retainHostedLibraryRevision(broken, storage, pkg)).rejects.toThrow('Retained hosted revision changed')
    expect(await (await handler(new Request(`https://example.test${a.immutableEntrypoint}`), a.immutableEntrypoint))?.text()).toBe(a.source)
    const [folder] = await readdir(storage)
    expect(await readdir(join(storage, folder!))).toEqual([revisionA])
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
})
