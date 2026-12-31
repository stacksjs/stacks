import { APP_RELEASE_FILE, isCommitSha } from '@stacksjs/env/app-release'

/** The checkout wins when the CI event ref differs from the files being shipped. */
export function resolveAppRelease(root: string, fallback: string | undefined = process.env.GITHUB_SHA): string | undefined {
  try {
    const result = Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, stderr: 'ignore' })
    const sha = result.stdout?.toString().trim()
    if (result.exitCode === 0 && isCommitSha(sha))
      return sha
  }
  catch {
    // Release archives can be deployed without Git metadata or a Git binary.
  }

  return isCommitSha(fallback) ? fallback.toLowerCase() : undefined
}

interface ReleaseSite {
  start?: string
  preStart?: readonly unknown[]
  [key: string]: unknown
}

export function applyAppReleaseMetadata<T extends Record<string, ReleaseSite | null | undefined>>(sites: T, commits: ReadonlyMap<string, string>): T {
  return Object.fromEntries(Object.entries(sites).map(([name, site]) => {
    if (!site?.start)
      return [name, site]

    const sha = commits.get(name)
    // Use the new release directory. `.env` is shared, so writing there would
    // relabel a rolled-back service (or the old process during a cutover).
    const command = `printf '%s\\n%s\\n' '${isCommitSha(sha) ? sha : ''}' "$(basename -- "$(pwd -P)")" > ${APP_RELEASE_FILE}`
    const preStart = Array.isArray(site.preStart) ? site.preStart : []
    return [name, { ...site, preStart: [command, ...preStart] }]
  })) as T
}
