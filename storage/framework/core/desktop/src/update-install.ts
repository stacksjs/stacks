import type { DesktopFetcher, DesktopUpdateManifest, DesktopUpdateProgress, DesktopUpdateTarget } from './updater'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import process from 'node:process'
import { errorBody } from '@stacksjs/router/error-body'
import { updateFeedUrl } from './update-feed'
import { checkForDesktopUpdate, stageDesktopUpdate } from './updater'

/**
 * The client half of desktop updates after the download: install what was
 * staged and start the new version.
 *
 * How depends on how the app was installed. A macOS bundle is swapped for the
 * new one after a signature check against the running app. A Windows install
 * runs the new MSI. A Linux AppImage is replaced in place. A deb or rpm
 * install is the package manager's to update, so the app only says a new
 * version exists. A run from source has nothing to replace.
 */

export type DesktopInstallKind = 'macos-bundle' | 'windows-msi' | 'linux-appimage' | 'linux-package' | 'unmanaged'

export interface DesktopInstallation {
  kind: DesktopInstallKind
  /** What gets replaced: the `.app`, the AppImage file. Unset where an installer does the replacing. */
  path?: string
  /** What to start afterwards. */
  executable: string
}

/** How this copy of the app was installed, from where its executable is and what started it. */
export function detectInstallation(options: { platform?: string, execPath?: string, env?: Record<string, string | undefined> } = {}): DesktopInstallation {
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const env = options.env ?? process.env
  // Thin native macOS launchers execv system/Pantry `bun` with the bundle's agent script
  // and pass the signed `.app` path in STACKS_DESKTOP_BUNDLE so self-updates still verify and swap it.
  if (platform === 'darwin') {
    const bundleEnv = env.STACKS_DESKTOP_BUNDLE?.trim()
    if (bundleEnv && bundleEnv.endsWith('.app'))
      return { kind: 'macos-bundle', path: bundleEnv, executable: env.STACKS_DESKTOP_EXECUTABLE?.trim() || execPath }
  }

  const name = (platform === 'win32' ? win32.basename(execPath) : basename(execPath)).toLowerCase()
  // `bun app.ts`: a run from source, with nothing installed to replace.
  if (name === 'bun' || name === 'bun.exe') return { kind: 'unmanaged', executable: execPath }

  if (platform === 'darwin') {
    const bundle = execPath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/)
    return bundle ? { kind: 'macos-bundle', path: bundle[1]!, executable: execPath } : { kind: 'unmanaged', executable: execPath }
  }

  if (platform === 'win32') return { kind: 'windows-msi', executable: execPath }
  // The AppImage runtime names the image it mounted; the executable itself is inside the mount.
  if (env.APPIMAGE) return { kind: 'linux-appimage', path: env.APPIMAGE, executable: env.APPIMAGE }

  return execPath.startsWith('/usr/') || execPath.startsWith('/opt/') ? { kind: 'linux-package', executable: execPath } : { kind: 'unmanaged', executable: execPath }
}

export interface UpdateCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}
export type RunUpdateCommand = (command: string[], options?: { env?: Record<string, string | undefined> }) => UpdateCommandResult

const runCommand: RunUpdateCommand = (command, options) => {
  const result = Bun.spawnSync(command, {
    stdout: 'pipe',
    stderr: 'pipe',
    ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
  })
  return { exitCode: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

export type SpawnDetached = (command: string[]) => void

const spawnDetached: SpawnDetached = (command) => {
  Bun.spawn(command, { stdio: ['ignore', 'ignore', 'ignore'], detached: true }).unref()
}

/** Who signed a macOS bundle: its Developer ID team, or nothing for an ad hoc or unsigned one. */
export function macosSigner(bundle: string, run: RunUpdateCommand = runCommand): { teamId?: string, identifier?: string } {
  // codesign prints its description on stderr.
  const described = run(['codesign', '-dv', '--verbose=4', bundle])
  const text = `${described.stdout}\n${described.stderr}`
  const teamId = text.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim()
  const identifier = text.match(/^Identifier=(.+)$/m)?.[1]?.trim()
  return { ...(teamId && teamId !== 'not set' ? { teamId } : {}), ...(identifier ? { identifier } : {}) }
}

/**
 * Whether a new bundle may replace the running one. Its signature has to be
 * intact, and it has to come from the same Developer ID team and carry the
 * same identifier as the app being replaced. An update manifest signed with a
 * stolen key still cannot install someone else's app over this one.
 *
 * A running app with no team (an ad hoc development build) has no signer to
 * compare with, so it is only replaced when `allowUnsigned` says so.
 */
export function assertMacosBundleTrusted(current: string, next: string, options: { run?: RunUpdateCommand, allowUnsigned?: boolean } = {}): void {
  const run = options.run ?? runCommand
  const verified = run(['codesign', '--verify', '--deep', '--strict', next])
  const running = macosSigner(current, run)
  const incoming = macosSigner(next, run)

  if (!running.teamId) {
    if (!options.allowUnsigned) throw new Error('The running app is not signed with a Developer ID, so an update cannot be checked against it.')

    return
  }

  if (verified.exitCode !== 0) throw new Error(`The update's signature is not valid: ${(verified.stderr || verified.stdout).trim()}`)
  if (incoming.teamId !== running.teamId) throw new Error(`The update is signed by ${incoming.teamId ?? 'no one'}, not by this app's team ${running.teamId}.`)
  if (incoming.identifier !== running.identifier) throw new Error(`The update is a different app (${incoming.identifier ?? 'unknown'}), not ${running.identifier}.`)
}

/** Unpack a zipped `.app`, keeping its signature, extended attributes and symlinks. */
export type ExtractBundle = (archive: string, into: string) => void

const dittoExtract: ExtractBundle = (archive, into) => {
  const result = runCommand(['ditto', '-x', '-k', archive, into])
  if (result.exitCode !== 0) throw new Error(`Unpacking the update failed: ${result.stderr.trim()}`)
}

// A second updater in this process must not replace the candidate while an
// asynchronous smoke check can still roll the installation back.
const pendingSwaps = new Set<string>()

function availableTarget(path: string): string {
  // A swap changes the leaf. Its parent identifies the same destination
  // through aliases even while the leaf is absent or has been replaced.
  const absolute = resolve(path)
  const target = join(realpathSync.native(dirname(absolute)), basename(absolute))
  if (pendingSwaps.has(target))
    throw new Error(`A desktop update is already in progress for ${target}.`)

  return target
}

/**
 * Replace a macOS bundle with the one in a staged archive. The old bundle is
 * moved aside first and put back if the new one cannot take its place, so a
 * failure at any step leaves a working app where it was.
 */
export function swapMacosBundle(options: { archive: string, bundle: string, extract?: ExtractBundle, run?: RunUpdateCommand, allowUnsigned?: boolean }): void {
  const { bundle } = options
  availableTarget(bundle)
  // Beside the bundle, so the final rename stays on one volume and is atomic.
  const scratch = mkdtempSync(join(dirname(bundle), '.update-'))
  const aside = `${bundle}.previous-${crypto.randomUUID()}`

  try {
    ;(options.extract ?? dittoExtract)(options.archive, scratch)
    const unpacked = readdirSync(scratch).filter(entry => entry.endsWith('.app'))
    if (unpacked.length !== 1) throw new Error(`The update archive holds ${unpacked.length} apps; it has to hold exactly one.`)

    const next = join(scratch, unpacked[0]!)
    assertMacosBundleTrusted(bundle, next, { run: options.run, allowUnsigned: options.allowUnsigned })
    renameSync(bundle, aside)

    try {
      renameSync(next, bundle)
    }
    catch (error) {
      renameSync(aside, bundle)
      throw error
    }

    rmSync(aside, { recursive: true, force: true })
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Replace an AppImage with a staged one, by a rename beside it so no half-written image is ever at its path. */
export function replaceAppImage(staged: string, appImage: string): void {
  availableTarget(appImage)
  const incoming = `${appImage}.update-${crypto.randomUUID()}`

  try {
    // The staged file may be on another filesystem (the data directory), where a rename would fail.
    copyFileSync(staged, incoming)
    chmodSync(incoming, 0o755)
    renameSync(incoming, appImage)
  }
  catch (error) {
    rmSync(incoming, { force: true })
    throw error
  }
}

/** Who signed a Windows file, by Authenticode: the signer's subject when the signature is valid. */
export function windowsSigner(file: string, run: RunUpdateCommand = runCommand): { valid: boolean, subject?: string } {
  assertSafeWindowsCmdPath(file, 'signer target')
  const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:STACKS_SIGNER_FILE; Write-Output $s.Status; if ($s.SignerCertificate) { Write-Output $s.SignerCertificate.Subject }'
  const result = run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], {
    env: { STACKS_SIGNER_FILE: file },
  })
  if (result.exitCode !== 0)
    throw new Error(`Windows Authenticode verification command failed (exit ${result.exitCode}): ${result.stderr || 'unknown error'}`)

  const [status, subject] = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return { valid: status === 'Valid', ...(subject ? { subject } : {}) }
}

/**
 * Whether a staged MSI may be run: fails closed by default (`allowUnsigned`
 * defaults to `false`). Both the running executable and the incoming installer
 * must be validly Authenticode-signed by the same publisher. A running app that
 * is not signed has no publisher to compare with, so it is only updated when the
 * caller passes `allowUnsigned: true`; a signed one is always compared.
 */
export function assertWindowsInstallerTrusted(executable: string, installer: string, options: { run?: RunUpdateCommand, allowUnsigned?: boolean } = {}): void {
  const running = windowsSigner(executable, options.run)

  if (!running.valid) {
    if (!options.allowUnsigned) throw new Error('The running app is not Authenticode-signed, so an update cannot be checked against it.')

    return
  }

  const incoming = windowsSigner(installer, options.run)
  if (!incoming.valid) throw new Error('The update installer is not validly signed.')
  if (incoming.subject !== running.subject) throw new Error(`The update is signed by ${incoming.subject ?? 'no one'}, not by this app's publisher ${running.subject}.`)
}

export interface InstallDesktopUpdateOptions {
  /** The staged download (`stageDesktopUpdate`), already checked against its signed manifest. */
  staged: string
  manifest: Pick<DesktopUpdateManifest, 'version' | 'url'>
  appName?: string
  installation?: DesktopInstallation
  /** Replace an app that has no signer to compare with. Default `false`, on macOS and Windows alike. */
  allowUnsigned?: boolean
  run?: RunUpdateCommand
  extract?: ExtractBundle
  spawn?: SpawnDetached
  pid?: number
}

export type InstallDesktopUpdateResult =
  /** The new version is in place; `relaunch()` starts it, and the caller then exits. */
  | { status: 'installed', relaunch: () => void }
  /** An installer was started and will replace the app once this process exits; it starts the new version itself. */
  | { status: 'installing' }
  /** Nothing was installed: the app says this instead. */
  | { status: 'notice', message: string }

// Characters that can break out of double-quoted paths or trigger shell/PowerShell expansion/chaining.
const UNSAFE_WINDOWS_CMD_CHARS = /["&|<>^%!;`\x00-\x1F\u2018-\u201B]/

function assertSafeWindowsCmdPath(value: string, label: string): void {
  if (!value || UNSAFE_WINDOWS_CMD_CHARS.test(value))
    throw new Error(`Unsafe characters in Windows ${label} path`)
}

/** Install a staged update for the way this copy of the app was installed. */
export function installDesktopUpdate(options: InstallDesktopUpdateOptions): InstallDesktopUpdateResult {
  const installation = options.installation ?? detectInstallation()
  const spawn = options.spawn ?? spawnDetached
  const pid = options.pid ?? process.pid
  const name = options.appName ?? 'The app'

  switch (installation.kind) {
    case 'macos-bundle': {
      swapMacosBundle({ archive: options.staged, bundle: installation.path!, extract: options.extract, run: options.run, allowUnsigned: options.allowUnsigned })
      // LaunchServices starts the new bundle; `--wait-pid` makes it wait for this process to let go of the lock.
      return { status: 'installed', relaunch: () => spawn(['open', '-n', installation.path!, '--args', `--wait-pid=${pid}`]) }
    }
    case 'linux-appimage': {
      replaceAppImage(options.staged, installation.path!)
      return { status: 'installed', relaunch: () => spawn([installation.path!, `--wait-pid=${pid}`]) }
    }
    case 'windows-msi': {
      assertSafeWindowsCmdPath(options.staged, 'installer')
      assertSafeWindowsCmdPath(installation.executable, 'executable')
      if (!Number.isInteger(pid) || pid <= 0)
        throw new RangeError(`Invalid Windows updater PID: ${pid}`)
      assertWindowsInstallerTrusted(installation.executable, options.staged, { run: options.run, allowUnsigned: options.allowUnsigned })
      // msiexec replaces files this process holds open only once it has exited, so the chain runs detached:
      // install, then start the new version. `/passive` shows progress and asks nothing.
      spawn(['cmd.exe', '/d', '/s', '/c', `msiexec /i "${options.staged}" /passive /norestart && start "" "${installation.executable}" --wait-pid=${pid}`])
      return { status: 'installing' }
    }
    case 'linux-package':
      return { status: 'notice', message: `${name} ${options.manifest.version} is available. This copy was installed as a system package: update it with your package manager, or download the new package from ${new URL(options.manifest.url).origin}.` }
    default:
      return { status: 'notice', message: `${name} ${options.manifest.version} is available, but this copy was not installed in a way that can update itself.` }
  }
}

/**
 * Compute a deterministic SHA-256 digest of either a single file or a directory
 * tree (such as a macOS `.app` bundle), including sorted relative paths,
 * symlink targets, executable bits, and file contents.
 */
export function computePathDigest(targetPath: string): string {
  const stats = lstatSync(targetPath)
  if (!stats.isDirectory()) {
    return createHash('sha256').update(readFileSync(targetPath)).digest('hex')
  }

  const hash = createHash('sha256')
  const walk = (dir: string, prefix = ''): void => {
    for (const name of readdirSync(dir).sort()) {
      const absolute = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      const entryStats = lstatSync(absolute)

      if (entryStats.isDirectory()) {
        walk(absolute, rel)
      }
      else {
        hash.update(rel)

        if (entryStats.isSymbolicLink()) {
          hash.update('\u0002')
          hash.update(readlinkSync(absolute))
        }
        else {
          hash.update(entryStats.mode & 0o111 ? '\u0001' : '\u0000')
          hash.update(readFileSync(absolute))
        }
      }
    }
  }
  walk(targetPath)
  return hash.digest('hex')
}

export type DesktopInstallVerifyHook = (
  installedPath: string,
  context: { kind: DesktopInstallKind, previousBackupPath?: string, signal?: AbortSignal },
) => void | Promise<void>

export interface DesktopUpdateInstallLifecycleStep {
  name: string
  status: 'passed' | 'failed' | 'rolled-back' | 'skipped'
  detail?: string
  sha256?: string
}

export interface DesktopSwapVerificationResult {
  previousDigest: string
  installedDigest?: string
  restoredDigest?: string
  rolledBack: boolean
  cancelled: boolean
  error?: string
  steps: DesktopUpdateInstallLifecycleStep[]
}

export interface DesktopVerifiedInstallResult {
  status: 'installed' | 'rolled-back' | 'installing' | 'notice' | 'cancelled'
  kind: DesktopInstallKind
  targetPath?: string
  version: string
  previousDigest?: string
  installedDigest?: string
  restoredDigest?: string
  rolledBack: boolean
  error?: string
  message?: string
  relaunch?: () => void
  steps: DesktopUpdateInstallLifecycleStep[]
}

/**
 * Replace a macOS `.app` bundle with a staged archive, keeping the previous
 * bundle until `verifyInstalled` confirms the new build starts cleanly. If
 * verification fails or `signal` is aborted, the previous bundle is atomically
 * restored and verified byte-for-byte against its pre-update digest.
 */
export async function swapMacosBundleWithVerification(options: {
  archive: string
  bundle: string
  extract?: ExtractBundle
  run?: RunUpdateCommand
  allowUnsigned?: boolean
  verifyInstalled?: DesktopInstallVerifyHook
  signal?: AbortSignal
}): Promise<DesktopSwapVerificationResult> {

  const { bundle, signal } = options
  const steps: DesktopUpdateInstallLifecycleStep[] = []
  const target = availableTarget(bundle)
  const previousDigest = computePathDigest(bundle)
  steps.push({ name: 'snapshot-previous', status: 'passed', sha256: previousDigest, detail: bundle })

  if (signal?.aborted) {
    steps.push({ name: 'cancelled-before-extract', status: 'skipped', detail: 'Update aborted before extraction.' })
    return { previousDigest, restoredDigest: previousDigest, rolledBack: false, cancelled: true, error: 'Update installation was cancelled.', steps }
  }

  const scratch = mkdtempSync(join(dirname(bundle), '.update-'))
  const aside = `${bundle}.previous-${crypto.randomUUID()}`
  const failedCopy = `${bundle}.failed-${crypto.randomUUID()}`

  pendingSwaps.add(target)

  try {
    ;(options.extract ?? dittoExtract)(options.archive, scratch)
    const unpacked = readdirSync(scratch).filter(entry => entry.endsWith('.app'))
    if (unpacked.length !== 1)
      throw new Error(`The update archive holds ${unpacked.length} apps; it has to hold exactly one.`)

    const next = join(scratch, unpacked[0]!)
    steps.push({ name: 'extract-update', status: 'passed', detail: unpacked[0]! })

    assertMacosBundleTrusted(bundle, next, { run: options.run, allowUnsigned: options.allowUnsigned })
    const incomingDigest = computePathDigest(next)
    steps.push({ name: 'verify-signature', status: 'passed', sha256: incomingDigest })

    if (signal?.aborted) {
      steps.push({ name: 'cancelled-before-swap', status: 'skipped', detail: 'Update aborted before bundle swap.' })
      return { previousDigest, restoredDigest: previousDigest, rolledBack: false, cancelled: true, error: 'Update installation was cancelled.', steps }
    }

    renameSync(bundle, aside)

    try {
      renameSync(next, bundle)
      steps.push({ name: 'swap-bundle', status: 'passed', sha256: incomingDigest })
    }
    catch (swapError) {
      renameSync(aside, bundle)
      const restoredDigest = computePathDigest(bundle)
      steps.push({ name: 'rollback-bundle', status: 'rolled-back', sha256: restoredDigest, detail: 'Restored previous bundle after rename failure.' })
      throw swapError
    }

    if (options.verifyInstalled) {
      try {
        if (signal?.aborted)
          throw new Error('Update installation was cancelled before post-install verification.')

        await options.verifyInstalled(bundle, { kind: 'macos-bundle', previousBackupPath: aside, signal })
        if (signal?.aborted)
          throw new Error('Update installation was cancelled during post-install verification.')
        if (computePathDigest(bundle) !== incomingDigest)
          throw new Error('The installed application changed during post-install verification.')

        steps.push({ name: 'verify-installed', status: 'passed', sha256: incomingDigest })
      }
      catch (verifyError) {
        const message = verifyError instanceof Error ? verifyError.message : String(verifyError)
        const cancelled = Boolean(signal?.aborted)
        steps.push({ name: 'verify-installed', status: 'failed', detail: message })
        if (existsSync(bundle))
          renameSync(bundle, failedCopy)
        renameSync(aside, bundle)
        const restoredDigest = computePathDigest(bundle)
        if (restoredDigest !== previousDigest)
          throw new Error(`Rollback verification failed: restored digest ${restoredDigest} does not match ${previousDigest}.`)

        steps.push({ name: 'rollback-bundle', status: 'rolled-back', sha256: restoredDigest, detail: 'Restored previous bundle byte-for-byte after post-install verification failure.' })
        return {
          previousDigest,
          restoredDigest,
          rolledBack: true,
          cancelled,
          error: message,
          steps,
        }
      }
    }

    rmSync(aside, { recursive: true, force: true })
    return {
      previousDigest,
      installedDigest: incomingDigest,
      rolledBack: false,
      cancelled: false,
      steps,
    }
  }
  finally {
    pendingSwaps.delete(target)
    rmSync(scratch, { recursive: true, force: true })
    rmSync(failedCopy, { recursive: true, force: true })
  }
}

/**
 * Replace a Linux AppImage atomically while retaining a backup until
 * `verifyInstalled` succeeds. On failure or cancellation, restores the
 * previous executable byte-for-byte and removes all temporary files.
 */
export async function replaceAppImageWithVerification(options: {
  staged: string
  appImage: string
  verifyInstalled?: DesktopInstallVerifyHook
  signal?: AbortSignal
}): Promise<DesktopSwapVerificationResult> {

  const { staged, appImage, signal } = options
  const steps: DesktopUpdateInstallLifecycleStep[] = []
  const target = availableTarget(appImage)
  const previousDigest = computePathDigest(appImage)
  steps.push({ name: 'snapshot-previous', status: 'passed', sha256: previousDigest, detail: appImage })

  if (signal?.aborted) {
    steps.push({ name: 'cancelled-before-replace', status: 'skipped', detail: 'AppImage update aborted before copy.' })
    return { previousDigest, restoredDigest: previousDigest, rolledBack: false, cancelled: true, error: 'Update installation was cancelled.', steps }
  }

  const incoming = `${appImage}.update-${crypto.randomUUID()}`
  const aside = `${appImage}.previous-${crypto.randomUUID()}`
  const failedCopy = `${appImage}.failed-${crypto.randomUUID()}`

  pendingSwaps.add(target)

  try {
    copyFileSync(staged, incoming)
    chmodSync(incoming, 0o755)
    const incomingDigest = computePathDigest(incoming)
    steps.push({ name: 'stage-appimage', status: 'passed', sha256: incomingDigest })

    if (signal?.aborted) {
      steps.push({ name: 'cancelled-before-swap', status: 'skipped', detail: 'AppImage update aborted before swap.' })
      return { previousDigest, restoredDigest: previousDigest, rolledBack: false, cancelled: true, error: 'Update installation was cancelled.', steps }
    }

    renameSync(appImage, aside)

    try {
      renameSync(incoming, appImage)
      steps.push({ name: 'swap-appimage', status: 'passed', sha256: incomingDigest })
    }
    catch (swapError) {
      renameSync(aside, appImage)
      const restoredDigest = computePathDigest(appImage)
      steps.push({ name: 'rollback-appimage', status: 'rolled-back', sha256: restoredDigest, detail: 'Restored previous AppImage after rename failure.' })
      throw swapError
    }

    if (options.verifyInstalled) {
      try {
        if (signal?.aborted)
          throw new Error('Update installation was cancelled before post-install verification.')

        await options.verifyInstalled(appImage, { kind: 'linux-appimage', previousBackupPath: aside, signal })
        if (signal?.aborted)
          throw new Error('Update installation was cancelled during post-install verification.')
        if (!lstatSync(appImage).isFile())
          throw new Error('The installed AppImage is no longer a regular file.')

        accessSync(appImage, constants.X_OK)
        if (computePathDigest(appImage) !== incomingDigest)
          throw new Error('The installed application changed during post-install verification.')

        steps.push({ name: 'verify-installed', status: 'passed', sha256: incomingDigest })
      }
      catch (verifyError) {
        const message = verifyError instanceof Error ? verifyError.message : String(verifyError)
        const cancelled = Boolean(signal?.aborted)
        steps.push({ name: 'verify-installed', status: 'failed', detail: message })
        if (existsSync(appImage))
          renameSync(appImage, failedCopy)
        renameSync(aside, appImage)
        const restoredDigest = computePathDigest(appImage)
        if (restoredDigest !== previousDigest)
          throw new Error(`Rollback verification failed: restored digest ${restoredDigest} does not match ${previousDigest}.`)

        steps.push({ name: 'rollback-appimage', status: 'rolled-back', sha256: restoredDigest, detail: 'Restored previous AppImage byte-for-byte after post-install verification failure.' })
        return {
          previousDigest,
          restoredDigest,
          rolledBack: true,
          cancelled,
          error: message,
          steps,
        }
      }
    }

    rmSync(aside, { force: true })
    return {
      previousDigest,
      installedDigest: incomingDigest,
      rolledBack: false,
      cancelled: false,
      steps,
    }
  }
  finally {
    pendingSwaps.delete(target)
    rmSync(incoming, { force: true })
    rmSync(failedCopy, { recursive: true, force: true })
  }
}

/**
 * Install a staged desktop update with optional post-install verification and
 * automatic byte-identical rollback on failure or cancellation.
 */
export async function verifyAndInstallDesktopUpdate(
  options: InstallDesktopUpdateOptions & { verifyInstalled?: DesktopInstallVerifyHook, signal?: AbortSignal },
): Promise<DesktopVerifiedInstallResult> {
  const installation = options.installation ?? detectInstallation()
  const spawn = options.spawn ?? spawnDetached
  const pid = options.pid ?? process.pid
  const name = options.appName ?? 'The app'

  if (options.signal?.aborted) {
    return {
      status: 'cancelled',
      kind: installation.kind,
      targetPath: installation.path ?? installation.executable,
      version: options.manifest.version,
      rolledBack: false,
      error: 'Update installation was cancelled.',
      steps: [{ name: 'preflight', status: 'skipped', detail: 'Cancelled before install started.' }],
    }
  }

  switch (installation.kind) {
    case 'macos-bundle': {
      const outcome = await swapMacosBundleWithVerification({
        archive: options.staged,
        bundle: installation.path!,
        extract: options.extract,
        run: options.run,
        allowUnsigned: options.allowUnsigned,
        verifyInstalled: options.verifyInstalled,
        signal: options.signal,
      })
      if (outcome.rolledBack) {
        return {
          status: 'rolled-back',
          kind: installation.kind,
          targetPath: installation.path,
          version: options.manifest.version,
          previousDigest: outcome.previousDigest,
          restoredDigest: outcome.restoredDigest,
          rolledBack: true,
          error: outcome.error,
          steps: outcome.steps,
        }
      }
      if (outcome.cancelled) {
        return {
          status: 'cancelled',
          kind: installation.kind,
          targetPath: installation.path,
          version: options.manifest.version,
          previousDigest: outcome.previousDigest,
          restoredDigest: outcome.restoredDigest,
          rolledBack: false,
          error: outcome.error,
          steps: outcome.steps,
        }
      }
      return {
        status: 'installed',
        kind: installation.kind,
        targetPath: installation.path,
        version: options.manifest.version,
        previousDigest: outcome.previousDigest,
        installedDigest: outcome.installedDigest,
        rolledBack: false,
        relaunch: () => spawn(['open', '-n', installation.path!, '--args', `--wait-pid=${pid}`]),
        steps: outcome.steps,
      }
    }
    case 'linux-appimage': {
      const outcome = await replaceAppImageWithVerification({
        staged: options.staged,
        appImage: installation.path!,
        verifyInstalled: options.verifyInstalled,
        signal: options.signal,
      })
      if (outcome.rolledBack) {
        return {
          status: 'rolled-back',
          kind: installation.kind,
          targetPath: installation.path,
          version: options.manifest.version,
          previousDigest: outcome.previousDigest,
          restoredDigest: outcome.restoredDigest,
          rolledBack: true,
          error: outcome.error,
          steps: outcome.steps,
        }
      }
      if (outcome.cancelled) {
        return {
          status: 'cancelled',
          kind: installation.kind,
          targetPath: installation.path,
          version: options.manifest.version,
          previousDigest: outcome.previousDigest,
          restoredDigest: outcome.restoredDigest,
          rolledBack: false,
          error: outcome.error,
          steps: outcome.steps,
        }
      }
      return {
        status: 'installed',
        kind: installation.kind,
        targetPath: installation.path,
        version: options.manifest.version,
        previousDigest: outcome.previousDigest,
        installedDigest: outcome.installedDigest,
        rolledBack: false,
        relaunch: () => spawn([installation.path!, `--wait-pid=${pid}`]),
        steps: outcome.steps,
      }
    }
    case 'windows-msi': {
      const steps: DesktopUpdateInstallLifecycleStep[] = []
      assertSafeWindowsCmdPath(options.staged, 'installer')
      assertSafeWindowsCmdPath(installation.executable, 'executable')
      if (!Number.isInteger(pid) || pid <= 0)
        throw new RangeError(`Invalid Windows updater PID: ${pid}`)
      assertWindowsInstallerTrusted(installation.executable, options.staged, { run: options.run, allowUnsigned: options.allowUnsigned })
      const installerDigest = existsSync(options.staged) ? computePathDigest(options.staged) : undefined
      steps.push({ name: 'verify-authenticode', status: 'passed', ...(installerDigest ? { sha256: installerDigest } : {}) })
      if (options.verifyInstalled) {
        try {
          await options.verifyInstalled(options.staged, { kind: 'windows-msi', signal: options.signal })
          steps.push({ name: 'verify-installer', status: 'passed', ...(installerDigest ? { sha256: installerDigest } : {}) })
        }
        catch (verifyError) {
          const message = verifyError instanceof Error ? verifyError.message : String(verifyError)
          steps.push({ name: 'verify-installer', status: 'failed', detail: message })
          return {
            status: options.signal?.aborted ? 'cancelled' : 'rolled-back',
            kind: installation.kind,
            targetPath: installation.executable,
            version: options.manifest.version,
            rolledBack: !options.signal?.aborted,
            error: message,
            steps,
          }
        }
      }
      if (options.signal?.aborted) {
        steps.push({ name: 'launch-msiexec', status: 'skipped', detail: 'Cancelled before launching the installer.' })
        return {
          status: 'cancelled',
          kind: installation.kind,
          targetPath: installation.executable,
          version: options.manifest.version,
          rolledBack: false,
          error: 'Update installation was cancelled.',
          steps,
        }
      }
      spawn(['cmd.exe', '/d', '/s', '/c', `msiexec /i "${options.staged}" /passive /norestart && start "" "${installation.executable}" --wait-pid=${pid}`])
      steps.push({ name: 'launch-msiexec', status: 'passed', detail: options.staged })
      return {
        status: 'installing',
        kind: installation.kind,
        targetPath: installation.executable,
        version: options.manifest.version,
        installedDigest: installerDigest,
        rolledBack: false,
        steps,
      }
    }
    case 'linux-package':
      return {
        status: 'notice',
        kind: installation.kind,
        targetPath: installation.executable,
        version: options.manifest.version,
        rolledBack: false,
        message: `${name} ${options.manifest.version} is available. This copy was installed as a system package: update it with your package manager, or download the new package from ${new URL(options.manifest.url).origin}.`,
        steps: [{ name: 'system-package-notice', status: 'skipped', detail: 'Managed by system package manager.' }],
      }
    default:
      return {
        status: 'notice',
        kind: installation.kind,
        targetPath: installation.executable,
        version: options.manifest.version,
        rolledBack: false,
        message: `${name} ${options.manifest.version} is available, but this copy was not installed in a way that can update itself.`,
        steps: [{ name: 'unmanaged-notice', status: 'skipped', detail: 'Not installed in a self-updating location.' }],
      }
  }
}

/**
 * Decide whether a verified update is eligible during a feed check.
 * Return `{ refuse }` to disable installation or `{ warn }` to require confirmation.
 */
export type BeforeDesktopUpdate = (manifest: DesktopUpdateManifest, current: { version: string }) => void | undefined | { refuse: string } | { warn: string } | Promise<void | undefined | { refuse: string } | { warn: string }>

/** Prepare the live app after the artifact is verified and before replacing the installed version. Throw to stop the install. */
export type BeforeDesktopInstall = (manifest: DesktopUpdateManifest, current: { version: string }) => void | Promise<void>

export interface DesktopUpdateStatus {
  currentVersion: string
  state: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'refused' | 'installed' | 'installing' | 'error'
  installKind: DesktopInstallKind
  /** Whether this copy can install an update itself, or can only say one exists. */
  selfUpdating: boolean
  version?: string
  notes?: string
  publishedAt?: string
  /** Download progress while `state === 'downloading'`. */
  progress?: DesktopUpdateProgress
  /** Set with `available`: installing needs `acknowledge: true`. */
  warning?: string
  /** Set with `refused`, and with a `notice` outcome. */
  message?: string
  error?: string
}

export interface DesktopUpdaterOptions {
  currentVersion: string
  feedUrl: string
  trustedKeys: Record<string, string>
  updatesDir: string
  appName?: string
  channel?: string
  beforeUpdate?: BeforeDesktopUpdate
  beforeInstall?: BeforeDesktopInstall
  target?: DesktopUpdateTarget
  fetcher?: DesktopFetcher
  installation?: DesktopInstallation
  install?: (options: InstallDesktopUpdateOptions) => InstallDesktopUpdateResult
  verifyInstalled?: DesktopInstallVerifyHook
  allowUnsigned?: boolean
}

export interface DesktopUpdater {
  status: () => DesktopUpdateStatus
  /** Ask the feed. Never throws: a failure is the `error` state. */
  check: () => Promise<DesktopUpdateStatus>
  /** Download, verify and install what `check` found. A warned update needs `acknowledge`. */
  install: (options?: { acknowledge?: boolean }) => Promise<DesktopUpdateStatus>
  /** Cancel an in-flight download, returning to `available` if a manifest is still known. */
  cancel?: () => DesktopUpdateStatus
  /** Start the new version, when one was installed. Called as the app exits. */
  relaunchIfInstalled: () => Promise<void>
}

const ARTIFACT_NAMES: Record<string, string> = { darwin: 'update.zip', win32: 'update.msi', linux: 'update.AppImage' }

/** The update flow as one object an agent holds: check, the app's say, stage, install, relaunch. */
export function createDesktopUpdater(options: DesktopUpdaterOptions): DesktopUpdater {
  const installation = options.installation ?? detectInstallation()
  const target = options.target ?? { platform: process.platform, architecture: process.arch }
  const selfUpdating = ['macos-bundle', 'windows-msi', 'linux-appimage'].includes(installation.kind)
  let state: DesktopUpdateStatus['state'] = 'idle'
  let manifest: DesktopUpdateManifest | null = null
  let warning: string | undefined
  let message: string | undefined
  let error: string | undefined
  let progress: DesktopUpdateProgress | undefined
  let downloadController: AbortController | undefined
  let relaunch: (() => void) | undefined
  let activeCheck: Promise<DesktopUpdateStatus> | undefined
  let activeInstall: Promise<DesktopUpdateStatus> | undefined

  const status = (): DesktopUpdateStatus => ({
    currentVersion: options.currentVersion,
    state,
    installKind: installation.kind,
    selfUpdating,
    ...(manifest ? { version: manifest.version, ...(manifest.notes ? { notes: manifest.notes } : {}), ...(manifest.publishedAt ? { publishedAt: manifest.publishedAt } : {}) } : {}),
    ...(progress ? { progress } : {}),
    ...(warning ? { warning } : {}),
    ...(message ? { message } : {}),
    ...(error ? { error } : {}),
  })

  const runWork = (work: () => Promise<void>): Promise<DesktopUpdateStatus> =>
    work().catch((failure) => {
      state = 'error'
      error = failure instanceof Error ? failure.message : String(failure)
    }).then(() => status())

  const enqueueCheck = (work: () => Promise<void>): Promise<DesktopUpdateStatus> => {
    if (activeCheck)
      return activeCheck

    const prior = activeInstall
    const promise = (prior ? prior.then(() => runWork(work)) : runWork(work)).finally(() => {
      if (activeCheck === promise)
        activeCheck = undefined
    })
    activeCheck = promise
    return promise
  }

  const enqueueInstall = (work: () => Promise<void>): Promise<DesktopUpdateStatus> => {
    if (activeInstall)
      return activeInstall

    const prior = activeCheck
    const promise = (prior ? prior.then(() => runWork(work)) : runWork(work)).finally(() => {
      if (activeInstall === promise)
        activeInstall = undefined
    })
    activeInstall = promise
    return promise
  }

  return {
    status,
    check: () => enqueueCheck(async () => {
      // An update already in place is not looked for again; the next launch runs it.
      if (state === 'installed' || state === 'installing') return

      state = 'checking'
      manifest = null
      error = warning = message = undefined
      manifest = await checkForDesktopUpdate({
        currentVersion: options.currentVersion,
        manifestUrl: updateFeedUrl(options.feedUrl, target, { channel: options.channel, currentVersion: options.currentVersion }),
        trustedKeys: options.trustedKeys,
        fetcher: options.fetcher,
        target,
      })

      if (!manifest) {
        state = 'current'
        return
      }

      const verdict = await options.beforeUpdate?.(manifest, { version: options.currentVersion })

      if (verdict && 'refuse' in verdict) {
        state = 'refused'
        message = verdict.refuse
        return
      }

      if (verdict && 'warn' in verdict) warning = verdict.warn
      state = 'available'
    }),
    install: (install = {}) => enqueueInstall(async () => {
      if (state === 'installed' || state === 'installing') return

      if (state === 'error' && warning && manifest) {
        state = 'available'
        error = undefined
      }

      if (state !== 'available' || !manifest) throw new Error('There is no update to install. Check first.')
      if (warning && !install.acknowledge) throw new Error(warning)

      warning = undefined

      if (!selfUpdating) {
        const outcome = (options.install ?? installDesktopUpdate)({ staged: '', manifest, appName: options.appName, installation })
        message = outcome.status === 'notice' ? outcome.message : undefined
        return
      }

      const directory = join(options.updatesDir, manifest.version)
      mkdirSync(directory, { recursive: true })
      state = 'downloading'
      progress = { received: 0, total: manifest.size, percent: 0 }
      downloadController = new AbortController()
      let staged

      try {
        staged = await stageDesktopUpdate(
          manifest,
          join(directory, ARTIFACT_NAMES[target.platform] ?? 'update.bin'),
          options.fetcher,
          options.trustedKeys,
          target,
          {
            signal: downloadController.signal,
            onProgress: (next) => { progress = next },
          },
        )
      }
      catch (downloadError) {
        const wasAborted = downloadController.signal.aborted
        progress = undefined
        downloadController = undefined

        if (wasAborted) {
          state = manifest ? 'available' : 'idle'
          error = undefined
          return
        }

        throw downloadError
      }
      finally {
        downloadController = undefined
      }

      progress = undefined
      await options.beforeInstall?.(manifest, { version: options.currentVersion })
      let outcome: InstallDesktopUpdateResult

      if (options.install) {
        outcome = options.install({ staged: staged.path, manifest, appName: options.appName, installation, allowUnsigned: options.allowUnsigned })
      }
      else if (options.verifyInstalled) {
        const verified = await verifyAndInstallDesktopUpdate({
          staged: staged.path,
          manifest,
          appName: options.appName,
          installation,
          allowUnsigned: options.allowUnsigned,
          verifyInstalled: options.verifyInstalled,
        })
        if (verified.status === 'rolled-back' || verified.status === 'cancelled')
          throw new Error(verified.error || 'Update failed post-install verification and was rolled back.')

        outcome = verified.status === 'installed'
          ? { status: 'installed', relaunch: verified.relaunch! }
          : verified.status === 'installing'
            ? { status: 'installing' }
            : { status: 'notice', message: verified.message ?? '' }
      }
      else {
        outcome = installDesktopUpdate({ staged: staged.path, manifest, appName: options.appName, installation, allowUnsigned: options.allowUnsigned })
      }

      if (outcome.status === 'notice') {
        message = outcome.message
        return
      }

      state = outcome.status

      if (outcome.status === 'installed') {
        relaunch = outcome.relaunch
        // The new version is in place; what was downloaded has done its job.
        try {
          rmSync(staged.path, { force: true })
          rmdirSync(directory)
        }
        catch {
          // Cleanup is best effort. Leave unrelated files and the installed state intact.
        }
      }
    }),
    cancel() {
      if (downloadController && state === 'downloading') {
        downloadController.abort()
        progress = undefined
        state = manifest ? 'available' : 'idle'
        error = undefined
      }

      return status()
    },
    async relaunchIfInstalled() {
      relaunch?.()
      relaunch = undefined
    },
  }
}

export const UPDATE_PATH = '/__desktop/update'

/**
 * The window's view of the updater, at `/__desktop/update`: `GET` is the
 * status, `POST { action: 'check' }` asks the feed, and `POST { action:
 * 'install', acknowledge? }` installs. Behind the session cookie like every
 * other agent path, so only the app's own page can start an install.
 */
export function updateRequestHandler(updater: DesktopUpdater): (request: Request) => Promise<Response | undefined> {
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
  return async (request) => {
    if (new URL(request.url).pathname !== UPDATE_PATH) return undefined
    if (request.method === 'GET') return json(updater.status())
    if (request.method !== 'POST') return json(errorBody({ error: 'Method Not Allowed', message: 'Read the status with GET, or POST an action.', status: 405 }), 405)

    const body = await request.json().catch(() => null) as { action?: string, acknowledge?: boolean } | null
    if (body?.action === 'check') return json(await updater.check())
    if (body?.action === 'install') return json(await updater.install({ acknowledge: body.acknowledge === true }))
    if (body?.action === 'cancel') return json(updater.cancel ? updater.cancel() : updater.status())

    return json(errorBody({ error: 'Bad Request', message: 'Send { action: "check" } or { action: "install" }.', status: 400 }), 400)
  }
}

/** Whether a path exists and is a macOS bundle with an executable inside: what a fixture or a build check asks. */
export function isMacosBundle(path: string): boolean {
  return path.endsWith('.app') && existsSync(join(path, 'Contents', 'MacOS'))
}
