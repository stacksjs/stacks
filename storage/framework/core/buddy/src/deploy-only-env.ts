/**
 * Which keys of `.env.<environment>` belong to the deploy and not to the app.
 *
 * A deploy reads the env file for two readers. Itself: the SSH identity it
 * connects with, the cloud provider token it finds the box with, the DNS
 * provider keys it writes records with. And the app: everything the running
 * process needs. Every secret lives in that one committed, encrypted file, so
 * both sets arrive together, and the deploy used to ship both as every site's
 * `.env` on the box. The running app never reads the first set, yet its
 * process could, and on a shared box that is the key that deploys to it.
 *
 * The keys named here are used by the deploy and never written to the server.
 * A leaf module on purpose: the deploy command and its tests import it, and it
 * imports nothing.
 */

/**
 * Keys the framework itself reads while deploying, and nothing reads at run
 * time.
 *
 * The app's AWS credentials are deliberately absent. `AWS_ACCESS_KEY_ID` and
 * `AWS_SECRET_ACCESS_KEY` are also how the running app sends mail through SES
 * and reads its buckets, so they cannot be told apart from runtime config. A
 * deploy that needs AWS of its own uses `DEPLOY_AWS_ACCESS_KEY_ID` and
 * `DEPLOY_AWS_SECRET_ACCESS_KEY`, which are held back. An app whose
 * `AWS_*` keys really are deploy-only names them in `cloud.deployOnlyEnv.keys`.
 */
export const DEPLOY_ONLY_ENV_KEYS: readonly string[] = [
  // Deploy identity: the private key the deploy connects to the box with.
  'DEPLOY_SSH_KEY',
  'TS_CLOUD_SSH_KEY',
  // Cloud providers: creating, finding and resizing the servers themselves.
  'HCLOUD_TOKEN',
  'HETZNER_API_TOKEN',
  'FLY_API_TOKEN',
  // AWS for the deploy itself, apart from the app's own AWS_ACCESS_KEY_ID: the
  // buckets, budgets and alarms an SSH deploy reconciles (deploy.ts).
  'DEPLOY_AWS_ACCESS_KEY_ID',
  'DEPLOY_AWS_SECRET_ACCESS_KEY',
  // DNS providers: the records a deploy reconciles (see dns-credentials.ts).
  'PORKBUN_API_KEY',
  'PORKBUN_SECRET_KEY',
  'PORKBUN_SECRET_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'GODADDY_API_KEY',
  'GODADDY_API_SECRET',
  // Registry: pushing the container image a `--docker` deploy builds.
  'PANTRY_TOKEN',
]

/**
 * The two keys ts-cloud's certificate renewal unit reads on the box, from the
 * shared `.env` of a site that declares a wildcard alias (`*.example.com`).
 * A wildcard certificate is dns-01 only, so that one site keeps them.
 */
export const WILDCARD_RENEWAL_ENV_KEYS: readonly string[] = ['PORKBUN_API_KEY', 'PORKBUN_SECRET_KEY']

export interface DeployOnlyEnvOptions {
  /** More keys the deploy uses and the server must never receive. */
  keys?: readonly string[]
  /** Built-in keys this app's running code does read, so they are shipped after all. */
  keep?: readonly string[]
}

export interface DeployOnlyEnvPartition {
  /** What the running app gets: the content of a site's `.env`. */
  runtime: Record<string, string>
  /** The names (never the values) of the keys that stay with the deploy. */
  deployOnly: string[]
}

function keyNames(value: unknown): string[] {
  if (!Array.isArray(value))
    return []

  return [...new Set(value.filter((key): key is string => typeof key === 'string').map(key => key.trim()).filter(Boolean))]
}

/**
 * `cloud.deployOnlyEnv` as written in `config/cloud.ts`, normalised. A bare
 * array is shorthand for `{ keys }`. Anything else is no option at all: a
 * malformed value must never widen what is shipped, and the built-in list
 * applies regardless.
 */
export function deployOnlyEnvOptions(cloud: unknown): Required<DeployOnlyEnvOptions> {
  const declared = (cloud as { deployOnlyEnv?: unknown } | undefined)?.deployOnlyEnv
  if (Array.isArray(declared))
    return { keys: keyNames(declared), keep: [] }
  if (!declared || typeof declared !== 'object')
    return { keys: [], keep: [] }

  const { keys, keep } = declared as { keys?: unknown, keep?: unknown }
  return { keys: keyNames(keys), keep: keyNames(keep) }
}

/** Every key that stays with the deploy: the built-in list plus `keys`, minus `keep`. */
export function deployOnlyEnvKeys(options: DeployOnlyEnvOptions = {}): Set<string> {
  const keys = new Set([...DEPLOY_ONLY_ENV_KEYS, ...(options.keys ?? [])])
  for (const key of options.keep ?? [])
    keys.delete(key)
  return keys
}

/** Split a resolved env map into what is shipped and what stays with the deploy. */
export function partitionDeployOnlyEnv(values: Record<string, string>, options: DeployOnlyEnvOptions = {}): DeployOnlyEnvPartition {
  const held = deployOnlyEnvKeys(options)
  const runtime: Record<string, string> = {}
  const deployOnly: string[] = []

  for (const [key, value] of Object.entries(values)) {
    if (held.has(key))
      deployOnly.push(key)
    else
      runtime[key] = value
  }

  return { runtime, deployOnly }
}

/** True when the site declares a wildcard alias, whose certificate renews on the box over dns-01. */
export function siteRenewsWildcardCertificate(site: { aliases?: unknown } | null | undefined): boolean {
  return Array.isArray(site?.aliases) && site.aliases.some(alias => /^\*\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(String(alias).trim()))
}
