import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The Releaser publishes with npm trusted publishing (GitHub OIDC). npm lets a
 * trusted publisher publish new versions of a package that exists, but it
 * cannot create one: the first publish of a new package fails with
 * "OIDC authentication failed" (401). v0.75.762 tagged, passed CI, published
 * three dependency layers and then stopped at the new `@stacksjs/maps`, leaving
 * every later layer unpublished.
 *
 * Checking before the tag turns that into a refusal with the one-time step an
 * owner has to take, instead of a half-published release.
 */
export interface RegistryPackage { name: string, dir: string }

export type RegistryLookup = (name: string) => Promise<'present' | 'missing' | 'unknown'>

/** The public framework packages a release publishes. */
export function frameworkPackages(root: string): RegistryPackage[] {
  const core = join(root, 'storage/framework/core')
  if (!existsSync(core)) return []
  const found: RegistryPackage[] = []
  for (const entry of readdirSync(core, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(core, entry.name, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string, version?: string, private?: boolean }
    if (!manifest.name || !manifest.version || manifest.private) continue
    found.push({ name: manifest.name, dir: `storage/framework/core/${entry.name}` })
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

/** Ask the public npm registry whether a package name exists at all. */
export const npmRegistryLookup: RegistryLookup = async (name) => {
  try {
    const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 404) return 'missing'
    return response.ok ? 'present' : 'unknown'
  }
  catch {
    return 'unknown'
  }
}

export interface RegistryPresence { missing: RegistryPackage[], unknown: RegistryPackage[] }

export async function checkRegistryPresence(packages: RegistryPackage[], lookup: RegistryLookup = npmRegistryLookup): Promise<RegistryPresence> {
  const results = await Promise.all(packages.map(async pkg => ({ pkg, state: await lookup(pkg.name) })))
  return {
    missing: results.filter(r => r.state === 'missing').map(r => r.pkg),
    unknown: results.filter(r => r.state === 'unknown').map(r => r.pkg),
  }
}

/** The refusal an owner sees, with the steps that unblock the release. */
export function formatMissingPackages(missing: RegistryPackage[], repository = 'stacksjs/stacks', workflow = 'release.yml'): string {
  const names = missing.map(pkg => `  - ${pkg.name} (${pkg.dir})`).join('\n')
  const steps = missing.map(pkg => [
    `  # ${pkg.name}`,
    `  d=$(mktemp -d) && cd "$d"`,
    `  echo '{"name":"${pkg.name}","version":"0.0.0-bootstrap.0","license":"MIT"}' > package.json`,
    `  npm publish --access public --tag bootstrap`,
    `  npm trust github ${pkg.name} --file ${workflow} --repository ${repository} --allow-publish --yes`,
  ].join('\n')).join('\n')
  return [
    `Release refused: ${missing.length === 1 ? 'this package does' : 'these packages do'} not exist on npm yet:`,
    names,
    '',
    'npm trusted publishing can publish new versions but cannot create a package, so the',
    'Releaser would fail partway through publishing. Signed in to npm (`npm login`), reserve',
    'each name once and trust the Releaser, then release again:',
    '',
    steps,
  ].join('\n')
}
