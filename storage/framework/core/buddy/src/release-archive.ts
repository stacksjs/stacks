import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import process from 'node:process'

/**
 * Left out of every release, whatever the site is.
 *
 * `.reviewos-runner` is where ReviewOS keeps a job's scratch files, temp folder
 * included, inside the checkout. It can hold the runner's own files, which must
 * never reach a server.
 */
const ALWAYS_EXCLUDED: readonly string[] = ['.reviewos-runner']

/**
 * The tar pattern for the archive's own folder when it sits inside `root`, or
 * undefined when it is elsewhere.
 *
 * Compared by real path: on macOS the temp dir is given as `/var/…` and is
 * really `/private/var/…`, and either side can be reached through a symlink.
 */
export function archiveFolderExclude(root: string, archivePath: string): string | undefined {
  const folder = relative(realpathSync(root), realpathSync(dirname(archivePath)))
  if (folder === '' || folder === '..' || folder.startsWith(`..${sep}`) || isAbsolute(folder))
    return undefined

  // Exclude patterns are globs, and this is one path. bsdtar has no way to
  // anchor it to the top of the root, so give the archive a uniquely named folder.
  return `./${folder.split(sep).join('/').replace(/[\\*?[\]]/g, '\\$&')}`
}

/**
 * Pack `root` into a gzipped tarball at `archivePath`, whose folder must exist
 * and be the archive's own.
 *
 * That folder is left out when it is inside `root`, as it is on a CI runner
 * that keeps its temp dir in the checkout: GNU tar otherwise reads the archive
 * it is writing and exits 1 with "file changed as we read it".
 */
export function packReleaseArchive(options: {
  root: string
  archivePath: string
  /** Patterns to leave out, at the top level and nested. */
  excludes: readonly string[]
  verbose?: boolean
}): void {

  const { root, archivePath, excludes, verbose = false } = options
  const excludeArgs = [...ALWAYS_EXCLUDED, ...excludes]
    .flatMap(pattern => ['--exclude', pattern, '--exclude', `*/${pattern}`])
  const ownFolder = archiveFolderExclude(root, archivePath)
  if (ownFolder)
    excludeArgs.push('--exclude', ownFolder)

  // COPYFILE_DISABLE stops macOS bsdtar from embedding AppleDouble (._*)
  // resource-fork files — on the server those shadow real files and break
  // anything that globs a directory (e.g. `._0001-….sql` crashes migrate).
  // Pass argv directly (no shell) so exclude patterns or paths with quotes/
  // shell metacharacters cannot inject commands.
  const result = Bun.spawnSync(
    ['tar', 'czf', archivePath, ...excludeArgs, '-C', root, '.'],
    {
      stdout: verbose ? 'inherit' : 'pipe',
      stderr: verbose ? 'inherit' : 'pipe',
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    },
  )

  if (result.exitCode !== 0) {
    const errOut = result.stderr ? new TextDecoder().decode(result.stderr).trim() : ''
    throw new Error(`tar packaging failed for ${root} (exit ${result.exitCode})${errOut ? `: ${errOut}` : ''}`)
  }
}
