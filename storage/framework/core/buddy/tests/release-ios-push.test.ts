import { expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pushIosReleaseTag } from '../src/release-ios'

it('publishes the tag alone when main moved on during the build and the release committed nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-ios-release-moved-'))
  const remote = join(root, 'origin.git')
  const local = join(root, 'app')
  const other = join(root, 'somebody-else')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    git(root, 'init', '--bare', remote)
    for (const clone of [local, other]) {
      git(root, 'clone', remote, clone)
      git(clone, 'config', 'user.name', 'Release test')
      git(clone, 'config', 'user.email', 'release@example.test')
    }
    git(local, 'switch', '-c', 'main')
    git(local, 'commit', '--allow-empty', '-m', 'what gets built')
    git(local, 'push', 'origin', 'main')
    const built = git(local, 'rev-parse', 'HEAD')

    // Somebody pushes while the archive is still compiling.
    git(other, 'fetch', 'origin', 'main')
    git(other, 'switch', '-c', 'main', 'FETCH_HEAD')
    git(other, 'commit', '--allow-empty', '-m', 'pushed during the build')
    git(other, 'push', 'origin', 'main')
    const moved = git(other, 'rev-parse', 'HEAD')

    pushIosReleaseTag(local, 'v1.0.0-build.4')

    // The tag names what was built, and the branch is exactly where the other push left it.
    expect(git(remote, 'rev-parse', 'v1.0.0-build.4^{commit}')).toBe(built)
    expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(moved)
    expect(git(local, 'rev-parse', 'v1.0.0-build.4^{commit}')).toBe(built)

    // A release that did commit is not on the remote: its tag does not go without it.
    git(local, 'commit', '--allow-empty', '-m', 'a version bump')
    expect(() => pushIosReleaseTag(local, 'v1.0.1-build.5')).toThrow()
    expect(git(remote, 'tag', '--list')).toBe('v1.0.0-build.4')
    expect(git(local, 'tag', '--list')).toBe('v1.0.0-build.4')
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

it('retries the same build after a rejected atomic push without losing the candidate commit', () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-ios-release-push-'))
  const remote = join(root, 'origin.git')
  const local = join(root, 'app')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    git(root, 'init', '--bare', remote)
    git(root, 'clone', remote, local)
    git(local, 'config', 'user.name', 'Release test')
    git(local, 'config', 'user.email', 'release@example.test')
    git(local, 'switch', '-c', 'main')
    git(local, 'commit', '--allow-empty', '-m', 'initial')
    git(local, 'push', 'origin', 'main')
    const previous = git(local, 'rev-parse', 'HEAD')
    git(local, 'commit', '--allow-empty', '-m', 'release candidate')
    const candidate = git(local, 'rev-parse', 'HEAD')
    const hook = join(remote, 'hooks', 'pre-receive')
    mkdirSync(join(remote, 'hooks'), { recursive: true })
    git(remote, 'config', 'core.hooksPath', join(remote, 'hooks'))
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    expect(() => pushIosReleaseTag(local, 'v1.0.0-build.140')).toThrow()
    expect(git(local, 'tag', '--list')).toBe('')
    expect(git(local, 'rev-parse', 'HEAD')).toBe(candidate)
    expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(previous)
    expect(git(remote, 'tag', '--list')).toBe('')
    rmSync(hook)
    pushIosReleaseTag(local, 'v1.0.0-build.140')
    expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(candidate)
    expect(git(remote, 'rev-parse', 'v1.0.0-build.140^{commit}')).toBe(candidate)
    expect(() => pushIosReleaseTag(local, 'v1.0.0-build.140')).toThrow()
    expect(git(local, 'rev-parse', 'v1.0.0-build.140^{commit}')).toBe(candidate)

    // A different actor can replace the local annotation during a rejected
    // push, even while preserving its target commit. It is no longer ours.
    const gitDirectory = `'${join(local, '.git').replaceAll("'", "'\\''")}'`
    writeFileSync(hook, `#!/bin/sh\nunset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\ngit --git-dir=${gitDirectory} tag -f -a v1.0.0-build.141 -m 'Concurrent replacement' HEAD || exit 2\nexit 1\n`)
    chmodSync(hook, 0o755)
    expect(() => pushIosReleaseTag(local, 'v1.0.0-build.141')).toThrow()
    expect(git(local, 'for-each-ref', '--format=%(contents)', 'refs/tags/v1.0.0-build.141')).toBe('Concurrent replacement')
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})
