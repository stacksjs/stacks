import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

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
export interface RegistryPackage { name: string, dir: string, /** Already on npm: only the trust step is needed. */ exists?: boolean }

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

/**
 * Ask the public npm registry whether a package name exists at all.
 *
 * It asks for the install document (`application/vnd.npm.install-v1+json`),
 * the one installs resolve against. npm's CDN caches the full document
 * separately and can keep answering 404 for it for minutes after a package is
 * created, because `release:bootstrap-npm` itself looks the name up before it
 * publishes: a release started right after a bootstrap was refused for a
 * package that existed. The install document is current as soon as the
 * publish lands.
 */
export const npmRegistryLookup: RegistryLookup = async (name) => {
  try {
    const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, {
      method: 'HEAD',
      headers: { Accept: 'application/vnd.npm.install-v1+json' },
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

/** The refusal an owner sees, with the command that unblocks the release. */
export function formatMissingPackages(missing: RegistryPackage[]): string {
  const names = missing.map(pkg => `  - ${pkg.name} (${pkg.dir})`).join('\n')
  return [
    `Release refused: ${missing.length === 1 ? 'this package does' : 'these packages do'} not exist on npm yet:`,
    names,
    '',
    'npm trusted publishing can publish new versions but cannot create a package, so the',
    'Releaser would fail partway through publishing. Reserve the names and trust the',
    'Releaser once (npm signs you in through the browser), then release again:',
    '',
    '  buddy release:bootstrap-npm',
  ].join('\n')
}

/** Runs a command with the terminal attached, so npm's browser sign-in reaches the owner. */
export type CommandRunner = (command: string, args: string[], options: { cwd: string }) => number

const interactive: CommandRunner = (command, args, options) =>
  spawnSync(command, args, { cwd: options.cwd, stdio: 'inherit' }).status ?? 1

export interface BootstrapOptions {
  packages: RegistryPackage[]
  /** GitHub `owner/name` whose workflow publishes the packages. */
  repository: string
  /** The publishing workflow's file name under .github/workflows. */
  workflow: string
  dryRun?: boolean
  run?: CommandRunner
  /** Whether npm already has a session; asked with `npm whoami` by default. */
  signedIn?: () => boolean
  /** A package's trusted publishers, or `unknown` when npm could not say; `npm trust list --json` by default. */
  trustedPublishers?: (name: string) => TrustedPublisher[] | 'unknown'
}

/** One entry of `npm trust list --json`. */
export interface TrustedPublisher { id: string, type: string, file?: string, repository?: string, environment?: string }

/**
 * `already-trusted` is a trust step npm already has: the package trusts this
 * repository's workflow, set up on npmjs.com or by an earlier run, so it is
 * not asked again. npm refuses a second matching configuration with a 409.
 */
export interface BootstrapStep { package: string, action: 'publish-placeholder' | 'trust' | 'already-trusted', command: string[] }

/** Parse `npm trust list --json`: nothing, one object, or an array of them. */
export function parseTrustedPublishers(stdout: string): TrustedPublisher[] {
  const text = stdout.trim()
  if (!text) return []
  const parsed = JSON.parse(text) as TrustedPublisher | TrustedPublisher[]
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(entry => entry && typeof entry.id === 'string')
}

const npmTrustedPublishers = (name: string): TrustedPublisher[] | 'unknown' => {
  const listed = spawnSync('npm', ['trust', 'list', name, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (listed.status !== 0) return 'unknown'
  try {
    return parseTrustedPublishers(listed.stdout)
  }
  catch {
    return 'unknown'
  }
}

/** Whether a configuration is this repository's publishing workflow. */
function trustsWorkflow(publisher: TrustedPublisher, repository: string, workflow: string): boolean {
  return publisher.type === 'github' && publisher.repository?.toLowerCase() === repository.toLowerCase() && publisher.file === workflow && !publisher.environment
}

/** The placeholder that reserves a name until the Releaser publishes the real package. */
export function placeholderManifest(pkg: RegistryPackage, repository: string): Record<string, unknown> {
  return {
    name: pkg.name,
    version: '0.0.0-bootstrap.0',
    description: 'Placeholder that reserves the name. Real releases are published by the release workflow.',
    license: 'MIT',
    repository: { type: 'git', url: `git+https://github.com/${repository}.git`, directory: pkg.dir },
  }
}

export function bootstrapSteps(options: Pick<BootstrapOptions, 'packages' | 'repository' | 'workflow'>): BootstrapStep[] {
  return options.packages.flatMap(pkg => [
    ...(pkg.exists ? [] : [{ package: pkg.name, action: 'publish-placeholder' as const, command: ['npm', 'publish', '--access', 'public', '--tag', 'bootstrap', '--auth-type=web'] }]),
    { package: pkg.name, action: 'trust' as const, command: ['npm', 'trust', 'github', pkg.name, '--file', options.workflow, '--repository', options.repository, '--allow-publish', '--yes'] },
  ])
}

/**
 * Create each package on npm with a placeholder version under the `bootstrap`
 * dist-tag, then make the release workflow its trusted publisher. npm handles
 * sign-in and every two-factor approval itself in the owner's browser; nothing
 * here sees a password, code or token.
 */
export async function bootstrapNpmPackages(options: BootstrapOptions): Promise<BootstrapStep[]> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(options.repository)) throw new Error(`Expected a GitHub owner/name, got "${options.repository}"`)
  if (!/^[\w.-]+\.ya?ml$/.test(options.workflow)) throw new Error(`Expected a workflow file name like release.yml, got "${options.workflow}"`)
  const steps = bootstrapSteps(options)
  if (options.dryRun || !steps.length) return steps
  // A package that exists may already trust the workflow, or trust another
  // one, which npm will not let a second GitHub configuration sit beside.
  // Both are settled before anything is published or anyone is asked to sign in.
  const listTrusted = options.trustedPublishers ?? npmTrustedPublishers
  for (const pkg of options.packages.filter(pkg => pkg.exists)) {
    const trusted = listTrusted(pkg.name)
    if (trusted === 'unknown') continue
    const step = steps.find(step => step.package === pkg.name && step.action === 'trust')!
    if (trusted.some(publisher => trustsWorkflow(publisher, options.repository, options.workflow))) {
      step.action = 'already-trusted'
      continue
    }
    const other = trusted.find(publisher => publisher.type === 'github')
    if (other)
      throw new Error(`${pkg.name} already trusts ${other.repository ?? 'another repository'}/${other.file ?? 'a workflow'}${other.environment ? ` (environment ${other.environment})` : ''}, not ${options.repository}/${options.workflow}. Remove it with \`npm trust revoke ${pkg.name} --id=${other.id}\` if the release workflow should publish it instead, then run this again.`)
  }
  const run = options.run ?? interactive
  const signedIn = options.signedIn ?? (() => spawnSync('npm', ['whoami'], { stdio: 'ignore' }).status === 0)
  if (!signedIn() && run('npm', ['login', '--auth-type=web'], { cwd: process.cwd() }) !== 0)
    throw new Error('npm sign-in did not complete')
  for (const pkg of options.packages) {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-npm-bootstrap-'))
    try {
      writeFileSync(join(dir, 'package.json'), `${JSON.stringify(placeholderManifest(pkg, options.repository), null, 2)}\n`)
      writeFileSync(join(dir, 'README.md'), `Reserved for ${options.repository}. Real releases are published by its release workflow.\n`)
      for (const step of steps.filter(step => step.package === pkg.name && step.action !== 'already-trusted')) {
        if (run(step.command[0]!, step.command.slice(1), { cwd: dir }) !== 0)
          throw new Error(`${step.command.join(' ')} failed for ${pkg.name}`)
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return steps
}

/** `owner/name` of a GitHub remote URL (https or ssh), or undefined. */
export function githubRepositoryFromRemote(url: string): string | undefined {
  return url.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1]
}
