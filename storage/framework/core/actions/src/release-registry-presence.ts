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
export type CommandRunner = (command: string, args: string[], options: { cwd: string, env?: NodeJS.ProcessEnv }) => number

const interactive: CommandRunner = (command, args, options) =>
  spawnSync(command, args, { cwd: options.cwd, env: options.env, stdio: 'inherit' }).status ?? 1

/**
 * An npm configuration that holds nothing but the browser session this run
 * signs in with.
 *
 * Creating a package, trusting a workflow and revoking a trust are account
 * changes, and npm refuses them from a token that bypasses two-factor
 * authentication: "You must be logged in to publish packages" (401), even
 * with a valid `--otp`. Owners keep exactly such a token in `~/.npmrc` for
 * scripted publishing, and `npm whoami` answers for it, so asking npm whether
 * it was signed in skipped the browser sign-in and every trust step failed.
 *
 * Every account change therefore runs against an empty user and global
 * config, with any token npm could read from the environment removed, and
 * signs in through npm's browser flow into that config. The owner's own
 * `~/.npmrc` is never read or written. The directory is removed afterwards,
 * taking the session token with it.
 */
export interface NpmSession { dir: string, env: NodeJS.ProcessEnv, dispose: () => void }

/** Environment keys through which npm could pick up a token instead of the session. */
const NPM_TOKEN_ENV = /^(?:npm_config_.*(?:_auth|authtoken|token).*|npm_token|node_auth_token)$/i

export function isolatedNpmSession(base: NodeJS.ProcessEnv = process.env): NpmSession {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-npm-session-'))
  const userconfig = join(dir, 'user.npmrc')
  const globalconfig = join(dir, 'global.npmrc')
  writeFileSync(userconfig, '', { mode: 0o600 })
  writeFileSync(globalconfig, '', { mode: 0o600 })
  const env: NodeJS.ProcessEnv = {}

  for (const [key, value] of Object.entries(base)) {
    if (!NPM_TOKEN_ENV.test(key)) env[key] = value
  }

  env.npm_config_userconfig = userconfig
  env.npm_config_globalconfig = globalconfig
  return { dir, env, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Where GitHub says a repository lives now: its own `owner/name`, the new one
 * after a transfer or rename (the API follows the redirect), or undefined when
 * it cannot say (private, deleted, offline, rate limited).
 */
export async function githubRepositoryLocation(repository: string): Promise<string | undefined> {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN

  try {
    const response = await fetch(`https://api.github.com/repos/${repository}`, {
      headers: { 'accept': 'application/vnd.github+json', 'user-agent': 'stacks-release', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return undefined

    const body = await response.json() as { full_name?: unknown }
    return typeof body.full_name === 'string' ? body.full_name : undefined
  }
  catch {
    return undefined
  }
}

export interface BootstrapOptions {
  packages: RegistryPackage[]
  /** GitHub `owner/name` whose workflow publishes the packages. */
  repository: string
  /** The publishing workflow's file name under .github/workflows. */
  workflow: string
  dryRun?: boolean
  run?: CommandRunner
  /** Whether the isolated session is signed in; `npm whoami` against it by default, which a fresh session never is. */
  signedIn?: (session: NpmSession) => boolean
  /** The isolated npm configuration account changes run with; a fresh one by default. */
  session?: NpmSession
  /** Where GitHub says a repository lives now; asked of the GitHub API by default. */
  repositoryLocation?: (repository: string) => Promise<string | undefined>
  /** A package's trusted publishers, or `unknown` when npm could not say; `npm trust list --json` in the session by default. */
  trustedPublishers?: (name: string, session: NpmSession) => TrustedPublisher[] | 'unknown'
}

/** One entry of `npm trust list --json`. */
export interface TrustedPublisher { id: string, type: string, file?: string, repository?: string, environment?: string }

/**
 * `already-trusted` is a trust step npm already has: the package trusts this
 * repository's workflow, set up on npmjs.com or by an earlier run, so it is
 * not asked again. npm refuses a second matching configuration with a 409.
 *
 * `revoke-moved` removes a trust that names the repository under its old
 * owner or name. GitHub's OIDC tokens carry the current name, so after a
 * transfer the old configuration can never match a run again, and npm will
 * not add the new one beside it.
 */
export interface BootstrapStep { package: string, action: 'publish-placeholder' | 'revoke-moved' | 'trust' | 'already-trusted', command: string[] }

/** Parse `npm trust list --json`: nothing, one object, or an array of them. */
export function parseTrustedPublishers(stdout: string): TrustedPublisher[] {
  const text = stdout.trim()
  if (!text) return []

  const parsed = JSON.parse(text) as TrustedPublisher | TrustedPublisher[]
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(entry => entry && typeof entry.id === 'string')
}

// Listing a package's publishers is refused (401) to a 2FA-bypassing token
// too, so it runs in the signed-in session like the changes it decides.
const npmTrustedPublishers = async (name: string, session: NpmSession): Promise<TrustedPublisher[] | 'unknown'> => {
  const proc = Bun.spawn(['npm', 'trust', 'list', name, '--json'], {
    cwd: session.dir,
    env: session.env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  if (exitCode !== 0) return 'unknown'

  try {
    return parseTrustedPublishers(stdout)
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

  const run = options.run ?? interactive
  const session = options.session ?? isolatedNpmSession()

  try {
    const signedIn = options.signedIn ?? (s => spawnSync('npm', ['whoami'], { cwd: s.dir, env: s.env, stdio: 'ignore' }).status === 0)
    if (!signedIn(session) && run('npm', ['login', '--auth-type=web'], { cwd: session.dir, env: session.env }) !== 0)
      throw new Error('npm sign-in did not complete')

    await settleExistingTrust(steps, options, session)

    for (const pkg of options.packages) {
      const dir = mkdtempSync(join(tmpdir(), 'stacks-npm-bootstrap-'))

      try {
        writeFileSync(join(dir, 'package.json'), `${JSON.stringify(placeholderManifest(pkg, options.repository), null, 2)}\n`)
        writeFileSync(join(dir, 'README.md'), `Reserved for ${options.repository}. Real releases are published by its release workflow.\n`)

        for (const step of steps.filter(step => step.package === pkg.name && step.action !== 'already-trusted')) {
          if (run(step.command[0]!, step.command.slice(1), { cwd: dir, env: session.env }) !== 0)
            throw new Error(`${step.command.join(' ')} failed for ${pkg.name}`)
        }
      }
      finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
  finally {
    if (!options.session) session.dispose()
  }

  return steps
}

/**
 * A package that exists may already trust the workflow, or trust another
 * one, which npm will not let a second GitHub configuration sit beside.
 * Both are settled before anything is published or trusted.
 */
async function settleExistingTrust(steps: BootstrapStep[], options: BootstrapOptions, session: NpmSession): Promise<void> {
  const listTrusted = options.trustedPublishers ?? npmTrustedPublishers
  const locate = options.repositoryLocation ?? githubRepositoryLocation
  const existing = options.packages.filter(pkg => pkg.exists)

  // Query trusted publishers with bounded concurrency instead of serial blocking spawnSync calls.
  const CONCURRENCY = 4
  const trustedResults = new Map<string, TrustedPublisher[] | 'unknown'>()

  for (let i = 0; i < existing.length; i += CONCURRENCY) {
    const chunk = existing.slice(i, i + CONCURRENCY)
    const settled = await Promise.all(chunk.map(async pkg => ({ name: pkg.name, trusted: await listTrusted(pkg.name, session) })))
    for (const item of settled)
      trustedResults.set(item.name, item.trusted)
  }

  for (const pkg of existing) {
    const trusted = trustedResults.get(pkg.name) ?? 'unknown'
    if (trusted === 'unknown') continue

    const step = steps.find(step => step.package === pkg.name && step.action === 'trust')!

    if (trusted.some(publisher => trustsWorkflow(publisher, options.repository, options.workflow))) {
      step.action = 'already-trusted'
      continue
    }

    const other = trusted.find(publisher => publisher.type === 'github')
    // The same workflow in a repository that has since moved to this one.
    if (other?.repository && other.file === options.workflow && !other.environment
      && (await locate(other.repository))?.toLowerCase() === options.repository.toLowerCase()) {
      steps.splice(steps.indexOf(step), 0, { package: pkg.name, action: 'revoke-moved', command: ['npm', 'trust', 'revoke', pkg.name, `--id=${other.id}`, '--yes'] })
      continue
    }

    if (other)
      throw new Error(`${pkg.name} already trusts ${other.repository ?? 'another repository'}/${other.file ?? 'a workflow'}${other.environment ? ` (environment ${other.environment})` : ''}, not ${options.repository}/${options.workflow}. Remove it with \`npm trust revoke ${pkg.name} --id=${other.id}\` if the release workflow should publish it instead, then run this again.`)
  }
}

/** `owner/name` of a GitHub remote URL (https or ssh), or undefined. */
export function githubRepositoryFromRemote(url: string): string | undefined {
  return url.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1]
}
