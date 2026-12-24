import type { AcceptedPublication } from './npm-publication'
import { join } from 'node:path'
import { assertNpmLatestMayAdvance, npmLatestVersion } from './npm-publication'
import { inParallel, PROMOTE_CONCURRENCY, publishables } from './promote-latest'
import { sampleLibraryNames } from './publish-verified-sample'

type Identity = Pick<AcceptedPublication, 'name' | 'version'>
type ReadLatestTag = NonNullable<Parameters<typeof npmLatestVersion>[2]>
type ReleaseTag = 'latest' | `backfill-${string}` | string

/**
 * Extract the npm dist-tag for a prerelease semver version (e.g.
 * `1.0.0-beta.1` -> `beta`, `1.0.0-rc.2` -> `rc`, `1.0.0-alpha.0` -> `alpha`),
 * or `null` for stable versions.
 */
export function prereleaseChannel(version: string): string | null {
  const match = /^\d+\.\d+\.\d+-([a-zA-Z][a-zA-Z0-9-]*)(?:\.|$)/.exec(version)
  if (!match)
    return null
  const channel = match[1].toLowerCase()
  return channel === 'latest' ? 'prerelease' : channel
}

export async function npmReleaseChannel(packages: readonly Identity[], version: string, read: ReadLatestTag = fetch): Promise<ReleaseTag> {
  const pre = prereleaseChannel(version)
  if (pre)
    return pre

  const newer = await inParallel(packages, PROMOTE_CONCURRENCY, async (pkg) => {
    const latest = await npmLatestVersion(pkg.name, undefined, read)
    return latest !== undefined && Bun.semver.order(latest, pkg.version) > 0
  })
  return newer.some(Boolean) ? `backfill-${version}` : 'latest'
}

/**
 * The packages that decide a release channel together.
 *
 * The samples publish in a job of their own, which can succeed for a release
 * whose framework job failed. They must not decide the framework's channel:
 * v0.76.1's sample once kept all 96 packages of v0.76.0 off `latest`.
 */
export async function releaseCohort(root: string, umbrella: Identity, samples = false): Promise<Identity[]> {
  if (samples)
    return (await sampleLibraryNames(root)).map(name => ({ name, version: umbrella.version }))
  return [umbrella, ...await publishables(root)]
}

if (import.meta.main) {
  const [flag, directory] = process.argv.slice(2)
  if (flag === '--check-latest' && directory) {
    const pkg: Identity = await Bun.file(join(directory, 'package.json')).json()
    await assertNpmLatestMayAdvance(pkg)
  }
  else if (flag === undefined || flag === '--samples') {
    const root = process.cwd()
    const umbrella: Identity = await Bun.file(join(root, 'storage/framework/core/package.json')).json()
    const version = /^refs\/tags\/v(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(process.env.GITHUB_REF ?? '')?.[1]
    if (!version || umbrella.name !== 'stacks' || umbrella.version !== version)
      throw new Error('Expected the tagged Stacks package and its exact release version')
    const packages = await releaseCohort(root, umbrella, flag === '--samples')
    process.stdout.write(`${await npmReleaseChannel(packages, version)}\n`)
  }
  else {
    throw new Error('Expected --check-latest <package-directory>, --samples or a tagged release checkout')
  }
}
