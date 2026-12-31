import type { LibraryHostedOptions } from '@stacksjs/types/library'
import type { LibraryHostedManifest } from './hosted'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readBoundedTextFile } from '@stacksjs/storage/bounded-text-file'

type HostedPackage = { name: string, hosted: LibraryHostedOptions }

const manifestName = 'manifest.json'
const revisionPattern = /^[a-z\d][a-z\d.+-]*-(?:[a-f\d]{16}|[a-f\d]{32})$/i

function isPublicPath(path: string): boolean {
  return !/[\\\s\0?#%:]/.test(path) && path.split('/').every(part => part.length > 0 && !part.startsWith('.'))
}

function mountPrefix(pkg: HostedPackage): string {
  const { outputDir } = pkg.hosted
  if (!outputDir.startsWith('public/') || !isPublicPath(outputDir))
    throw new Error(`Invalid hosted output directory for ${pkg.name}: ${outputDir}`)

  return `/${outputDir.slice('public/'.length)}/`
}

function packageDirectory(storage: string, pkg: HostedPackage): string {
  return join(storage, createHash('sha256').update(pkg.name).digest('hex'))
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function regularFile(path: string) {
  const canonical = await realpath(path)
  if (canonical !== path)
    throw new Error(`Hosted artifact cannot contain a symbolic link: ${path}`)

  const stat = await lstat(path)
  if (!stat.isFile())
    throw new Error(`Hosted artifact is not a regular file: ${path}`)

  return stat
}

/**
 * Copy the active release's verified immutable files into the site's shared storage.
 * Passing a different release root allows seeding a previously qualified release.
 * Stable paths still belong to each release and switch with the application.
 */
export async function retainHostedLibraryRevision(root: string, storage: string, pkg: HostedPackage, approvedRevision?: string): Promise<void> {
  mountPrefix(pkg)
  if (approvedRevision !== undefined && !revisionPattern.test(approvedRevision))
    throw new Error(`Invalid approved hosted revision for ${pkg.name}`)

  const publicRoot = join(await realpath(root), 'public')
  const output = join(publicRoot, pkg.hosted.outputDir.slice('public/'.length))
  const manifestPath = approvedRevision === undefined ? join(output, manifestName) : join(output, approvedRevision, manifestName)
  await regularFile(manifestPath)
  const readManifest = (path: string) => readBoundedTextFile(path, { maxBytes: 1024 * 1024 })
  const contents = await readManifest(manifestPath)
  const manifest: LibraryHostedManifest = JSON.parse(contents)
  // An operator can explicitly seed a verified, pre-native manifest whose
  // content-addressed version was the revision and had no package name.
  const legacy = approvedRevision !== undefined && manifest?.name === undefined
    && manifest?.revision === undefined && manifest?.version === approvedRevision
  const revision = legacy ? approvedRevision : manifest?.revision
  const { base, entry } = pkg.hosted
  const origin = base.startsWith('https://') ? new URL(base).origin : ''

  if (manifest?.schemaVersion !== 1 || (!legacy && manifest.name !== pkg.name)
    || typeof revision !== 'string' || !revisionPattern.test(revision)
    || (approvedRevision !== undefined && revision !== approvedRevision)
    || !entry.startsWith('public/') || !isPublicPath(entry)
    || manifest.entrypoint !== `${origin}/${entry.slice('public/'.length)}` || !Array.isArray(manifest.files))
    throw new Error(`Invalid hosted manifest for ${pkg.name}`)

  const prefix = `${base.replace(/\/$/, '')}/${revision}/`
  const files = new Map<string, { bytes: number, sha256: string }>()

  for (const file of manifest.files) {
    if (file?.path === manifest.entrypoint)
      continue

    const name = typeof file?.path === 'string' && file.path.startsWith(prefix) ? file.path.slice(prefix.length) : ''
    if (!isPublicPath(name) || name === manifestName || files.has(name) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[a-f\d]{64}$/.test(file.sha256))
      throw new Error(`Invalid immutable hosted file in ${pkg.name} ${revision}`)

    files.set(name, file)
  }

  if (typeof manifest.immutableEntrypoint !== 'string' || !manifest.immutableEntrypoint.startsWith(prefix) || !files.has(manifest.immutableEntrypoint.slice(prefix.length)))
    throw new Error(`Missing immutable entrypoint in ${pkg.name} ${revision}`)

  const source = join(output, revision)
  const sourceManifest = join(source, manifestName)
  await regularFile(sourceManifest)
  if (await readManifest(sourceManifest) !== contents)
    throw new Error(`Hosted manifests disagree for ${pkg.name} ${revision}`)

  await mkdir(storage, { recursive: true })
  const folder = packageDirectory(await realpath(storage), pkg)
  await mkdir(folder, { recursive: true })
  if (await realpath(folder) !== folder)
    throw new Error(`Retained hosted library directory cannot be a symbolic link: ${folder}`)

  const target = join(folder, revision)
  const staged = await mkdtemp(join(folder, '.incoming-'))

  try {
    for (const [name, identity] of files) {
      const from = join(source, name)
      if ((await regularFile(from)).size !== identity.bytes)
        throw new Error(`Hosted file size mismatch: ${from}`)

      const to = join(staged, name)
      await mkdir(dirname(to), { recursive: true })
      await copyFile(from, to)
      await verifyHostedFile(to, identity)
    }

    await Bun.write(join(staged, manifestName), contents)

    try {
      await rename(staged, target)
    }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error

      const existingManifest = join(target, manifestName)
      await regularFile(existingManifest)
      if (await readManifest(existingManifest) !== contents)
        throw new Error(`Retained hosted revision changed for ${pkg.name} ${revision}`, { cause: error })

      for (const [name, identity] of files)
        await verifyHostedFile(join(target, name), identity)
    }
  }
  finally {
    await rm(staged, { recursive: true, force: true })
  }
}

async function verifyHostedFile(path: string, identity: { bytes: number, sha256: string }): Promise<void> {
  const hash = createHash('sha256')
  if ((await regularFile(path)).size !== identity.bytes)
    throw new Error(`Hosted file size mismatch: ${path}`)

  for await (const chunk of Bun.file(path).stream())
    hash.update(chunk)
  if (hash.digest('hex') !== identity.sha256)
    throw new Error(`Hosted file SHA-256 mismatch: ${path}`)
}

/** Mount only retained immutable paths. Stable aliases use the ordinary public directory. */
export async function createHostedLibraryHandler(
  root: string,
  storage: string,
  packages: readonly HostedPackage[],
): Promise<(request: Request, pathname: string) => Promise<Response | undefined>> {
  await mkdir(storage, { recursive: true })
  const shared = await realpath(storage)
  const mounts = new Map<string, string>()
  for (const pkg of packages) {
    const prefix = mountPrefix(pkg)
    if (mounts.has(prefix))
      throw new Error(`Two hosted libraries claim ${prefix}`)

    await retainHostedLibraryRevision(root, shared, pkg)
    mounts.set(prefix, packageDirectory(shared, pkg))
  }

  return async (request: Request, pathname: string): Promise<Response | undefined> => {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return

    const decoded = decodeURIComponentSafe(pathname)
    if (decoded === undefined)
      return

    for (const [prefix, folder] of mounts) {
      if (!decoded.startsWith(prefix))
        continue

      const suffix = decoded.slice(prefix.length)
      const revision = suffix.split('/', 1)[0]!
      if (!revisionPattern.test(revision) || suffix.length <= revision.length + 1 || !isPublicPath(suffix))
        continue

      const path = join(folder, suffix)

      try {
        const stat = await regularFile(path)
        const file = Bun.file(path)
        return new Response(request.method === 'HEAD' ? null : file, { headers: {
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Content-Type': file.type || 'application/octet-stream',
          'Content-Length': String(stat.size),
          'X-Content-Type-Options': 'nosniff',
        } })
      }
      catch (error) {
        if (!missing(error)) throw error
      }
    }
  }
}

function decodeURIComponentSafe(value: string): string | undefined {
  try { return decodeURIComponent(value) }
  catch { return undefined }
}
