/**
 * The cloud provider a new app is scaffolded for (`buddy new --provider`).
 *
 * The scaffold's `config/cloud.ts` used to be fixed to Hetzner, so an app meant
 * for AWS started with the wrong provider and had to be rewritten by hand
 * (stacksjs/stacks#3570). Each provider has its own template now:
 *
 * - `defaults/scaffold/config/cloud.ts` is Hetzner, and stays the default, so a
 *   non-interactive `buddy new` produces exactly what it always did.
 * - `defaults/scaffold/cloud/<provider>.ts` holds the others. They share the
 *   project, environments and sites sections with the Hetzner template
 *   verbatim (a test holds them to that) and differ only in where the box
 *   comes from and what the driver reads.
 *
 * The provider also decides the deploy credentials the app's `.env.example`
 * names, the secrets its deploy workflow requires, and the next steps printed
 * at the end of `buddy new`.
 */
import type { AppIdentity } from './scaffold-app'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderTemplate } from './scaffold-app'

export const scaffoldProviders = ['hetzner', 'aws', 'ssh'] as const
export type ScaffoldProvider = typeof scaffoldProviders[number]

/** The provider a non-interactive `buddy new` uses: the one it always used. */
export const defaultScaffoldProvider: ScaffoldProvider = 'hetzner'

/** Parse a `--provider` value. Throws, naming the choices, for anything else. */
export function parseScaffoldProvider(value: unknown): ScaffoldProvider {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if ((scaffoldProviders as readonly string[]).includes(normalized))
    return normalized as ScaffoldProvider

  throw new Error(`--provider must be one of ${scaffoldProviders.join(', ')} (got '${String(value)}').`)
}

/**
 * The provider to scaffold for: the flag when given, a prompt in an
 * interactive shell, and otherwise the default, so CI and scripts get the same
 * output as before the option existed.
 */
export async function resolveScaffoldProvider(
  flag: unknown,
  options: { interactive: boolean, prompt: () => Promise<unknown> },
): Promise<ScaffoldProvider> {
  if (flag !== undefined && flag !== false && flag !== '')
    return parseScaffoldProvider(flag)
  if (!options.interactive)
    return defaultScaffoldProvider

  return parseScaffoldProvider(await options.prompt())
}

/** The choices the interactive prompt offers. */
export const scaffoldProviderChoices: Array<{ value: ScaffoldProvider, label: string }> = [
  { value: 'hetzner', label: 'Hetzner Cloud (a server provisioned through the Hetzner API)' },
  { value: 'aws', label: 'AWS (one EC2 instance, deployed over SSM)' },
  { value: 'ssh', label: 'A Linux host you already own, over SSH' },
]

/** Where a provider's `config/cloud.ts` template lives, relative to the app root. */
export function cloudTemplatePath(provider: ScaffoldProvider): string {
  return provider === 'hetzner'
    ? 'storage/framework/defaults/scaffold/config/cloud.ts'
    : `storage/framework/defaults/scaffold/cloud/${provider}.ts`
}

const SSH_ENV_BLOCK_START = '# Deploying to a Linux box you already own (config/cloud.ts `cloud.provider: \'ssh\'`).'
const SSH_ENV_BLOCK_END = '# TS_CLOUD_SSH_PUBLISH_DNS='

const AWS_ENV_BLOCK = `# Deploying to AWS (config/cloud.ts \`cloud.provider: 'aws'\`). The deploy reads
# AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY above (set them in .env.production,
# encrypted), or AWS_PROFILE / ~/.aws/credentials on your own machine. The
# deploy creates the box's own IAM role and instance profile, so these
# credentials need permission to create IAM roles and instance profiles.`

/**
 * The app's `.env.example` with the deploy credentials of the chosen provider.
 *
 * Hetzner keeps the file exactly as it was. AWS swaps the commented ssh host
 * block for a note on the AWS keys (already listed, because file storage reads
 * them too). The ssh provider keeps its block.
 */
export function applyProviderEnvExample(text: string, provider: ScaffoldProvider): string {
  if (provider !== 'aws')
    return text

  const start = text.indexOf(SSH_ENV_BLOCK_START)
  const endLine = text.indexOf(SSH_ENV_BLOCK_END, start)
  if (start === -1 || endLine === -1)
    throw new Error('.env.example no longer carries the ssh deploy block this scaffold replaces; update scaffold-cloud.ts.')

  const end = endLine + SSH_ENV_BLOCK_END.length
  return `${text.slice(0, start)}${AWS_ENV_BLOCK}${text.slice(end)}`
}

const WORKFLOW_SSH_CHECK = `          if [ -n "$DOTENV_PRIVATE_KEY_PRODUCTION" ] && [ -n "$DEPLOY_SSH_KEY" ]; then`
const WORKFLOW_SSH_NOTICE = `echo '::notice::Deployment is not configured, so this run did nothing. Add DEPLOY_SSH_KEY (a private key the target server trusts) and DOTENV_PRIVATE_KEY_PRODUCTION (from .env.keys) to deploy on every green push to main.'`
const WORKFLOW_SSH_CHECK_ENV = `          DEPLOY_SSH_KEY: \${{ secrets.DEPLOY_SSH_KEY }}\n        run: |\n          if [ -n "$DOTENV_PRIVATE_KEY_PRODUCTION" ]`
const WORKFLOW_KEY_STEPS_START = '      # The deploy talks to the server as root over SSH with BatchMode on, so'
const WORKFLOW_KEY_STEPS_END = '      - name: Deploy\n'

/**
 * The deploy workflow with the secrets the chosen provider needs.
 *
 * Hetzner and ssh deploy over SSH and require `DEPLOY_SSH_KEY`. An EC2 box is
 * reached over SSM with the AWS keys from the encrypted `.env.production`, so
 * for AWS the workflow requires only `DOTENV_PRIVATE_KEY_PRODUCTION` and drops
 * the steps that load an SSH key.
 */
export function applyProviderDeployWorkflow(text: string, provider: ScaffoldProvider): string {
  if (provider !== 'aws')
    return text

  const required = [WORKFLOW_SSH_CHECK, WORKFLOW_SSH_NOTICE, WORKFLOW_KEY_STEPS_START, WORKFLOW_KEY_STEPS_END]
  const missing = required.filter(piece => !text.includes(piece))
  if (missing.length > 0)
    throw new Error('The deploy workflow template changed shape; update scaffold-cloud.ts to match it.')

  let out = text
    .replace(WORKFLOW_SSH_CHECK, '          if [ -n "$DOTENV_PRIVATE_KEY_PRODUCTION" ]; then')
    .replace(WORKFLOW_SSH_NOTICE, 'echo \'::notice::Deployment is not configured, so this run did nothing. Add DOTENV_PRIVATE_KEY_PRODUCTION (from .env.keys), with AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in .env.production, to deploy on every green push to main.\'')
  out = out.replace(WORKFLOW_SSH_CHECK_ENV, '        run: |\n          if [ -n "$DOTENV_PRIVATE_KEY_PRODUCTION" ]')

  const start = out.indexOf(WORKFLOW_KEY_STEPS_START)
  const end = out.indexOf(WORKFLOW_KEY_STEPS_END, start)
  return `${out.slice(0, start)}${out.slice(end)}`
}

/** What to do after `buddy new`, for the chosen provider. */
export function providerNextSteps(provider: ScaffoldProvider): string[] {
  switch (provider) {
    case 'aws':
      return [
        'Deploying to AWS: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in .env.production (buddy env:set ... --env production).',
        'The deploy creates the box\'s IAM role itself. To run the box as a role of your own, name its instance profile in config/cloud.ts (infrastructure.compute.server.iamInstanceProfile).',
        'Preview the deploy with ./buddy deploy --plan.',
      ]
    case 'ssh':
      return [
        'Deploying to your own host: set ssh.hosts in config/cloud.ts (or TS_CLOUD_SSH_HOST), then run ./buddy server:doctor.',
        'Preview the deploy with ./buddy deploy --plan.',
      ]
    default:
      return [
        'Deploying to Hetzner: set HCLOUD_TOKEN in .env.production and make sure ~/.ssh/id_ed25519.pub exists.',
        'Preview the deploy with ./buddy deploy --plan.',
      ]
  }
}

/**
 * Apply the chosen provider to a freshly downloaded app: its `config/cloud.ts`,
 * `.env.example` and deploy workflow. Must run after the config, env and VCS
 * templates are installed and before the framework tree is removed, because
 * the templates live under it. Returns the files it changed.
 */
export function applyScaffoldProvider(root: string, provider: ScaffoldProvider, identity: AppIdentity): string[] {
  if (provider === 'hetzner')
    return []

  const changed: string[] = []

  const template = join(root, cloudTemplatePath(provider))
  if (!existsSync(template))
    throw new Error(`No ${provider} cloud template at ${cloudTemplatePath(provider)}.`)

  writeFileSync(join(root, 'config/cloud.ts'), renderTemplate(readFileSync(template, 'utf8'), identity))
  changed.push('config/cloud.ts')

  const envExample = join(root, '.env.example')

  if (existsSync(envExample)) {
    const before = readFileSync(envExample, 'utf8')
    const after = applyProviderEnvExample(before, provider)

    if (after !== before) {
      writeFileSync(envExample, after)
      changed.push('.env.example')
    }
  }

  const workflow = join(root, '.github/workflows/deploy.yml')

  if (existsSync(workflow)) {
    const before = readFileSync(workflow, 'utf8')
    const after = applyProviderDeployWorkflow(before, provider)

    if (after !== before) {
      writeFileSync(workflow, after)
      changed.push('.github/workflows/deploy.yml')
    }
  }

  return changed
}
