import process from 'node:process'

interface InstallPackageOptions {
  cwd?: string
  dev?: boolean
  silent?: boolean
  packageManager?: 'bun' | 'npm' | 'pnpm' | 'yarn' | 'pantry' | (string & {})
  preferOffline?: boolean
  additionalArgs?: string[]
  timeoutMs?: number
}

const ALLOWED_PACKAGE_MANAGERS = new Set(['bun', 'npm', 'pnpm', 'yarn', 'pantry'])
const DEFAULT_INSTALL_TIMEOUT_MS = 300_000

const VALID_PACKAGE_SPECIFIER = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9._~^<>=*+-]+)?$/
const VALID_STACK_NAME = /^[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9._~^<>=*+-]+)?$/

function assertValidPackageManager(pm: string): string {
  if (typeof pm !== 'string' || !ALLOWED_PACKAGE_MANAGERS.has(pm)) {
    throw new TypeError(
      `Unsupported package manager: "${pm}". Allowed: ${[...ALLOWED_PACKAGE_MANAGERS].join(', ')}`,
    )
  }

  return pm
}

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
  const pm = assertValidPackageManager(options.packageManager ?? 'bun')
  const timeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS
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

  let timedOut = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true
      try { proc.kill('SIGTERM') }
      catch {}
      killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL') }
        catch {}
      }, 2000)
      killTimer.unref?.()
    }, timeoutMs)
    timeoutTimer.unref?.()
  }

  let exitCode: number

  try {
    exitCode = await proc.exited
  }
  finally {
    if (timeoutTimer)
      clearTimeout(timeoutTimer)
    if (killTimer)
      clearTimeout(killTimer)
  }

  if (timedOut)
    throw new Error(`Installing ${safeName} timed out after ${timeoutMs}ms`)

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
