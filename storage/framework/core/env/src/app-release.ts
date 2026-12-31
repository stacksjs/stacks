import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

export const APP_RELEASE_FILE = '.stacks-release'

export function isCommitSha(value: string | undefined): value is string {
  return value !== undefined && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
}

/** Load metadata from this release's directory so it follows a service rollback. */
export function loadAppRelease(root: string, env: NodeJS.ProcessEnv = process.env): void {
  let content: string

  try {
    content = readFileSync(join(root, APP_RELEASE_FILE), 'utf8')
  }
  catch {
    return
  }

  const [commit, releaseId] = content.trimEnd().split('\n')
  if (isCommitSha(commit))
    env.APP_RELEASE ||= commit
  if (releaseId && /^[a-z0-9._-]+$/i.test(releaseId))
    env.APP_RELEASE_ID ||= releaseId
}
