import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

/** What a release commits besides the vendored manifests, relative to the project. */
const RELEASE_FILES = new Set(['package.json', 'CHANGELOG.md', 'bun.lock', 'pantry.lock'])

/**
 * Files in the index that a release does not own.
 *
 * `git commit` takes everything that is staged, so work somebody had added
 * before cutting a release was tagged and published with it, whatever the
 * release itself staged.
 */
export function foreignStagedFiles(cwd: string, frameworkRelease: boolean): string[] {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
  // Named from the repository root; the project can be a folder inside it.
  const prefix = git('rev-parse', '--show-prefix').trim()
  return git('diff', '--cached', '--name-only', '-z').split('\0').filter((file) => {
    if (!file)
      return false
    if (!file.startsWith(prefix))
      return true

    const own = file.slice(prefix.length)
    return !RELEASE_FILES.has(own) && !(frameworkRelease && /^storage\/framework\/(?:.+\/)?package\.json$/.test(own))
  })
}

/** Refuse a release while something else is staged. Call before anything is written. */
export function assertNothingElseStaged(cwd: string, frameworkRelease: boolean): void {
  const staged = foreignStagedFiles(cwd, frameworkRelease)
  if (staged.length === 0)
    return

  const listed = staged.slice(0, 20).map(file => `  ${file}`).join('\n')
  throw new Error(
    `Release stopped: ${staged.length} staged file${staged.length === 1 ? '' : 's'} would be committed and tagged with it.\n${listed}`
    + `${staged.length > 20 ? `\n  and ${staged.length - 20} more` : ''}\n`
    + 'Commit or unstage them (`git restore --staged <file>`), then run the release again.',
  )
}

/**
 * Remember files as they are, and return a function that puts them back.
 *
 * An aborted release that leaves its version bump behind makes the next attempt
 * start from the bumped version, and so skip one. A file that did not exist is
 * removed again.
 */
export function rememberFiles(paths: Iterable<string>): () => void {
  const before = new Map([...new Set(paths)].map(path => [path, existsSync(path) ? readFileSync(path) : null] as const))
  return () => {
    for (const [path, contents] of before) {
      if (contents === null)
        rmSync(path, { force: true })
      else if (!existsSync(path) || !readFileSync(path).equals(contents))
        writeFileSync(path, contents)
    }
  }
}
