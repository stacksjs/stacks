import type { DesktopUpdateManifest, ReleaseRecord, ReleaseRecordDownload, UpdateStore } from '@stacksjs/desktop-build'
import type { DesktopTargetName, DesktopUpdatesConfig } from '@stacksjs/types'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { isEncryptedValue } from '@stacksjs/env'
import {
  artifactUrlProblem,
  compareVersions,
  describeArtifact,
  mergeReleaseRecord,
  prepareDesktopUpdateManifest,
  publishPreparedDesktopUpdate,
  publishedArtifactUrl,
  releaseArtifactFormat,
  releaseRecordKey,
  releaseVersionProblem,
  signDesktopReleaseIndex,
  splitDesktopTarget,
  storageUpdateStore,
  updateArtifactKey,
  updateManifestKey,
  updatePublicKey,
  validateUpdateManifest,
  verifyDesktopReleaseIndex,
  verifyUpdateManifestSignature,
} from '@stacksjs/desktop-build'

/**
 * The half of `buddy release:desktop` that is the same for a web view app
 * (build/desktop-release.ts) and a native macOS one
 * (build/desktop-release-macos.ts): which key signs, where a release is
 * stored, what refuses it before anything is uploaded, and the publish itself.
 * One storage layout and one manifest format, so the feed and a download page
 * read either kind of app the same way.
 */

/** One target's artifacts, made and ready to publish. */
export interface PlannedRelease {
  target: DesktopTargetName
  /** Where its artifacts and its `latest.json` are staged. */
  directory: string
  /** The file an installed app updates from. */
  update: string
  /** What a person downloads, the usual choice first. */
  downloads: string[]
}

export interface ReleaseDestination {
  store: UpdateStore
  updates: DesktopUpdatesConfig
  channel: string
  prefix: string
  dryRun: boolean
}

/** The key a release signs with: `DESKTOP_UPDATE_PRIVATE_KEY`, which has to be the private half of a key the app trusts. */
export function releaseSigningKey(updates: DesktopUpdatesConfig, section: string, privateKey: string | undefined = process.env.DESKTOP_UPDATE_PRIVATE_KEY): { privateKey: string, keyId: string } {
  if (!privateKey) throw new Error('DESKTOP_UPDATE_PRIVATE_KEY is not set. It is the private half `buddy desktop:keygen` printed.')
  if (isEncryptedValue(privateKey)) {
    const envName = (process.env.NODE_ENV || process.env.APP_ENV || 'production').trim().toUpperCase()
    throw new Error(`DESKTOP_UPDATE_PRIVATE_KEY is still encrypted (missing or wrong DOTENV_PRIVATE_KEY_${envName} / DOTENV_PRIVATE_KEY). Decrypt the environment before signing a release.`)
  }
  const publicKey = updatePublicKey(privateKey)
  const keyId = Object.entries(updates.publicKeys).find(([, key]) => key === publicKey)?.[0]
  if (!keyId) throw new Error(`DESKTOP_UPDATE_PRIVATE_KEY does not match any key in ${section}.publicKeys: installed apps would refuse what it signs.`)
  return { privateKey, keyId }
}

/** The disk a release is written to. A dry run writes nowhere and names its URLs on a host that cannot resolve. */
export async function releaseStore(updates: DesktopUpdatesConfig, dryRun: boolean): Promise<UpdateStore> {
  return dryRun
    ? { read: async () => null, write: async () => {}, publicUrl: async key => `https://dry-run.invalid/${key}` }
    : storageUpdateStore(updates.disk)
}

/**
 * Why a target cannot be released at this version, thrown before anything is
 * built into an artifact: the URL its manifest would name is on this machine
 * (`DESKTOP_RELEASE_ALLOW_LOCAL_URL=1` lets one through, for rehearsing
 * against a local server), or the feed already serves this version or a newer
 * one. A feed never goes backwards and never serves two builds under one number.
 */
export async function assertReleasable(destination: ReleaseDestination, section: string, target: DesktopTargetName, version: string, updateFile: string): Promise<void> {
  const { platform, architecture } = splitDesktopTarget(target)
  const location = { platform, architecture, channel: destination.channel, prefix: destination.prefix }
  const { updates, store } = destination
  const existing = await store.read(updateManifestKey(location))
  const url = await publishedArtifactUrl({ store, artifactBaseUrl: updates.artifactBaseUrl, feedUrl: updates.feedUrl, ...location }, version, basename(updateFile))
  const unreachable = artifactUrlProblem(url)
  if (unreachable && process.env.DESKTOP_RELEASE_ALLOW_LOCAL_URL !== '1')
    throw new Error(`${target}: ${unreachable}. Set ${section}.${updates.artifactBaseUrl ? 'artifactBaseUrl' : 'feedUrl'} to the address the app is served from.`)
  const problem = releaseVersionProblem(version, existing ? validateUpdateManifest(JSON.parse(existing)).version : null, compareVersions)
  if (problem) throw new Error(`${target}: ${problem}`)
}

interface DesktopReleaseOptions extends ReleaseDestination {
  appName: string
  version: string
  sourceRevision: string
  /** Where `release.json` is kept locally, beside the staged targets. */
  releaseDir: string
}

export interface PublishReleaseOptions extends DesktopReleaseOptions {
  planned: PlannedRelease[]
  privateKey: string
  keyId: string
  notes?: string
}

interface PublishedTarget {
  target: DesktopTargetName
  manifest: DesktopUpdateManifest
  downloads: ReleaseRecordDownload[]
}

interface PreparedTarget extends PublishedTarget {
  updateFile: string
}

interface DesktopReleaseIndex {
  appName: string
  version: string
  sourceRevision: string
  channel: string
  prefix: string
  targets: PreparedTarget[]
}

function releaseIndexIdentity(options: DesktopReleaseOptions): Omit<DesktopReleaseIndex, 'targets'> {
  const { appName, version, sourceRevision, channel, prefix } = options
  return { appName, version, sourceRevision, channel, prefix }
}

async function preparePlannedReleases(options: PublishReleaseOptions) {
  const { store, updates, channel, prefix, version } = options
  const prepared = []
  for (const item of options.planned) {
    const { platform, architecture } = splitDesktopTarget(item.target)
    const location = { platform, architecture, channel, prefix }
    const destination = { store, artifactBaseUrl: updates.artifactBaseUrl, feedUrl: updates.feedUrl, ...location }
    const manifest = await prepareDesktopUpdateManifest({
      ...destination,
      artifact: item.update,
      version,
      sourceRevision: options.sourceRevision,
      privateKey: options.privateKey,
      keyId: options.keyId,
      notes: options.notes,
    })
    const others = new Map<string, ReleaseRecordDownload>()
    for (const file of item.downloads) {
      if (file === item.update) continue
      const { sha256, size } = await describeArtifact(file)
      const url = await publishedArtifactUrl(destination, version, basename(file))
      others.set(file, { name: basename(file), format: releaseArtifactFormat(file), url, sha256, bytes: size })
    }
    writeFileSync(join(item.directory, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const downloads = item.downloads.map(file => others.get(file) ?? { name: basename(file), format: releaseArtifactFormat(file), url: manifest.url, sha256: manifest.sha256, bytes: manifest.size })
    prepared.push({ item, destination, manifest, others, downloads })
  }

  return prepared
}

/** Publish a release when the same invocation prepares and delivers it. */
export async function publishPlannedReleases(options: PublishReleaseOptions): Promise<PublishedTarget[]> {
  const { store, updates, dryRun, version } = options
  const prepared = await preparePlannedReleases(options)
  const published: PublishedTarget[] = []
  for (const { item, destination, manifest, others, downloads } of prepared) {
    // Upload installers before the manifest that announces the version.
    for (const [file, expected] of others) {
      await store.write(updateArtifactKey(destination, version, expected.name), readPreparedArtifact(file, expected))
    }
    await publishPreparedDesktopUpdate({ ...destination, artifact: item.update, manifest, trustedKeys: updates.publicKeys })
    published.push({ target: item.target, manifest, downloads })
    await log.success(`${item.target}: ${dryRun ? 'would publish' : 'published'} ${basename(item.update)} (${manifest.size} bytes, sha256 ${manifest.sha256})`)
  }

  await publishReleaseRecord(options, published)
  return published
}

function readPreparedArtifact(file: string, expected: { bytes: number, sha256: string }): Buffer {
  const bytes = readFileSync(file)
  if (bytes.length !== expected.bytes || createHash('sha256').update(bytes).digest('hex') !== expected.sha256)
    throw new Error(`Release file does not match the staged SHA-256: ${file}`)
  return bytes
}

const releaseIndexFile = 'release-index.json'

/** Keep a signed inventory of the exact staged files for a subsequent CI job. */
export async function stageDesktopRelease(options: PublishReleaseOptions): Promise<string> {
  if (options.dryRun) throw new Error('Cannot retain a dry run for publication.')
  const targets: PreparedTarget[] = (await preparePlannedReleases(options)).map(({ item, manifest, downloads }) => {
    const targetDirectory = resolve(options.releaseDir, item.target)
    if ([item.update, ...item.downloads].some(file => resolve(file) !== join(targetDirectory, basename(file))))
      throw new Error(`All staged files must be in ${targetDirectory}.`)
    return { target: item.target, manifest, updateFile: basename(item.update), downloads }
  })
  const index = JSON.stringify({ ...releaseIndexIdentity(options), targets } satisfies DesktopReleaseIndex)
  const signature = signDesktopReleaseIndex(index, options.keyId, options.privateKey)
  const path = join(options.releaseDir, releaseIndexFile)
  writeFileSync(path, `${JSON.stringify({ index, signingKeyId: options.keyId, signature }, null, 2)}\n`)
  return path
}

async function storedArtifactMatches(store: UpdateStore, key: string, expected: { bytes: number, sha256: string }): Promise<boolean> {
  const artifact = await store.open!(key)
  if (!artifact) return false
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of await artifact.stream()) {
    size += chunk.byteLength
    hash.update(chunk)
  }
  if (size !== expected.bytes || hash.digest('hex') !== expected.sha256)
    throw new Error(`A different artifact already exists at ${key}.`)
  return true
}

function existingManifestMatches(value: string | null, manifest: DesktopUpdateManifest): boolean {
  if (!value) return false
  const current = validateUpdateManifest(JSON.parse(value))
  const comparison = compareVersions(current.version, manifest.version)
  if (comparison > 0) throw new Error(`The feed already serves a newer version: ${current.version}.`)
  if (comparison < 0) return false
  if (JSON.stringify(current) !== JSON.stringify(manifest))
    throw new Error(`The feed already serves a different signed manifest for ${manifest.version}.`)
  return true
}

/** Deliver the staged release without a signing key or packaging tools. */
export async function publishStagedDesktopRelease(options: DesktopReleaseOptions): Promise<void> {
  const { store, updates, prefix, channel, releaseDir, version, sourceRevision } = options
  if (!store.open || options.dryRun) throw new Error('Publishing a prepared release requires a live store that can verify its existing files.')
  const envelope = JSON.parse(readFileSync(join(releaseDir, releaseIndexFile), 'utf8')) as {
    index: string, signingKeyId: string, signature: string
  }
  verifyDesktopReleaseIndex(envelope.index, envelope.signingKeyId, envelope.signature, updates.publicKeys)
  const index = JSON.parse(envelope.index) as DesktopReleaseIndex
  const identity = releaseIndexIdentity(options)
  if (Object.entries(identity).some(([key, value]) => index[key as keyof typeof identity] !== value) || !index.targets.length)
    throw new Error('The signed release index does not match this app, version, source revision or destination.')

  // Refuse mismatches across all targets before the first upload.
  assertReleaseRecordCompatible(await store.read(releaseRecordKey({ channel, prefix })), options)
  const deliveries = []
  const targets = new Set<DesktopTargetName>()
  for (const { target, updateFile, manifest, downloads } of index.targets) {
    const { platform, architecture } = splitDesktopTarget(target)
    if (target !== `${platform}-${architecture}` || targets.has(target))
      throw new Error(`Duplicate or invalid target in the signed release index: ${target}`)
    targets.add(target)
    const destination = { store, platform, architecture, channel, prefix, artifactBaseUrl: updates.artifactBaseUrl, feedUrl: updates.feedUrl }
    const directory = join(releaseDir, target)
    const manifestKey = updateManifestKey(destination)
    verifyUpdateManifestSignature(validateUpdateManifest(manifest), updates.publicKeys)
    if (manifest.version !== version || manifest.sourceRevision !== sourceRevision || manifest.platform !== platform
      || manifest.architecture !== architecture || manifest.url !== await publishedArtifactUrl(destination, version, updateFile))
      throw new Error(`The signed update for ${target} does not match the release index.`)
    const published = existingManifestMatches(await store.read(manifestKey), manifest)
    const update = { name: updateFile, bytes: manifest.size, sha256: manifest.sha256 }
    const files = [update, ...downloads.filter(file => file.name !== updateFile)]
    const missing: typeof files = []
    for (const file of files) {
      const key = updateArtifactKey(destination, version, file.name)
      const local = await describeArtifact(join(directory, file.name))
      if (local.size !== file.bytes || local.sha256 !== file.sha256)
        throw new Error(`Release file does not match the staged SHA-256: ${file.name}`)
      if (!await storedArtifactMatches(store, key, file)) {
        if (published) throw new Error(`The published update is missing a recorded file: ${key}`)
        missing.push(file)
      }
    }
    for (const download of downloads) {
      if (download.url !== await publishedArtifactUrl(destination, version, download.name)
        || (download.name === updateFile && (download.sha256 !== update.sha256 || download.bytes !== update.bytes)))
        throw new Error(`The signed download for ${download.name} does not match the release destination.`)
    }
    deliveries.push({ destination, directory, manifest, manifestKey, files, missing, published })
  }

  for (const { destination, directory, files, manifest, manifestKey, missing, published } of deliveries) {
    // Recheck after preflight in case another invocation has already delivered it.
    if (existingManifestMatches(await store.read(manifestKey), manifest)) {
      if (published) continue
      for (const file of files) {
        const key = updateArtifactKey(destination, version, file.name)
        if (!await storedArtifactMatches(store, key, file))
          throw new Error(`The published update is missing a recorded file: ${key}`)
      }
      continue
    }
    for (const file of missing) {
      const key = updateArtifactKey(destination, version, file.name)
      if (!await storedArtifactMatches(store, key, file))
        await store.write(key, readPreparedArtifact(join(directory, file.name), file))
    }
    if (!existingManifestMatches(await store.read(manifestKey), manifest))
      await store.write(manifestKey, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  await publishReleaseRecord(options, index.targets, index.targets[0]!.manifest.publishedAt)
}

function assertReleaseRecordCompatible(stored: string | null, options: DesktopReleaseOptions): void {
  if (!stored) return
  const { version, sourceRevision } = JSON.parse(stored) as ReleaseRecord
  const comparison = compareVersions(version, options.version)
  if (comparison > 0) throw new Error(`The channel already records a newer desktop release: ${version}.`)
  if (comparison === 0 && sourceRevision !== options.sourceRevision)
    throw new Error(`The channel already records a different source revision for ${version}.`)
}

async function publishReleaseRecord(options: DesktopReleaseOptions, published: PublishedTarget[], stagedAt?: string): Promise<void> {
  const { store, channel, prefix, dryRun, version } = options
  // What a download page reads: every platform's installers for this version, in one file. A release is often made
  // in several runs (the Mac here, the Linux and Windows installers from where they were built), so a run adds its
  // targets to the record of the same version and channel instead of replacing it.
  const thisRun: ReleaseRecord = {
    version,
    channel,
    sourceRevision: options.sourceRevision,
    publishedAt: stagedAt ?? new Date().toISOString(),
    targets: published.map(item => ({ target: item.target, update: { name: basename(item.manifest.url), format: releaseArtifactFormat(item.manifest.url), url: item.manifest.url, sha256: item.manifest.sha256, bytes: item.manifest.size }, downloads: item.downloads })),
  }
  const recordKey = releaseRecordKey({ channel, prefix })
  const localRecord = join(options.releaseDir, 'release.json')
  // The published record is the one that counts; a dry run has only its own earlier one to add to.
  const stored = dryRun ? (existsSync(localRecord) ? readFileSync(localRecord, 'utf8') : null) : await store.read(recordKey)
  if (stagedAt) assertReleaseRecordCompatible(stored, options)
  const summary = `${JSON.stringify(mergeReleaseRecord(stored, thisRun), null, 2)}\n`
  mkdirSync(options.releaseDir, { recursive: true })
  writeFileSync(localRecord, summary)
  if (!dryRun && stored !== summary) await store.write(recordKey, summary)

  await log.success(dryRun ? `Dry run: nothing was notarized or uploaded. See ${options.releaseDir}` : `Released ${options.appName} ${version} on ${channel} for ${published.map(item => item.target).join(', ')}`)
}

/**
 * Refuse a release whose build did not come out of a clean checkout of HEAD:
 * an uncommitted edit would ship with nothing naming it.
 * `DESKTOP_RELEASE_ALLOW_DIRTY=1` (`--allow-dirty`) lets it through.
 */
export function currentReleaseRevision(root: string): string {
  const revision = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root, stdout: 'pipe' }).stdout.toString().trim()
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('A release requires a Git checkout with a full source revision.')
  return revision
}

export function assertReleaseSource(root: string, sourceRevision: string): void {
  if (process.env.DESKTOP_RELEASE_ALLOW_DIRTY === '1') return
  const dirty = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: root, stdout: 'pipe' }).stdout.toString().trim()
  const head = currentReleaseRevision(root)
  if (dirty) throw new Error(`The working tree is not clean, and the build came out of it. Commit these first:\n${dirty}`)
  if (head !== sourceRevision) throw new Error(`The build is from ${sourceRevision.slice(0, 12)} but HEAD is ${head.slice(0, 12)}. Build again.`)
}
