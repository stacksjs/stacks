import process from 'node:process'

interface InstallPackageOptions {
  cwd?: string
  dev?: boolean
  silent?: boolean
  packageManager?: string
  preferOffline?: boolean
  additionalArgs?: string[]
}

const VALID_PACKAGE_SPECIFIER = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9._~^<>=*+-]+)?$/
const VALID_STACK_NAME = /^[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9._~^<>=*+-]+)?$/

function assertValidPackageName(name: string): string {
  if (typeof name !== 'string' || !name || name !== name.trim())
    throw new TypeError(`Invalid package name: "${name}"`)
  if (name.startsWith('-'))
    throw new TypeError(`Invalid package name (flags are not permitted): "${name}"`)
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001F\u007F]/.test(name) || name.includes('..') || !VALID_PACKAGE_SPECIFIER.test(name))
    throw new TypeError(`Invalid package name: "${name}"`)
  return name
}

async function runInstall(name: string, options: InstallPackageOptions = { silent: true }): Promise<void> {
  const safeName = assertValidPackageName(name)
  const pm = options.packageManager ?? 'bun'
  const args: string[] = [pm === 'npm' ? 'install' : 'add']

  if (options.dev)
    args.push('-D')

  if (options.preferOffline && pm !== 'bun')
    args.push('--prefer-offline')

  if (options.additionalArgs)
    args.push(...options.additionalArgs)

  args.push('--', safeName)

  const proc = Bun.spawn([pm, ...args], {
    cwd: options.cwd ?? process.cwd(),
    stdout: options.silent ? 'ignore' : 'inherit',
    stderr: options.silent ? 'ignore' : 'inherit',
    stdin: 'ignore',
    env: process.env,
  })

  const exitCode = await proc.exited

  if (exitCode !== 0)
    throw new Error(`Failed to install ${safeName} (exit code ${exitCode})`)
}

/**
 * Install an npm package.
 *
 * @param name - The package name to install.
 * @param options - The options to pass to the install.
 * @returns The result of the install.
 */
export async function installPackage(name: string, options?: InstallPackageOptions): Promise<void> {
  return runInstall(name, options ?? { silent: true })
}

/**
 * Install a Stack into your project.
 *
 * @param name - The Stack name to install.
 * @param options - The options to pass to the install.
 * @returns The result of the install.
 */
export async function installStack(name: string, options?: InstallPackageOptions): Promise<void> {
  if (typeof name !== 'string' || !name || name !== name.trim() || name.startsWith('-') || name.includes('..') || !VALID_STACK_NAME.test(name))
    throw new TypeError(`Invalid stack name: "${name}"`)
  return runInstall(`@stacksjs/${name}`, options ?? { silent: true })
}
