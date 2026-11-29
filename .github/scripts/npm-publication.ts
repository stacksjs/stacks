import { createHash } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'

export interface AcceptedPublication {
  name: string
  version: string
  integrity: string
  shasum: string
}

/** Preserve archive identity when an upload may already have been staged. */
export function acceptedPublications(log: string): AcceptedPublication[] {
  const accepted = new Map<string, AcceptedPublication>()
  let current: Partial<AcceptedPublication> | undefined
  for (const raw of log.split('\n')) {
    // Job-log downloads prefix each line with GitHub's UTC timestamp. Preserve
    // the original archive identity across attempts as well as within one job.
    const line = stripVTControlCharacters(raw).trim().replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, '')
    const provenanceUpload = /^(?:✓\s+)?(?:Uploaded|Published) (.+)@([^ ]+) with provenance$/.exec(line)
    if (line.startsWith('Publishing ')) {
      const match = /^Publishing (.+)@([^ ]+)\.\.\.$/.exec(line)
      current = match ? { name: match[1], version: match[2] } : undefined
    }
    else if (line.startsWith('Integrity: ') && current) current.integrity = line.slice(11)
    else if (line.startsWith('Shasum: ') && current) current.shasum = line.slice(8)
    else if (line.includes('Upload accepted; publication is pending public metadata')
      || line.includes('Upload outcome is pending public verification. Do not send another upload while this version may be staged.')
      || provenanceUpload) {
      if (!current?.name || !current.version
        || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(current.integrity ?? '')
        || !/^[a-f0-9]{40}$/.test(current.shasum ?? '')) {
        throw new Error('Accepted publication has no complete original archive receipt; refusing to resume')
      }
      if (provenanceUpload && (provenanceUpload[1] !== current.name || provenanceUpload[2] !== current.version))
        throw new Error('Provenance upload acknowledgement does not match the original archive receipt')
      const receipt = current as AcceptedPublication
      const key = `${receipt.name}@${receipt.version}`
      const previous = accepted.get(key)
      if (previous && (previous.integrity !== receipt.integrity || previous.shasum !== receipt.shasum))
        throw new Error(`Conflicting original archive receipts for ${key}`)
      accepted.set(key, receipt)
      current = undefined
    }
  }
  return [...accepted.values()]
}

type ReadPublic = (url: string, init: { method: 'GET', signal: AbortSignal, cache?: 'no-store', redirect?: 'error' }) => Promise<Response>

async function neverPublished(name: string, registry: string, read: ReadPublic, timeoutMs: number): Promise<boolean> {
  const url = new URL(`/${encodeURIComponent(name).replace(/^%40/, '@')}`, registry)
  const response = await read(url.href, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', redirect: 'error' })
  await response.body?.cancel()
  return response.status === 404
}

export async function npmDistTags(
  name: string,
  registry = 'https://registry.npmjs.org',
  read: ReadPublic = fetch,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const url = new URL(`/-/package/${encodeURIComponent(name)}/dist-tags`, registry)
  const response = await read(url.href, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', redirect: 'error' })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404) return {}
    // npm answers 401, not 404, on the dist-tags of a scoped package that
    // has never been published: it cannot say whether the name is private
    // or absent. The public packument can, so a new package is confirmed
    // absent there before it is treated as having no tags. Anything else
    // behind a 401 is still an error.
    if (response.status === 401 && await neverPublished(name, registry, read, timeoutMs)) return {}
    throw new Error(`Could not read npm latest for ${name}: HTTP ${response.status}`)
  }
  const tags: unknown = await response.json().catch(() => null)
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new Error(`npm returned invalid dist-tags for ${name}`)
  return tags as Record<string, unknown>
}

export async function npmLatestVersion(
  name: string,
  registry?: string,
  read?: ReadPublic,
  timeoutMs?: number,
): Promise<string | undefined> {
  const { latest } = await npmDistTags(name, registry, read, timeoutMs)
  if (latest === undefined) return undefined
  if (typeof latest !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(latest))
    throw new Error(`npm returned an invalid latest version for ${name}`)
  return latest
}

export async function assertNpmLatestMayAdvance(
  pkg: Pick<AcceptedPublication, 'name' | 'version'>,
  registry?: string,
  read?: ReadPublic,
  timeoutMs?: number,
): Promise<void> {
  const latest = await npmLatestVersion(pkg.name, registry, read, timeoutMs)
  if (latest !== undefined && Bun.semver.order(latest, pkg.version) > 0)
    throw new Error(`${pkg.name}@${pkg.version} would move latest backward from ${latest}`)
}

/** Read-only: metadata AND complete bytes must match the accepted archive. */
export async function publicationMatchesOriginal(
  receipt: AcceptedPublication,
  read: ReadPublic = fetch,
  timeoutMs = 30_000,
): Promise<boolean> {
  try {
    const init = { method: 'GET' as const, signal: AbortSignal.timeout(timeoutMs) }
    const response = await read(`https://registry.npmjs.org/${encodeURIComponent(receipt.name)}/${encodeURIComponent(receipt.version)}`, init)
    if (response.status !== 200) return false
    const metadata = await response.json() as {
      name?: string, version?: string,
      dist?: { tarball?: string, integrity?: string, shasum?: string },
    }
    if (metadata.name !== receipt.name || metadata.version !== receipt.version
      || metadata.dist?.shasum !== receipt.shasum
      || !metadata.dist.integrity?.split(/\s+/).includes(receipt.integrity)
      || !metadata.dist.tarball) return false
    const tarball = new URL(metadata.dist.tarball)
    if (tarball.origin !== 'https://registry.npmjs.org' || tarball.username || tarball.password) return false
    const archive = await read(tarball.href, init)
    if (archive.status !== 200) return false
    const bytes = new Uint8Array(await archive.arrayBuffer())
    return `sha512-${createHash('sha512').update(bytes).digest('base64')}` === receipt.integrity
      && createHash('sha1').update(bytes).digest('hex') === receipt.shasum
  }
  catch {
    return false
  }
}

interface PublicationVerificationOptions {
  budgetMs?: number
  pollMs?: number
  read?: ReadPublic
}

/** Complete original-archive readback before any attempt can repack or upload. */
export async function verifyAcceptedPublications(
  receipts: readonly AcceptedPublication[],
  options: PublicationVerificationOptions = {},
): Promise<void> {
  const budgetMs = options.budgetMs ?? 20 * 60_000
  const pollMs = options.pollMs ?? 15_000
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || !Number.isSafeInteger(pollMs) || pollMs <= 0)
    throw new Error('Expected positive publication verification deadlines')
  const deadline = performance.now() + budgetMs
  for (const receipt of receipts) {
    while (true) {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining <= 0) throw new Error(`Original ${receipt.name}@${receipt.version} is still pending; no publication resumed`)
      if (await publicationMatchesOriginal(receipt, options.read ?? fetch, Math.min(30_000, remaining))) break
      const pause = Math.min(pollMs, Math.max(0, deadline - performance.now()))
      await Bun.sleep(pause)
    }
    console.log(`Verified original ${receipt.name}@${receipt.version}: metadata, SHA-512 and SHA-1`)
  }
}

if (import.meta.main) {
  const [file, seconds = '1200'] = process.argv.slice(2)
  const budgetMs = Number(seconds) * 1000
  if (!file) throw new Error('Expected a publish log and a positive wait budget')
  const receipts = acceptedPublications(await Bun.file(file).text())
  if (!receipts.length) throw new Error('Publish failed without an accepted original archive; refusing to resume')
  await verifyAcceptedPublications(receipts, { budgetMs })
}
