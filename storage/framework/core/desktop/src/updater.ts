import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import process from 'node:process'
import { dirname } from 'node:path'

export interface DesktopUpdateManifest {
  version: string
  url: string
  sha256: string
  size: number
  sourceRevision: string
  platform: string
  architecture: string
  signingKeyId: string
  signature: string
  publishedAt?: string
  notes?: string
}

/** The build an update has to match: this process's, unless told otherwise. */
export interface DesktopUpdateTarget {
  /** A Node platform id: `darwin`, `linux` or `win32`. */
  platform: string
  /** A Node architecture id, such as `arm64` or `x64`. */
  architecture: string
}

export interface CheckDesktopUpdateOptions {
  currentVersion: string
  manifestUrl: string
  trustedKeys: Record<string, string>
  fetcher?: DesktopFetcher
  /** Defaults to the running process's platform and architecture. */
  target?: DesktopUpdateTarget
}

export type DesktopFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface DesktopUpdateProgress {
  received: number
  total: number
  percent: number
}

export interface StageDesktopUpdateOptions {
  onProgress?: (progress: DesktopUpdateProgress) => void
  signal?: AbortSignal
}

export interface StagedDesktopUpdate {
  manifest: DesktopUpdateManifest
  path: string
  bytes: number
}

export async function checkForDesktopUpdate(options: CheckDesktopUpdateOptions): Promise<DesktopUpdateManifest | null> {
  assertSecureUrl(options.manifestUrl)
  const response = await (options.fetcher || fetch)(options.manifestUrl, {
    headers: { Accept: 'application/json' },
  })
  // The feed's way of saying "nothing newer than what you told me you run".
  if (response.status === 204) return null
  if (!response.ok)
    throw new Error(`Desktop update check failed with HTTP ${response.status}`)

  const manifest = validateUpdateManifest(await response.json())
  verifyUpdateManifestSignature(manifest, options.trustedKeys)
  assertUpdateTarget(manifest, options.target)
  return compareVersions(manifest.version, options.currentVersion) > 0 ? manifest : null
}

export async function stageDesktopUpdate(
  manifest: DesktopUpdateManifest,
  destination: string,
  fetcher: DesktopFetcher = fetch,
  trustedKeys?: Record<string, string>,
  target?: DesktopUpdateTarget,
  options?: StageDesktopUpdateOptions,
): Promise<StagedDesktopUpdate> {
  validateUpdateManifest(manifest)
  if (!trustedKeys) throw new Error('Desktop update staging requires trusted signing keys')

  verifyUpdateManifestSignature(manifest, trustedKeys)
  assertUpdateTarget(manifest, target)
  assertSecureUrl(manifest.url)
  if (options?.signal?.aborted)
    throw new Error('Desktop update download was cancelled')

  const response = await fetcher(manifest.url, options?.signal ? { signal: options.signal } : undefined)
  if (!response.ok)
    throw new Error(`Desktop update download failed with HTTP ${response.status}`)

  const contentLength = Number(response.headers?.get?.('content-length'))

  if (Number.isFinite(contentLength) && contentLength > manifest.size) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error(`Desktop update size mismatch: expected ${manifest.size}, received ${contentLength}`)
  }

  // Stream directly into a temporary staging file while hashing incrementally so
  // large desktop installers never buffer 2x their full size in RAM. The temp
  // file is renamed into place ONLY after both size and SHA-256 verify.
  await mkdir(dirname(destination), { recursive: true })
  const temporaryPath = `${destination}.download-${crypto.randomUUID()}`
  const hasher = createHash('sha256')
  let received = 0
  let handle: Awaited<ReturnType<typeof open>> | null = null
  const emitProgress = (): void => {
    if (!options?.onProgress) return

    const total = manifest.size
    const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 100
    options.onProgress({ received, total, percent })
  }

  try {
    handle = await open(temporaryPath, 'w', 0o700)
    emitProgress()
    const writeChunk = async (chunk: Uint8Array): Promise<void> => {
      if (options?.signal?.aborted)
        throw new Error('Desktop update download was cancelled')

      received += chunk.byteLength

      if (received > manifest.size) {
        throw new Error(`Desktop update size mismatch: expected ${manifest.size}, exceeded limit (${received}+ bytes)`)
      }

      hasher.update(chunk)

      for (let offset = 0; offset < chunk.byteLength;) {
        offset += (await handle!.write(chunk, offset)).bytesWritten
      }

      emitProgress()
    }

    const reader = response.body?.getReader?.()

    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue

          await writeChunk(value)
        }
      }
      catch (err) {
        await reader.cancel(err).catch(() => {})
        throw err
      }
      finally {
        reader.releaseLock()
      }
    }
    else {
      const raw = new Uint8Array(await response.arrayBuffer())
      if (raw.byteLength > manifest.size)
        throw new Error(`Desktop update size mismatch: expected ${manifest.size}, received ${raw.byteLength}`)

      await writeChunk(raw)
    }

    await handle.close()
    handle = null

    if (received !== manifest.size)
      throw new Error(`Desktop update size mismatch: expected ${manifest.size}, received ${received}`)

    const checksum = hasher.digest('hex')
    if (checksum !== manifest.sha256.toLowerCase())
      throw new Error('Desktop update checksum mismatch')

    await rename(temporaryPath, destination)
    return { manifest, path: destination, bytes: received }
  }
  catch (error) {
    if (handle) await handle.close().catch(() => {})
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

interface ParsedSemVer {
  major: bigint
  minor: bigint
  patch: bigint
  prerelease: string[]
}

export function compareVersions(left: string, right: string): number {
  const leftParts = parseVersion(left)
  const rightParts = parseVersion(right)

  if (leftParts.major !== rightParts.major)
    return leftParts.major < rightParts.major ? -1 : 1
  if (leftParts.minor !== rightParts.minor)
    return leftParts.minor < rightParts.minor ? -1 : 1
  if (leftParts.patch !== rightParts.patch)
    return leftParts.patch < rightParts.patch ? -1 : 1

  const leftPre = leftParts.prerelease
  const rightPre = rightParts.prerelease

  if (leftPre.length === 0 && rightPre.length === 0)
    return 0
  // SemVer 2.0.0 §11.3: a normal version has higher precedence than a pre-release version.
  if (leftPre.length === 0)
    return 1
  if (rightPre.length === 0)
    return -1

  // SemVer 2.0.0 §11.4: compare dot-separated pre-release identifiers left-to-right.
  const limit = Math.min(leftPre.length, rightPre.length)

  for (let index = 0; index < limit; index++) {
    const a = leftPre[index]!
    const b = rightPre[index]!
    if (a === b)
      continue

    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)

    if (aNumeric && bNumeric) {
      const leftNumber = BigInt(a)
      const rightNumber = BigInt(b)
      if (leftNumber === rightNumber)
        continue

      return leftNumber < rightNumber ? -1 : 1
    }
    // Numeric identifiers always have lower precedence than non-numeric identifiers.
    if (aNumeric !== bNumeric)
      return aNumeric ? -1 : 1

    return a < b ? -1 : 1
  }

  // A larger set of pre-release fields has higher precedence than a smaller set.
  return Math.sign(leftPre.length - rightPre.length)
}

export function validateUpdateManifest(input: unknown): DesktopUpdateManifest {
  if (!input || typeof input !== 'object')
    throw new Error('Desktop update manifest must be an object')

  const manifest = input as Partial<DesktopUpdateManifest>
  parseVersion(manifest.version || '')
  if (typeof manifest.url !== 'string')
    throw new Error('Desktop update manifest requires a URL')
  if (typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(manifest.sha256))
    throw new Error('Desktop update manifest requires a SHA-256 checksum')
  if (!Number.isInteger(manifest.size) || manifest.size! < 0)
    throw new Error('Desktop update manifest requires a non-negative integer size')
  if (typeof manifest.sourceRevision !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.sourceRevision))
    throw new Error('Desktop update manifest requires a full source revision')
  if (typeof manifest.platform !== 'string' || !['darwin', 'linux', 'win32'].includes(manifest.platform))
    throw new Error('Desktop update manifest requires a supported platform identifier')
  if (typeof manifest.architecture !== 'string' || !/^[a-z0-9_-]+$/.test(manifest.architecture))
    throw new Error('Desktop update manifest requires an architecture')
  if (typeof manifest.signingKeyId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(manifest.signingKeyId))
    throw new Error('Desktop update manifest requires a signing key ID')
  if (typeof manifest.signature !== 'string' || !/^[A-Za-z0-9_-]+$/.test(manifest.signature))
    throw new Error('Desktop update manifest requires an Ed25519 signature')

  return manifest as DesktopUpdateManifest
}

export function updateManifestPayload(manifest: DesktopUpdateManifest): Buffer {
  return Buffer.from(JSON.stringify({
    version: manifest.version,
    url: manifest.url,
    sha256: manifest.sha256.toLowerCase(),
    size: manifest.size,
    sourceRevision: manifest.sourceRevision,
    platform: manifest.platform,
    architecture: manifest.architecture,
    signingKeyId: manifest.signingKeyId,
    publishedAt: manifest.publishedAt || null,
    notes: manifest.notes || null,
  }), 'utf8')
}

export function verifyUpdateManifestSignature(manifest: DesktopUpdateManifest, trustedKeys: Record<string, string>): void {
  const encodedKey = Object.hasOwn(trustedKeys, manifest.signingKeyId) ? trustedKeys[manifest.signingKeyId] : undefined
  if (typeof encodedKey !== 'string' || !encodedKey) throw new Error(`Desktop update signing key is not trusted: ${manifest.signingKeyId}`)

  const prefix = 'ed25519-public:'
  if (!encodedKey.startsWith(prefix)) throw new Error('Desktop update signing key has an invalid encoding')

  try {
    const publicKey = createPublicKey({ key: Buffer.from(encodedKey.slice(prefix.length), 'base64url'), format: 'der', type: 'spki' })
    const signature = Buffer.from(manifest.signature, 'base64url')
    if (publicKey.asymmetricKeyType !== 'ed25519' || signature.length !== 64 || !verify(null, updateManifestPayload(manifest), publicKey, signature))
      throw new Error('invalid')
  }
  catch {
    throw new Error('Desktop update manifest signature verification failed')
  }
}

/**
 * An update is a build for one platform and architecture, signed as such. A
 * release channel serving another build's manifest - an arm64 macOS package
 * offered to an x64 Linux install - is refused, rather than downloaded and
 * staged for an app that cannot run it.
 */
function assertUpdateTarget(manifest: DesktopUpdateManifest, target: DesktopUpdateTarget = { platform: process.platform, architecture: process.arch }): void {
  if (manifest.platform !== target.platform || manifest.architecture !== target.architecture)
    throw new Error(`Desktop update is built for ${manifest.platform}-${manifest.architecture}, not this app's ${target.platform}-${target.architecture}`)
}

function parseVersion(version: string): ParsedSemVer {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/)
  if (!match)
    throw new Error(`Invalid semantic version: ${version}`)

  return {
    major: BigInt(match[1]!),
    minor: BigInt(match[2]!),
    patch: BigInt(match[3]!),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

function assertSecureUrl(value: string): void {
  const url = new URL(value)
  const normalizedHost = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase()
  const isLoopback = ['localhost', '127.0.0.1', '::1'].includes(normalizedHost)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback))
    throw new Error('Desktop updates require HTTPS outside loopback development')
}
