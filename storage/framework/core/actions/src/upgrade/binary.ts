import { dirname } from 'node:path'
import process from 'node:process'
import { parseOptions, print, runCommand } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { log } from '@stacksjs/logging'
import { path } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { fs, storage } from '@stacksjs/storage'
import { upgradeToolPreview } from './tool-preview'

/**
 * Atomically replace `destination` with `source` by copying into a sibling
 * temp file in `dirname(destination)`, applying `0o755`, and renaming into
 * place. Avoids `ETXTBSY` when upgrading an actively running binary and avoids
 * cross-device `EXDEV` rename errors.
 */
export async function installBinaryAtomically(source: string, destination: string): Promise<void> {
  const destinationDir = dirname(destination)
  await fs.promises.mkdir(destinationDir, { recursive: true })
  const tempTarget = `${destination}.tmp-${process.pid}-${Date.now()}`

  try {
    await fs.promises.copyFile(source, tempTarget)
    await fs.promises.chmod(tempTarget, 0o755)
    await fs.promises.rename(tempTarget, destination)
  }
  catch (error) {
    await fs.promises.rm(tempTarget, { force: true }).catch(() => {})
    throw error
  }
}

async function runUpgradeBinary(): Promise<void> {
  const options = parseOptions()

  if (options.dryRun) {
    print(upgradeToolPreview(Action.UpgradeBinary))
    process.exit(ExitCode.Success)
  }

  /**
   * Move the `stacks` binary to the user's home directory.
   */
  const source = path.buddyPath('dist/stacks')
  const destination = path.homeDir('.stacks/bin/stacks')

  log.info('Upgrading `stacks`...')

  // ensure the latest binary is generated
  const result = await runCommand('bun compile.ts', { cwd: path.buddyPath() })

  if (result.isErr) {
    await log.error('There was an error compiling the binary', result.error)
    process.exit(ExitCode.FatalError)
  }

  // Check if the source exists (it should be, because bun compile.ts was successful)
  if (await storage.exists(source)) {
    try {
      log.info('Updating Binary...')
      log.debug(`Source: ${source}`)
      log.debug(`Destination: ${destination}`)

      await installBinaryAtomically(source, destination)
      await fs.promises.unlink(source)

      log.success('Binary Latest Version Is Used')
    }
    catch (err: unknown) {
      await log.error(err instanceof Error ? err.message : String(err))
      process.exit(ExitCode.FatalError)
    }
  }
  else {
    await log.error(`Binary source not found: ${source}`)
    process.exit(ExitCode.FatalError)
  }
}

if (import.meta.main) {
  await runUpgradeBinary()
}
