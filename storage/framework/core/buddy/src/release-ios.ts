/**
 * The pieces of `buddy release:ios` that decide what a release is, kept apart
 * from the git and build steps so they can be tested on their own.
 *
 * A release is a tag. `v1.0.0-build.3` ships the third TestFlight build of
 * 1.0.0; `--bump build` (also the default) keeps the marketing version.
 * `--bump patch|minor|major|x.y.z` moves that version deliberately.
 * A CI that builds tags (Xcode Cloud's start condition
 * "Tag Changes" with prefix `v`) turns each one into a build. The store's
 * build number is the CI's own counter, including failed or in-flight runs.
 * Existing tags cannot advance that counter.
 */

import { incrementVersion, nextBuildNumber, SemVer } from '@stacksjs/bumpx'
import { isLocalSite } from '@stacksjs/actions/build/mobile-target'
import { execFileSync } from 'node:child_process'

function marketingVersion(version: string): string {
  const parsed = new SemVer(version)
  if (parsed.prerelease.length || parsed.build.length || parsed.toString() !== version)
    throw new Error('An iOS marketing version must be a stable version such as 1.0.0')

  return parsed.toString()
}

/** The `ios: { ... }` part of config/mobile.ts, as offsets into the source. */
function iosBlock(source: string): { start: number, end: number } | null {
  const start = source.search(/\bios\s*:\s*\{/)
  if (start === -1)
    return null

  const after = source.slice(start + 1).search(/\n\s*(?:android|desktop|watch|web)\s*:\s*\{/)
  return { start, end: after === -1 ? source.length : start + 1 + after }
}

const VERSION_ENTRY = /(\bversion\s*:\s*(?:[^,\n]*?\?\?\s*)?)(['"])(\d+\.\d+\.\d+)\2/

/** The iOS app version config/mobile.ts declares (the default, when it reads an env var first). */
export function iosVersionIn(source: string): string | null {
  const block = iosBlock(source)
  if (!block)
    return null

  return VERSION_ENTRY.exec(source.slice(block.start, block.end))?.[3] ?? null
}

/** config/mobile.ts with the iOS app version replaced, everything else as written. */
export function withIosVersion(source: string, version: string): string {
  marketingVersion(version)
  const block = iosBlock(source)
  if (!block || !VERSION_ENTRY.test(source.slice(block.start, block.end)))
    throw new Error('config/mobile.ts declares no iOS `version`')

  const ios = source.slice(block.start, block.end).replace(VERSION_ENTRY, (_, lead, quote) => `${lead}${quote}${version}${quote}`)
  return source.slice(0, block.start) + ios + source.slice(block.end)
}

/** The version a bump leads to, or the one given outright. */
export function bumpedVersion(current: string, bump: string): string {
  marketingVersion(current)
  if (bump === 'build') return current
  if (['patch', 'minor', 'major'].includes(bump))
    return marketingVersion(incrementVersion(current, bump))

  return marketingVersion(bump)
}

/** The next build's tag for `version`, after the tags that already exist. */
export function nextBuildTag(version: string, tags: string[], latestRun?: number): string {
  marketingVersion(version)
  const prefix = `v${version}-build.`

  if (latestRun !== undefined) {
    const tag = `${prefix}${nextBuildNumber(latestRun)}`
    if (tags.includes(tag))
      throw new Error(`${tag} already exists, but Xcode Cloud has not allocated that run. Reconcile the release tags with Xcode Cloud before releasing; a larger tag would misidentify the TestFlight build.`)

    return tag
  }

  const builds = tags
    .filter(tag => tag.startsWith(prefix))
    .map(tag => tag.slice(prefix.length))
    .filter(number => /^[1-9]\d*$/.test(number))
    .map(Number)
    .filter(Number.isSafeInteger)
  return `${prefix}${nextBuildNumber(0, builds)}`
}

/**
 * The next build's tag when this machine uploads the build itself
 * (`ios.testFlightDelivery: 'upload'`): one above every number App Store
 * Connect has for the version and every tag cut for it. Apple refuses a build
 * number it has seen for a version, and a tag that already exists names
 * another commit, so both count.
 */
export function nextUploadBuildTag(version: string, tags: readonly string[], storeBuilds: readonly number[]): string {
  marketingVersion(version)
  const prefix = `v${version}-build.`
  const tagged = tags
    .filter(tag => tag.startsWith(prefix))
    .map(tag => tag.slice(prefix.length))
    .filter(number => /^[1-9]\d*$/.test(number))
    .map(Number)
  const used = [...tagged, ...storeBuilds].filter(number => Number.isSafeInteger(number) && number > 0)
  return `${prefix}${nextBuildNumber(0, used)}`
}

/**
 * Atomically publish the candidate and its tag, retaining the commit on rejection.
 *
 * A build takes many minutes, and on a busy repository main moves while it
 * runs. A release that committed nothing of its own then has nothing to put on
 * the branch: the commit it built is already part of the remote's main, only
 * no longer its tip. The branch push is refused as a non-fast-forward, and the
 * tag, which names a commit the remote has, is published by itself. A release
 * that did commit (a version bump) is still refused, since its commit is not
 * on the remote and the tag must not go without it.
 */
export function pushIosReleaseTag(cwd: string, tag: string): void {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  // An existing tag is never ours to remove, including on a failed retry.
  git('tag', '-a', tag, '-m', tag)
  const createdTag = git('rev-parse', `refs/tags/${tag}`)

  try {
    git('push', '--quiet', '--atomic', 'origin', 'main', tag)
  }
  catch (error) {
    try {
      git('fetch', '--quiet', 'origin', 'main')
      // Exits non-zero, and so throws, unless the remote's main contains what was built.
      git('merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD')
      git('push', '--quiet', 'origin', tag)
      return
    }
    catch { /* Not on the remote, or the remote is away: the rejection stands. */ }

    try {
      // A network error can follow an accepted push. Only a successful remote
      // read proving absence permits removing this invocation's local tag.
      const remote = git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`)
      if (!remote)
        git('update-ref', '-d', `refs/tags/${tag}`, createdTag)
    }
    catch { /* Preserve the tag when the publication outcome is uncertain. */ }
    throw error
  }
}

/**
 * The GitHub release's title and opening line for an iOS build tag.
 *
 * With an App Store Connect key the tag's number is the next Xcode Cloud run,
 * which is the build number TestFlight shows: the one a tester quotes in
 * "build 34 crashes", and the hardest thing to reconstruct later. Without a
 * key it is only a count of tags, and the release says so rather than claim it.
 */
export function iosReleaseSummary(tag: string, options: { numberedByXcodeCloud: boolean, uploaded?: boolean }): { name: string, body: string } {
  const match = /^v(\d+\.\d+\.\d+)-build\.(\d+)$/.exec(tag)
  if (!match)
    throw new Error(`${tag} is not an iOS build tag (v<version>-build.<n>)`)

  const [, version, build] = match
  // An uploaded build carries the number the release gave it: the tag's.
  if (options.uploaded) {
    return {
      name: `${version} (build ${build})`,
      body: `Version ${version}, TestFlight build **${build}**: \`buddy release:ios\` archived, signed and uploaded this tag, and its number is the build number TestFlight shows.`,
    }
  }

  return {
    name: `${version} (build ${build})`,
    body: options.numberedByXcodeCloud
      ? `Version ${version}, TestFlight build **${build}**: Xcode Cloud builds this tag, and its run number is the build number TestFlight shows.`
      : `Version ${version}, build tag ${build}. Xcode Cloud builds this tag; it was cut without an App Store Connect key, so the build number TestFlight shows may differ.`,
  }
}

/**
 * Why a built project cannot ship: its `devServerURL` (what the app talks to)
 * is the developer's own machine or network, which no tester's phone reaches.
 * Checked on the generated `craft.config.json`, so it catches the address
 * whatever set it - a `.env` override, a shell, or the config itself (#3028).
 */
export function unreleasableSite(craftConfig: { devServerURL?: unknown }): string | null {
  const site = craftConfig.devServerURL
  if (typeof site !== 'string' || !site)
    return null

  let url: URL

  try {
    url = new URL(site)
  }
  catch {
    return `devServerURL ${JSON.stringify(site)} is not a URL`
  }

  return isLocalSite(url) ? `devServerURL ${url.origin}${url.pathname} is a local address, which a tester's phone cannot reach` : null
}
