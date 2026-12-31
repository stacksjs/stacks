import { releaseLibrary } from './release-library'
import type { CLI, ReleaseOptions } from '@stacksjs/types'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import process from 'node:process'
import { resolveXcodegen } from '@stacksjs/actions/build/ios-toolchain'
import { probeMobileProjectDefaults, resolveAndroidMobileConfig, resolveIosMobileConfig } from '@stacksjs/actions/build/mobile-project-defaults'
import { describeGitHubRelease, publishGitHubRelease, resolveGitHubToken } from '@stacksjs/actions/github-release'
import { validateReleaseEvidencePlan, verifyReleaseEvidence } from '@stacksjs/actions/release-evidence'
import { assertPublicationAllowed } from '@stacksjs/actions/publication-preflight'
import { runAction } from '@stacksjs/actions/run-action'
import { intro, italic, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { Action } from '@stacksjs/enums'
import { withholdEnv } from '@stacksjs/env'
import { ExitCode } from '@stacksjs/types'
import type { ReleaseNotesConfig } from '@stacksjs/actions/release-notes'
import type { PlayReleaseStatus } from '../google-play'
import type { AppStoreConnectCredentials, DeliverIosAppStoreReleaseOptions } from '../app-store-connect'
import { androidReleaseArtifacts, deliverAndroidGooglePlayRelease, formatAndroidDeliverySummary } from '../android-play-delivery'
import type { AndroidPlayDeliveryReceipt } from '../android-play-delivery'
import { AppStoreConnect, appStoreConnectCredentials, buildsToExpire, deliverIosAppStoreRelease, describeTeamTesterInvite, describeTesterSync, formatIosDeliverySummary, waitForBuild } from '../app-store-connect'
import type { DesktopDistributionReceipt } from '../desktop-distribution'
import type { IosAppStoreDeliveryReceipt } from '../ios-appstore-delivery'
import {
  adaptAndroidDeliveryReceipt,
  adaptDesktopDeliveryReceipt,
  adaptIosDeliveryReceipt,
  buildArtifactRecord,
  formatUnifiedReleaseSummary,
  isReleasePlatform,
  orchestrateUnifiedRelease,
  readUnifiedReleaseReceipt,
  verifyUnifiedReleaseReceipt,
  type PlatformReleaseRunner,
  type ReleaseArtifactKind,
  type ReleasePlatform,
} from '../release-orchestrator'
import { googlePlayCredentials, GooglePlayPublisher } from '../google-play'
import { buildIpa, iosReleaseArtifacts, missingForUpload, removeBuildProducts, removeIpa, testFlightDelivery, uploadIpa } from '../ios-upload'
import { bumpedVersion, iosReleaseSummary, iosVersionIn, nextBuildTag, nextUploadBuildTag, pushIosReleaseTag, unreleasableSite, withIosVersion } from '../release-ios'
import { appStoreLocales, commitsBetween, committedWhatToTest, fitNotes, NO_VISIBLE_CHANGES, PLAY_NOTES_LIMIT, previousMobileTag, resolveNotes, TESTFLIGHT_NOTES_LIMIT, testerNotes, writeWhatToTest, XCODE_CLOUD_NOTES_LIMIT } from '@stacksjs/actions/release-notes'
import { resultFailed } from '../result'

const descriptions = {
  release: 'Release a new version of your libraries/packages',
  project: 'Target a specific project',
  dryRun: 'Run the release without actually releasing',
  bump: 'Non-interactive bump: patch | minor | major | prepatch | preminor | premajor | prerelease | pre | release | build | calendar | x.y.z',
  verbose: 'Enable verbose output',
  skipGithubRelease: 'Push the tag without creating its GitHub release',
}

export interface IosReleaseOptions {
  bump?: string
  dryRun?: boolean
  keepBuilds?: number | string
  skipGithubRelease?: boolean
  notes?: string
  notesFile?: string
  wait?: boolean | number | string
}

/** Where the Xcode project lives in an app; Xcode Cloud reads TestFlight/ beside it. */
const IOS_PROJECT_DIR = 'storage/framework/mobile/ios'
const ANDROID_PROJECT_DIR = 'storage/framework/mobile/android'

/** How long `--wait` waits for Xcode Cloud's upload when no minutes are given. */
const DEFAULT_WAIT_MINUTES = 60

interface MobileReleaseSettings {
  ios?: { bundleId?: string, teamId?: string, nativeMessages?: { languages?: string[] }, testFlightGroups?: string[], testFlightDelivery?: unknown, testFlightTesters?: string[] }
  android?: { packageName?: string, version?: string, versionCode?: number, nativeMessages?: { languages?: string[] } }
  release?: ReleaseNotesConfig
}

/** The build-number variable `build:ios` reads from a release (see @stacksjs/actions build/ios-build-number). */
const RELEASE_BUILD_NUMBER_ENV = 'STACKS_IOS_BUILD_NUMBER'

/** Whether this machine can archive: `xcodebuild` answers. */
function hasXcode(): boolean {
  try {
    execFileSync('xcodebuild', ['-version'], { stdio: 'ignore' })
    return true
  }
  catch {
    return false
  }
}

/** Whether git ignores `path`, so it can never be part of a release commit. */
function gitIgnores(root: string, path: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '--quiet', '--', path], { cwd: root, stdio: 'ignore' })
    return true
  }
  catch {
    return false
  }
}

/**
 * Make the addresses in `ios.testFlightTesters` testers of the configured
 * groups, and say what happened to each. Never throws: a release that is
 * already out is not undone by a tester it could not add. Returns whether
 * every address is (or, in a dry run, would be) a tester.
 */
async function syncConfiguredTesters(store: { api: AppStoreConnect, appId: string }, mobile: MobileReleaseSettings, options: { dryRun?: boolean } = {}): Promise<boolean> {
  const testers = mobile.ios?.testFlightTesters ?? []
  if (!Array.isArray(testers) || !testers.length) return true

  try {
    const results = await store.api.syncTesters(store.appId, mobile.ios?.testFlightGroups ?? [], testers, { dryRun: options.dryRun })
    let complete = true

    for (const [index, line] of describeTesterSync(results).entries()) {
      const settled = ['member', 'added', 'would-add'].includes(results[index]!.outcome)
      if (settled) log.info(line)
      else log.warn(line)
      complete &&= settled
    }

    return complete
  }
  catch (error) {
    log.warn(`Could not sync TestFlight testers: ${error instanceof Error ? error.message : String(error)}. Retry with \`buddy release:testers\`.`)
    return false
  }
}

/** Send the retained IPA of `tag` to App Store Connect and drop the build products it no longer needs. */
async function uploadRetainedIpa(root: string, tag: string, credentials: AppStoreConnectCredentials): Promise<void> {
  const artifacts = iosReleaseArtifacts(join(root, IOS_PROJECT_DIR), tag)
  log.info(`Uploading ${tag} to App Store Connect...`)
  await uploadIpa({ ipa: artifacts.ipa, credentials })
  // Apple has the build now. A second upload of the same number is refused,
  // so the receipt is what a resumed delivery reads instead of uploading again.
  writeFileSync(artifacts.receipt, `${JSON.stringify({ tag, uploadedAt: new Date().toISOString() }, null, 2)}\n`)
  removeBuildProducts(artifacts)
  log.info(`App Store Connect accepted ${tag}; it is processing the build`)
}

async function loadMobileConfig(configPath: string): Promise<MobileReleaseSettings> {
  const raw = ((await import(pathToFileURL(configPath).href)).default ?? {}) as MobileReleaseSettings & Record<string, unknown>
  const inferred = probeMobileProjectDefaults(dirname(dirname(configPath)))
  return {
    ...raw,
    ...(raw.ios ? { ios: resolveIosMobileConfig(raw as Parameters<typeof resolveIosMobileConfig>[0], { env: process.env, inferred }) } : {}),
    ...(raw.android ? { android: resolveAndroidMobileConfig(raw as Parameters<typeof resolveAndroidMobileConfig>[0], { env: process.env, inferred }) } : {}),
  }
}

/** `--wait` as minutes, or null when the release should not wait. */
export function waitMinutes(value: IosReleaseOptions['wait']): number | null {
  if (value === undefined || value === false)
    return null
  if (value === true || value === '')
    return DEFAULT_WAIT_MINUTES

  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes < 0)
    throw new Error(`--wait takes minutes, not ${String(value)}`)

  return minutes
}

export function retainedBuildCount(value: number | string | undefined): number {
  if (value !== undefined && typeof value !== 'number' && typeof value !== 'string'
    || typeof value === 'string' && !/^(0|[1-9]\d*)$/.test(value.trim()))
    throw new Error('--keep-builds needs a nonnegative integer')

  const count = Number(value ?? 1)
  if (!Number.isSafeInteger(count) || count < 0)
    throw new Error('--keep-builds needs a nonnegative integer')

  return count
}

/** The TestFlight build number an iOS build tag names. */
function buildNumberOf(tag: string): { version: string, number: number } {
  const match = /^v(\d+\.\d+\.\d+)-build\.(\d+)$/.exec(tag)
  if (!match)
    throw new Error(`${tag} is not an iOS build tag (v<version>-build.<n>)`)

  return { version: match[1]!, number: Number(match[2]) }
}

/** The locales the notes are written in: config/mobile.ts `release.locales`, else the app's languages. */
function notesLocales(mobile: MobileReleaseSettings): string[] {
  return mobile.release?.locales?.length ? [...new Set(mobile.release.locales)] : appStoreLocales(mobile.ios?.nativeMessages?.languages)
}

/**
 * Wait for Xcode Cloud's upload of `tag`, then set its What to Test through
 * App Store Connect. Never throws: the release is out either way.
 */
async function applyWhatToTest(store: { api: AppStoreConnect, appId: string }, tag: string, notes: string, locales: string[], minutes: number): Promise<boolean> {
  try {
    const { version, number } = buildNumberOf(tag)
    if (minutes > 0)
      log.info(`Waiting up to ${minutes} min for TestFlight build ${number} to reach App Store Connect…`)
    const build = await waitForBuild(store.api, store.appId, version, number, {
      timeoutMs: minutes * 60_000,
      onWait: elapsed => log.debug(`TestFlight build ${number} not there yet (${Math.round(elapsed / 1000)}s)`),
    })

    if (!build) {
      log.warn(`TestFlight build ${number} is not in App Store Connect yet; once it is, run \`buddy release:notes ${tag} --testflight\`.`)
      return false
    }

    const text = fitNotes(notes, TESTFLIGHT_NOTES_LIMIT)
    await store.api.setWhatToTest(build.id, Object.fromEntries(locales.map(locale => [locale, text])))
    log.info(`Set What to Test on TestFlight build ${number} (${locales.join(', ')})`)
    return true
  }
  catch (error) {
    log.warn(`Could not set What to Test: ${error instanceof Error ? error.message : String(error)}. Retry with \`buddy release:notes ${tag} --testflight\`.`)
    return false
  }
}

async function deliverTestFlight(store: { api: AppStoreConnect, appId: string }, tag: string, notes: string | undefined, locales: string[], minutes: number, groups: string[], keep: number): Promise<boolean> {
  const { version, number } = buildNumberOf(tag)

  try {
    const build = await store.api.deliverBuild(store.appId, version, number, {
      timeoutMs: minutes * 60_000, groups, keepBuilds: keep,
      notes: notes === undefined ? undefined : Object.fromEntries(locales.map(locale => [locale, fitNotes(notes, TESTFLIGHT_NOTES_LIMIT)])),
      onWait: elapsed => log.debug(`TestFlight build ${number} is not ready for its testers (${Math.round(elapsed / 1000)}s)`),
    })

    if (build) {
      log.info(`TestFlight build ${number} is IN_BETA_TESTING${groups.length ? ` for ${groups.join(', ')}` : ''}; older build retention is complete`)
      return true
    }

    log.warn(`TestFlight build ${number} is not available to its testers yet. Older builds remain available. Resume with \`buddy release:testflight ${tag} --wait\`.`)
  }
  catch (error) {
    log.warn(`TestFlight delivery is incomplete: ${error instanceof Error ? error.message : String(error)}. Resume with \`buddy release:testflight ${tag} --wait\`.`)
  }

  return false
}

/** The GitHub release's opening: which build, then what to test in it. */
function githubSummary(summary: string, notes: string): string {
  return `${summary.trim()}\n\n## What to Test\n\n${notes.trim()}`
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/**
 * One iOS release: the version (bumped when asked), the regenerated project,
 * a commit, a `v<version>-build.<n>` tag, and main pushed with the tag in one
 * atomic push. The project is built for production: MOBILE_URL and the version
 * env overrides a dev shell may carry are dropped for the build.
 */
async function releaseIos(options: IosReleaseOptions): Promise<string> {
  const root = process.cwd()
  if (!options.dryRun)
    await assertPublicationAllowed({ cwd: root, channel: 'ios' })
  const configPath = join(root, 'config/mobile.ts')
  if (!existsSync(configPath))
    throw new Error('config/mobile.ts not found: run this in a Stacks app with a mobile config')

  if (existsSync(join(root, 'config/workflows.ts'))) {
    const { loadWorkflowConfig } = await import('../workflow-project')
    const config = await loadWorkflowConfig(root)

    if (config.release) {
      const { releaseWorkflowIos } = await import('../workflow-release-ios')
      return releaseWorkflowIos(root, config, options)
    }
  }

  // The build regenerates the Xcode project with Pantry's xcodegen; a machine
  // without it stops here, before anything is pulled, bumped or committed.
  const xcodegen = await resolveXcodegen(root)
  log.info(`xcodegen ${xcodegen.version} from Pantry (${xcodegen.path})`)

  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  if (branch !== 'main')
    throw new Error(`releases are cut from main; this is ${branch}`)
  if (git('status', '--porcelain', '--untracked-files=no'))
    throw new Error('commit or stash your changes first, so the release is exactly what is on main')

  if (!options.dryRun) {
    git('pull', '--quiet', '--rebase', 'origin', 'main')
    git('fetch', '--quiet', '--tags', 'origin')
    // Synchronization can introduce different content and a stricter policy.
    // Validate that tree before building, tagging or contacting the store.
    await assertPublicationAllowed({ cwd: root, channel: 'ios' })
  }

  const source = readFileSync(configPath, 'utf8')
  const current = iosVersionIn(source)
  if (!current)
    throw new Error('config/mobile.ts declares no iOS `version`')

  const version = options.bump ? bumpedVersion(current, options.bump) : current
  const existingTags = git('tag', '--list', `v${version}-build.*`).split('\n').filter(Boolean)
  let tag = nextBuildTag(version, existingTags)

  // With an App Store Connect key, the tag carries the number TestFlight will
  // show: Xcode Cloud numbers every run, failed ones too, so a count of our
  // own tags drifted from it (build.4 arrived as (10)).
  const mobile = await loadMobileConfig(configPath)
  // Who builds the tag: an Xcode Cloud workflow, or this machine, which then
  // has nobody else to finish the delivery and so waits by default.
  const uploading = testFlightDelivery(mobile.ios?.testFlightDelivery) === 'upload'
  const wait = waitMinutes(options.wait) ?? (uploading ? DEFAULT_WAIT_MINUTES : null)
  const credentials = appStoreConnectCredentials()

  if (uploading) {
    const missing = missingForUpload({ platform: process.platform, xcode: process.platform === 'darwin' && hasXcode(), teamId: mobile.ios?.teamId, credentials })
    if (missing.length)
      throw new Error(`ios.testFlightDelivery 'upload' needs:\n${missing.map(item => `  - ${item}`).join('\n')}\nNothing was built, committed, tagged or pushed.`)
  }

  let store: { api: AppStoreConnect, appId: string } | null = null
  let numberedByXcodeCloud = false

  if (credentials) {
    const bundleId = mobile.ios?.bundleId
    if (!bundleId)
      throw new Error('config/mobile.ts declares no ios.bundleId')

    const api = await AppStoreConnect.connect(credentials)
    store = { api, appId: await api.appId(bundleId) }

    if (uploading) {
      // Nothing else numbers this build: it is one above what the store and
      // the tags have used for the version, and the project is built with it.
      tag = nextUploadBuildTag(version, existingTags, (await api.builds(store.appId, version)).map(build => build.number))
    }
    else {
      const latestRun = await api.latestXcodeCloudRun(store.appId)

      if (latestRun !== null) {
        tag = nextBuildTag(version, existingTags, latestRun)
        numberedByXcodeCloud = true
      }
    }
  }
  else {
    log.warn('No App Store Connect API key (APP_STORE_CONNECT_KEY_ID, _ISSUER_ID, _PRIVATE_KEY_PATH): the tag counts releases, not the build number TestFlight will show, and older builds stay listed.')
  }

  log.info(`Releasing ${tag}${version === current ? '' : ` (version ${current} → ${version})`}`)
  const keep = retainedBuildCount(options.keepBuilds)
  const groups = mobile.ios?.testFlightGroups ?? []
  if (!Array.isArray(groups)) throw new Error('ios.testFlightGroups must be an array of existing internal group names')
  if (groups.length && !store) throw new Error('ios.testFlightGroups requires an App Store Connect API key')

  const testers = mobile.ios?.testFlightTesters ?? []
  if (!Array.isArray(testers)) throw new Error('ios.testFlightTesters must be an array of email addresses')
  if (testers.length && !store) throw new Error('ios.testFlightTesters requires an App Store Connect API key')

  if (store) {
    // The tester sync may create the first group, so only the rest must exist
    // already; its own read-only pass checks the first and every address
    // before anything is built.
    await store.api.internalTestFlightGroups(store.appId, testers.length ? groups.slice(1) : groups)
    if (testers.length) await store.api.syncTesters(store.appId, groups, testers, { dryRun: true })
  }
  // The tag's number is TestFlight's when Xcode Cloud's counter or this
  // release's own allocation gave it.
  const numbered = numberedByXcodeCloud || uploading
  const summary = iosReleaseSummary(tag, { numberedByXcodeCloud, uploaded: uploading })

  // What testers are told: the commits since the previous build, unless a
  // person said it themselves (--notes, RELEASE_NOTES, config/mobile.ts).
  const releaseConfig = mobile.release ?? {}
  const previous = previousMobileTag(root, 'HEAD')
  const commits = commitsBetween(root, previous, 'HEAD')
  const generateOptions = { types: releaseConfig.noteTypes, excludeScopes: releaseConfig.excludeScopes }
  const notes = resolveNotes({ cwd: root, flags: options, config: releaseConfig, generate: () => testerNotes(commits, generateOptions) })
  const githubNotes = notes.source === 'generated' ? (testerNotes(commits, { ...generateOptions, markdown: true }) || NO_VISIBLE_CHANGES) : notes.text
  const locales = notesLocales(mobile)
  const origin = notes.source === 'generated' ? `${commits.length} commits since ${previous ?? 'the first commit'}` : ({ flag: '--notes', env: 'RELEASE_NOTES', config: 'config/mobile.ts release.notes' } as const)[notes.source]
  if (wait !== null && !numbered)
    log.warn('--wait needs an App Store Connect API key and an Xcode Cloud product to know the TestFlight build; Xcode Cloud still reads the What to Test file.')
  // An ignored project directory is build output: the archive is made from it
  // here, and nothing of it belongs in the release commit.
  const projectIgnored = uploading && gitIgnores(root, IOS_PROJECT_DIR)

  if (options.dryRun) {
    if (uploading)
      log.info(`Would build ${tag} for production, archive and sign it for team ${mobile.ios?.teamId}, push the tag, upload the IPA to App Store Connect and wait up to ${wait} min for testers to have it. Nothing was built, signed or uploaded.`)
    log.info(uploading
      ? `What to Test (${origin}; set through App Store Connect for ${locales.join(', ')}):\n\n${fitNotes(notes.text, TESTFLIGHT_NOTES_LIMIT)}`
      : `What to Test (${origin}; ${locales.map(locale => `TestFlight/WhatToTest.${locale}.txt`).join(', ')}):\n\n${fitNotes(notes.text, XCODE_CLOUD_NOTES_LIMIT)}`)

    if (store) {
      await syncConfiguredTesters(store, mobile, { dryRun: true })
      const retiring = buildsToExpire(await store.api.builds(store.appId), keep)
      log.info(retiring.length ? `After the new build is available to its testers, would expire TestFlight builds ${retiring.map(b => b.number).join(', ')}` : 'No TestFlight builds to expire')
    }

    if (!options.skipGithubRelease) {
      const preview = await publishGitHubRelease({ cwd: root, tag, ref: 'HEAD', name: summary.name, summary: githubSummary(summary.body, githubNotes), dryRun: true })
      log.info(preview.draft ? `Would create the GitHub release ${tag} (${preview.draft.name}):\n\n${preview.draft.body}` : describeGitHubRelease(tag, preview))
    }

    return tag
  }

  const paths = projectIgnored ? ['config/mobile.ts'] : ['config/mobile.ts', IOS_PROJECT_DIR]

  if (version !== current) {
    writeFileSync(configPath, withIosVersion(source, version))
    const pkgPath = join(root, 'package.json')

    if (existsSync(pkgPath)) {
      const pkg = readFileSync(pkgPath, 'utf8')
      writeFileSync(pkgPath, pkg.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`))
      paths.push('package.json')
    }
  }

  // Dev-shell overrides stay out of a release build. Deleting them here is
  // not enough on its own: the build is a child process, and Bun and the env
  // loader both read them back out of .env, so the child is told to withhold
  // them as well (#3028).
  // An upload names its build number to the build; no other release takes one
  // from the environment, a stray export included.
  const { number: buildNumber } = buildNumberOf(tag)
  const devOverrides = ['MOBILE_URL', 'IOS_APP_VERSION', 'IOS_BUILD_NUMBER', ...(uploading ? [] : [RELEASE_BUILD_NUMBER_ENV])]
  for (const key of devOverrides)
    delete process.env[key]
  const result = await runAction(Action.BuildIos, { env: { ...withholdEnv(devOverrides), NODE_ENV: 'production', ...(uploading ? { [RELEASE_BUILD_NUMBER_ENV]: String(buildNumber) } : {}) } })
  if (resultFailed(result))
    throw result.error ?? new Error('the iOS build failed')

  // The artifact itself, whatever produced it: a release that would talk to
  // a laptop stops before anything is committed, tagged or pushed.
  const craftConfigPath = join(root, IOS_PROJECT_DIR, 'craft.config.json')

  if (existsSync(craftConfigPath)) {
    const problem = unreleasableSite(JSON.parse(readFileSync(craftConfigPath, 'utf8')) as { devServerURL?: unknown })
    if (problem)
      throw new Error(`${problem}. Set ios.url in config/mobile.ts to the production site. Nothing was committed, tagged or pushed; restore the build output and any version bump with \`git checkout -- ${paths.join(' ')}\`.`)
  }

  // Archive, sign and export before anything is published: a build that does
  // not compile or cannot be signed leaves no tag behind.
  if (uploading) {
    try {
      await buildIpa({
        projectDirectory: join(root, IOS_PROJECT_DIR),
        tag,
        version,
        build: buildNumber,
        teamId: mobile.ios!.teamId!.trim(),
        credentials: credentials!,
        api: store!.api,
        onStep: message => log.info(message),
      })
    }
    catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nNothing was committed, tagged or pushed; restore any version bump with \`git checkout -- ${paths.join(' ')}\`.`)
    }
  }

  // Xcode Cloud reads TestFlight/WhatToTest.<locale>.txt beside the project
  // when it uploads the build, so the notes ride in the release commit. An
  // upload sets them through App Store Connect; the file is still committed
  // where the project is, so `release:notes` finds hand-written notes later.
  if (!projectIgnored) {
    const written = writeWhatToTest(root, IOS_PROJECT_DIR, notes.text, locales)
    log.info(`What to Test from ${origin}: ${written.join(', ')}`)
  }
  else {
    log.info(`What to Test from ${origin}, set through App Store Connect once the build is processed`)
  }

  git('add', '--', ...paths)
  if (git('diff', '--cached', '--name-only'))
    git('commit', '--quiet', '-m', `chore(release): ${tag}`)
  pushIosReleaseTag(root, tag)

  // The tag's GitHub release: the changes since the previous one, and which
  // TestFlight build it becomes. A failure here is reported, not thrown: the
  // tag is out and Xcode Cloud is already building it.
  if (!options.skipGithubRelease) {
    const published = await publishGitHubRelease({ cwd: root, tag, name: summary.name, summary: githubSummary(summary.body, githubNotes) })
    if (published.status === 'failed')
      log.warn(describeGitHubRelease(tag, published))
    else
      log.info(describeGitHubRelease(tag, published))
  }

  // The tag is out. An upload that fails now is resumed, not redone: the
  // signed IPA stays where `release:testflight` finds it.
  if (uploading) {
    try {
      await uploadRetainedIpa(root, tag, credentials!)
    }
    catch (error) {
      await log.warn(`${error instanceof Error ? error.message : String(error)}\n${tag} is tagged and pushed, but its build is not in App Store Connect. The signed IPA is kept; resume with \`buddy release:testflight ${tag}\`.`)
      process.exitCode = ExitCode.FatalError
      return tag
    }
  }
  else if (!existsSync(join(root, 'config/workflows.ts'))) {
    log.info('A CI that builds tags (Xcode Cloud: Tag Changes, prefix "v") turns it into a TestFlight build now.')
  }

  // Before delivery, so a group the testers needed exists and they are in it
  // when the build arrives.
  if (store) await syncConfiguredTesters(store, mobile)

  // Upload/processing alone does not make a build installable. Keep existing
  // builds until the replacement is actually available to its testers.
  if (store) {
    if (wait !== null && numbered) {
      if (!await deliverTestFlight(store, tag, notes.text, locales, wait, groups, keep)) process.exitCode = ExitCode.FatalError
      else if (uploading) finishUpload(root, tag)
    }
    else log.info(`Older TestFlight builds are retained. Complete tester delivery with \`buddy release:testflight ${tag} --wait\`.`)
  }

  return tag
}

/** Testers have the build: the IPA and its upload receipt have done their work. */
function finishUpload(root: string, tag: string): void {
  const artifacts = iosReleaseArtifacts(join(root, IOS_PROJECT_DIR), tag)
  removeIpa(artifacts)
  rmSync(artifacts.receipt, { force: true })
}

interface ReleaseNotesCommandOptions {
  from?: string
  play?: boolean
  markdown?: boolean
  testflight?: boolean
  wait?: boolean | number | string
  notes?: string
  notesFile?: string
}

/**
 * `buddy release:notes [tag]`: the tester notes of a mobile release tag, on
 * stdout (`--play` for Google Play's 500 characters), or set as its TestFlight
 * build's What to Test (`--testflight`).
 */
/**
 * The notes a pushed mobile tag shipped with: the What to Test its release
 * commit carries when a person wrote it, else generated again from the commits
 * since the build tag before it (in full, not cut to the file's size).
 */
function notesForTag(root: string, tag: string, mobile: MobileReleaseSettings, options: ReleaseNotesCommandOptions): { text: string, plain: string } {
  const releaseConfig = mobile.release ?? {}
  const generateOptions = { types: releaseConfig.noteTypes, excludeScopes: releaseConfig.excludeScopes }
  const from = options.from || previousMobileTag(root, `${tag}^`)
  const commits = commitsBetween(root, from, tag)
  const plainGenerated = testerNotes(commits, generateOptions) || NO_VISIBLE_CHANGES
  // A release whose notes were written by hand committed them: keep those,
  // unless --from asks for the commits again.
  const committed = options.from ? null : committedWhatToTest(root, tag, IOS_PROJECT_DIR)
  const handWritten = committed && committed.trim() !== fitNotes(plainGenerated, XCODE_CLOUD_NOTES_LIMIT) ? committed.trim() : null
  const notes = resolveNotes({ cwd: root, flags: options, config: releaseConfig, generate: () => handWritten ?? plainGenerated })
  if (notes.source !== 'generated' || handWritten)
    return { text: notes.text, plain: notes.text }

  return { text: options.markdown ? testerNotes(commits, { ...generateOptions, markdown: true }) || NO_VISIBLE_CHANGES : plainGenerated, plain: plainGenerated }
}

async function releaseNotesCommand(tagArgument: string | undefined, options: ReleaseNotesCommandOptions): Promise<void> {
  const root = process.cwd()
  const configPath = join(root, 'config/mobile.ts')
  const mobile = existsSync(configPath) ? await loadMobileConfig(configPath) : {}
  const tag = tagArgument || previousMobileTag(root, 'HEAD')
  if (!tag || !git('tag', '--list', tag))
    throw new Error(tagArgument ? `there is no tag ${tagArgument}` : 'there is no mobile release tag (v*-build.*) yet')

  const notes = notesForTag(root, tag, mobile, options)

  if (options.testflight) {
    const credentials = appStoreConnectCredentials()
    if (!credentials)
      throw new Error('--testflight needs an App Store Connect API key (APP_STORE_CONNECT_KEY_ID, _ISSUER_ID, _PRIVATE_KEY_PATH)')

    const bundleId = mobile.ios?.bundleId
    if (!bundleId)
      throw new Error('config/mobile.ts declares no ios.bundleId')

    const api = await AppStoreConnect.connect(credentials)
    const store = { api, appId: await api.appId(bundleId) }
    if (!await applyWhatToTest(store, tag, notes.plain, notesLocales(mobile), waitMinutes(options.wait) ?? 0))
      process.exitCode = ExitCode.FatalError
    return
  }

  const limit = options.play ? PLAY_NOTES_LIMIT : options.markdown ? Number.POSITIVE_INFINITY : TESTFLIGHT_NOTES_LIMIT
  await printAsync(Number.isFinite(limit) ? fitNotes(notes.text, limit) : notes.text)
}

async function releaseTestFlightCommand(tagArgument: string | undefined, options: IosReleaseOptions): Promise<void> {
  const root = process.cwd()
  if (!options.dryRun) await assertPublicationAllowed({ cwd: root, channel: 'ios' })
  const mobile = await loadMobileConfig(join(root, 'config/mobile.ts'))
  const tag = tagArgument || previousMobileTag(root, 'HEAD')
  if (!tag || !git('tag', '--list', tag)) throw new Error('Select an existing mobile release tag')

  buildNumberOf(tag)
  const credentials = appStoreConnectCredentials()
  if (!credentials || !mobile.ios?.bundleId) throw new Error('TestFlight delivery needs an App Store Connect API key and ios.bundleId')

  const api = await AppStoreConnect.connect(credentials)
  const store = { api, appId: await api.appId(mobile.ios.bundleId) }
  const groups = mobile.ios.testFlightGroups ?? []
  const testers = Array.isArray(mobile.ios.testFlightTesters) ? mobile.ios.testFlightTesters : []
  await api.internalTestFlightGroups(store.appId, testers.length ? groups.slice(1) : groups)
  const keep = retainedBuildCount(options.keepBuilds)
  // An upload delivery that stopped between the pushed tag and Apple's
  // acceptance left its signed IPA behind: that upload is the first thing to
  // resume. A receipt means Apple accepted it and is only still processing.
  const uploading = testFlightDelivery(mobile.ios.testFlightDelivery) === 'upload'
  const { version, number } = buildNumberOf(tag)
  const artifacts = iosReleaseArtifacts(join(root, IOS_PROJECT_DIR), tag)
  const needsUpload = uploading && !existsSync(artifacts.receipt) && !await api.build(store.appId, version, number)
  if (needsUpload && !existsSync(artifacts.ipa))
    throw new Error(`App Store Connect has no build ${number} of ${version}, and its signed IPA (${artifacts.ipa}) is not on this machine. Cut a new build with \`buddy release:ios\`.`)

  if (options.dryRun) {
    if (needsUpload) log.info(`Would upload the retained ${artifacts.ipa} first.`)
    await syncConfiguredTesters(store, mobile, { dryRun: true })
    log.info(`Would deliver ${tag}${groups.length ? ` to ${groups.join(', ')}` : ' using its existing internal tester access'}, confirm IN_BETA_TESTING, then retain ${keep} older builds. Nothing was distributed or expired.`)
    return
  }

  if (needsUpload) await uploadRetainedIpa(root, tag, credentials)
  await syncConfiguredTesters(store, mobile)
  // Delivery resumes preserve the build's already approved localized notes.
  // `release:notes --testflight` remains the explicit notes-editing command.
  if (!await deliverTestFlight(store, tag, undefined, notesLocales(mobile), waitMinutes(options.wait) ?? DEFAULT_WAIT_MINUTES, groups, keep))
    process.exitCode = ExitCode.FatalError
  else if (uploading)
    finishUpload(root, tag)
}

interface AppStoreDeliveryCommandOptions {
  plan?: boolean
  dryRun?: boolean
  archive?: string
  ipa?: string
  metadata?: string
  receipt?: string
  wait?: boolean | number | string
  keepBuilds?: number | string
  validateAltool?: boolean
  json?: boolean
}

function safeGit(root: string, ...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim() || null
  }
  catch {
    return null
  }
}

async function releaseAppStoreCommand(tagArgument: string | undefined, options: AppStoreDeliveryCommandOptions): Promise<void> {
  const root = process.cwd()
  const mode = options.plan || options.dryRun ? 'plan' : 'apply'
  if (mode === 'apply') await assertPublicationAllowed({ cwd: root, channel: 'ios' })

  const configPath = join(root, 'config/mobile.ts')
  if (!existsSync(configPath))
    throw new Error('config/mobile.ts not found: run this in a Stacks app with a mobile config')

  const mobile = await loadMobileConfig(configPath)
  const tag = tagArgument || previousMobileTag(root, 'HEAD')
  if (!tag)
    throw new Error('Provide an iOS build tag (v<version>-build.<n>) or run in a repository with a mobile release tag')

  const { version, number } = buildNumberOf(tag)
  const bundleId = mobile.ios?.bundleId?.trim()
  const teamId = mobile.ios?.teamId?.trim()
  const credentials = appStoreConnectCredentials()
  if (!credentials || !bundleId || !teamId)
    throw new Error('App Store delivery requires an App Store Connect API key, ios.bundleId, and ios.teamId in config/mobile.ts')

  const artifacts = iosReleaseArtifacts(join(root, IOS_PROJECT_DIR), tag)
  const archivePath = options.archive ?? (existsSync(artifacts.archive) ? artifacts.archive : undefined)
  const ipaPath = options.ipa ?? (existsSync(artifacts.ipa) ? artifacts.ipa : undefined)
  const receiptPath = options.receipt ?? join(artifacts.directory, `${tag}.delivery-receipt.json`)

  let appStore: DeliverIosAppStoreReleaseOptions['appStore']

  if (options.metadata) {
    if (!existsSync(options.metadata))
      throw new Error(`Metadata file not found: ${options.metadata}`)

    appStore = JSON.parse(readFileSync(options.metadata, 'utf8')) as DeliverIosAppStoreReleaseOptions['appStore']
  }

  const packages: Array<{ name: string, version: string }> = []
  const pkgPath = join(root, 'package.json')

  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string, version?: string }
      if (pkg.name && pkg.version)
        packages.push({ name: pkg.name, version: pkg.version })
    }
    catch {
      // Ignore malformed package.json here; source binding still carries git identity.
    }
  }

  const api = await AppStoreConnect.connect(credentials)
  const timeoutMinutes = waitMinutes(options.wait) ?? DEFAULT_WAIT_MINUTES
  const keepBuilds = retainedBuildCount(options.keepBuilds)

  const receipt = await deliverIosAppStoreRelease({
    mode,
    source: {
      commitSha: safeGit(root, 'rev-parse', 'HEAD'),
      branch: safeGit(root, 'branch', '--show-current'),
      tag,
    },
    packages,
    bundleId,
    teamId,
    version,
    buildNumber: number,
    archivePath,
    ipaPath,
    receiptPath,
    credentials,
    api,
    validateWithAltool: options.validateAltool === true,
    groups: mobile.ios?.testFlightGroups ?? [],
    keepBuilds,
    timeoutMs: timeoutMinutes * 60_000,
    appStore,
    onStep: options.json ? undefined : message => log.info(message),
  })

  if (options.json)
    await printAsync(JSON.stringify(receipt, null, 2))
  else
    await log.info(formatIosDeliverySummary(receipt))

  if (receipt.status === 'failed' || receipt.status === 'blocked' || receipt.status === 'cancelled')
    process.exitCode = ExitCode.FatalError
}

interface AndroidReleaseCommandOptions {
  plan?: boolean
  dryRun?: boolean
  validateOnly?: boolean
  track?: string
  status?: string
  rollout?: string | number
  aab?: string
  mapping?: string
  versionCode?: string | number
  notes?: string
  notesFile?: string
  receipt?: string
  changesNotSentForReview?: boolean
  expectedSignerSha256?: string
  json?: boolean
}

function parseAndroidTag(tag: string): { versionName: string, versionCode: number } {
  const match = /^v(\d+\.\d+\.\d+)(?:-build\.(\d+)|\+(\d+))$/.exec(tag)
  if (!match)
    throw new Error(`${tag} is not an Android release tag (expected v<version>-build.<n> or v<version>+<versionCode>)`)

  return { versionName: match[1]!, versionCode: Number(match[2] ?? match[3]) }
}

async function releaseAndroidCommand(tagArgument: string | undefined, options: AndroidReleaseCommandOptions): Promise<void> {
  const root = process.cwd()
  const mode = options.plan || options.dryRun ? 'plan' : 'apply'
  if (mode === 'apply' && !options.validateOnly)
    await assertPublicationAllowed({ cwd: root, channel: 'android' })

  const configPath = join(root, 'config/mobile.ts')
  if (!existsSync(configPath))
    throw new Error('config/mobile.ts not found: run this in a Stacks app with a mobile config')

  const mobile = await loadMobileConfig(configPath)
  const packageName = mobile.android?.packageName?.trim()
  const credentials = googlePlayCredentials()
  if (!credentials || !packageName)
    throw new Error('Android Google Play delivery requires GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (or GOOGLE_PLAY_SERVICE_ACCOUNT_PATH) and android.packageName in config/mobile.ts')

  const defaultVersion = mobile.android?.version?.trim() || '1.0.0'
  const defaultCode = options.versionCode !== undefined ? Number(options.versionCode) : (mobile.android?.versionCode ?? 1)
  const tag = tagArgument || previousMobileTag(root, 'HEAD') || `v${defaultVersion}-build.${defaultCode}`
  const parsedTag = parseAndroidTag(tag)
  const versionName = parsedTag.versionName
  const versionCode = options.versionCode !== undefined ? Number(options.versionCode) : parsedTag.versionCode

  const artifacts = androidReleaseArtifacts(join(root, ANDROID_PROJECT_DIR), tag)
  const defaultBuiltAab = join(root, ANDROID_PROJECT_DIR, 'app/build/outputs/bundle/release/app-release.aab')
  const defaultBuiltMapping = join(root, ANDROID_PROJECT_DIR, 'app/build/outputs/mapping/release/mapping.txt')
  const aabPath = options.aab ?? (existsSync(artifacts.aab) ? artifacts.aab : existsSync(defaultBuiltAab) ? defaultBuiltAab : undefined)
  const mappingPath = options.mapping ?? (existsSync(artifacts.mapping) ? artifacts.mapping : existsSync(defaultBuiltMapping) ? defaultBuiltMapping : undefined)
  const receiptPath = options.receipt ?? artifacts.receipt

  const releaseNotes: Record<string, string> = {}

  if (options.notes || options.notesFile) {
    const resolved = resolveNotes({
      cwd: root,
      flags: { notes: options.notes, notesFile: options.notesFile },
      config: mobile.release ?? {},
      generate: () => '',
    })
    const locales = mobile.release?.locales?.length ? [...new Set(mobile.release.locales)] : appStoreLocales(mobile.android?.nativeMessages?.languages)
    const fitted = fitNotes(resolved.text, PLAY_NOTES_LIMIT)
    for (const locale of locales)
      releaseNotes[locale] = fitted
  }

  const packages: Array<{ name: string, version: string }> = []
  const pkgPath = join(root, 'package.json')

  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string, version?: string }
      if (pkg.name && pkg.version)
        packages.push({ name: pkg.name, version: pkg.version })
    }
    catch {
      // Ignore malformed package.json; git provenance remains bound.
    }
  }

  const userFraction = options.rollout !== undefined ? Number(options.rollout) : undefined
  const api = await GooglePlayPublisher.connect(credentials)
  const receipt = await deliverAndroidGooglePlayRelease({
    mode,
    validateOnly: options.validateOnly === true,
    source: {
      commitSha: safeGit(root, 'rev-parse', 'HEAD'),
      branch: safeGit(root, 'branch', '--show-current'),
      tag,
    },
    packages,
    packageName,
    versionName,
    versionCode,
    track: options.track ?? 'internal',
    releaseStatus: (options.status ?? 'completed') as PlayReleaseStatus,
    userFraction,
    releaseNotes: Object.keys(releaseNotes).length ? releaseNotes : undefined,
    changesNotSentForReview: options.changesNotSentForReview === true,
    aabPath,
    mappingPath,
    receiptPath,
    expectedSignerSha256: options.expectedSignerSha256,
    api,
    onStep: options.json ? undefined : message => log.info(message),
  })

  if (options.json)
    await printAsync(JSON.stringify(receipt, null, 2))
  else
    await log.info(formatAndroidDeliverySummary(receipt))

  if (receipt.status === 'failed' || receipt.status === 'blocked' || receipt.status === 'cancelled')
    process.exitCode = ExitCode.FatalError
}

/**
 * `buddy release:testers`: make the addresses in `ios.testFlightTesters`
 * testers of `ios.testFlightGroups`, with no build involved.
 */
async function releaseTestersCommand(options: { dryRun?: boolean, invite?: string, firstName?: string, lastName?: string, role?: string }): Promise<void> {
  const root = process.cwd()
  if (!options.dryRun) await assertPublicationAllowed({ cwd: root, channel: 'ios' })
  const configPath = join(root, 'config/mobile.ts')
  if (!existsSync(configPath))
    throw new Error('config/mobile.ts not found: run this in a Stacks app with a mobile config')

  const mobile = await loadMobileConfig(configPath)
  // A team invitation is its own act, for one named person, and never a side
  // effect of the sync below.
  if (options.invite !== undefined) {
    const credentials = appStoreConnectCredentials()
    if (!credentials || !mobile.ios?.bundleId) throw new Error('Inviting a tester needs an App Store Connect API key and ios.bundleId')

    const api = await AppStoreConnect.connect(credentials)
    const result = await api.inviteTeamTester(await api.appId(mobile.ios.bundleId), {
      email: String(options.invite), firstName: options.firstName ?? '', lastName: options.lastName ?? '', role: options.role, dryRun: options.dryRun,
    })
    await log.info(describeTeamTesterInvite(result))
    if (options.dryRun) await log.info('Dry run: nothing was sent.')
    return
  }

  const testers = mobile.ios?.testFlightTesters ?? []

  if (!Array.isArray(testers) || !testers.length) {
    log.info('config/mobile.ts lists no ios.testFlightTesters; there is nobody to add.')
    return
  }

  const credentials = appStoreConnectCredentials()
  if (!credentials || !mobile.ios?.bundleId) throw new Error('Syncing testers needs an App Store Connect API key and ios.bundleId')

  const api = await AppStoreConnect.connect(credentials)
  const store = { api, appId: await api.appId(mobile.ios.bundleId) }
  // Unlike a release, this command exists for the sync: what it could not do is its failure.
  const results = await api.syncTesters(store.appId, mobile.ios.testFlightGroups ?? [], testers, { dryRun: options.dryRun })
  let complete = true

  for (const [index, line] of describeTesterSync(results).entries()) {
    const settled = ['member', 'added', 'would-add'].includes(results[index]!.outcome)
    // Awaited: a failed sync sets the exit code right after, and a line still
    // in the logger when the process leaves is a line nobody reads.
    if (settled) await log.info(line)
    else await log.warn(line)
    complete &&= settled
  }

  if (options.dryRun) await log.info('Dry run: nothing was changed in App Store Connect.')
  else if (!complete) process.exitCode = ExitCode.FatalError
}

export function release(buddy: CLI): void {
  releaseLibrary(buddy)
  buddy
    .command('release', descriptions.release)
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--bump <type>', descriptions.bump)
    .option('--preid <identifier>', 'Prerelease version identifier, for example beta or rc (registry channel is library.release.distTag)')
    .option('--skip-github-release', descriptions.skipGithubRelease, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: ReleaseOptions) => {
      log.debug('Running `buddy release` ...', options)

      if (options.dryRun)
        log.warn('Dry run enabled. No changes will be made or committed.')

      const startTime = await intro('buddy release')
      const result = await runAction(Action.Release, options)

      if (resultFailed(result)) {
        await log.error('Failed to release', result.error)
        process.exit(ExitCode.FatalError)
      }

      // A dry run neither tags nor pushes, so it must not claim it did. This
      // used to print "Successfully released" and "Triggered CI/CD Release"
      // either way, which reads as a release having happened - the one thing
      // a dry run exists to avoid being unsure about.
      await outro(
        options.dryRun
          ? 'Dry run complete. Nothing was committed, tagged or pushed.'
          : 'Triggered CI/CD Release via GitHub Actions',
        { startTime, useSeconds: true },
      )

      if (!options.dryRun)
        log.info(`Follow along: ${italic(resolveGitHubActionsUrl(readOriginRemote()))}`)
    })

  buddy
    .command('release:ios', 'Ship the iOS app: regenerate its project for production, commit, tag and push; with ios.testFlightDelivery \'upload\', also archive, sign and upload the build')
    .option('--bump <type>', 'build | patch | minor | major | x.y.z (default: a new build of the current marketing version)')
    .option('--keep-builds <n>', 'Older TestFlight builds to retain after the replacement is available to testers (needs an App Store Connect API key)', { default: 1 })
    .option('--skip-github-release', descriptions.skipGithubRelease, { default: false })
    .option('--notes <text>', 'What to Test for this build, instead of the notes generated from the commits since the previous build')
    .option('--notes-file <path>', 'Read What to Test from a file (also RELEASE_NOTES / RELEASE_NOTES_FILE, or release.notes in config/mobile.ts)')
    .option('--wait [minutes]', 'Wait for processing, notes and configured internal TestFlight group delivery (default 60 minutes, and on by default for an upload delivery; needs an App Store Connect API key)')
    .option('--dry-run', descriptions.dryRun, { default: false })
    .action(async (options: IosReleaseOptions) => {
      const startTime = await intro('buddy release:ios')

      try {
        const tag = await releaseIos(options)
        await outro(options.dryRun ? `Dry run complete: would release ${tag}` : process.exitCode ? `Published ${tag}; TestFlight delivery is incomplete` : `Released ${tag}`, { startTime, useSeconds: true })
      }
      catch (error) {
        await log.error('Failed to release the iOS app', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:testflight [tag]', 'Complete internal tester delivery for an existing iOS release tag, uploading its retained build first when an upload delivery stopped short')
    .option('--wait [minutes]', 'Wait for processing and tester availability (default 60 minutes)')
    .option('--keep-builds <n>', 'Older builds to retain after tester delivery succeeds', { default: 1 })
    .option('--dry-run', descriptions.dryRun, { default: false })
    .action(async (tag: string | undefined, options: IosReleaseOptions) => {
      try { await releaseTestFlightCommand(tag, options) }
      catch (error) {
        await log.error('Failed to deliver the TestFlight build', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:appstore [tag]', 'Validate signed iOS artifacts, upload idempotently, monitor TestFlight processing, synchronize App Store version/metadata, and persist a signed delivery receipt')
    .option('--plan', 'Inspect and plan delivery without uploading or mutating App Store Connect', { default: false })
    .option('--dry-run', 'Alias for --plan', { default: false })
    .option('--archive <path>', 'Path to the signed .xcarchive to verify before upload')
    .option('--ipa <path>', 'Path to the signed .ipa to verify and upload')
    .option('--metadata <path>', 'JSON file describing App Store version attributes and localizations')
    .option('--receipt <path>', 'Path to read/write the verified delivery receipt JSON')
    .option('--wait [minutes]', 'Wait for processing and TestFlight readiness (default 60 minutes)')
    .option('--keep-builds <n>', 'Older processed builds to retain after delivery succeeds', { default: 1 })
    .option('--validate-altool', 'Run xcrun altool --validate-app against the signed IPA', { default: false })
    .option('--json', 'Print the verified delivery receipt as JSON', { default: false })
    .action(async (tag: string | undefined, options: AppStoreDeliveryCommandOptions) => {
      try { await releaseAppStoreCommand(tag, options) }
      catch (error) {
        await log.error('Failed to deliver the iOS App Store release', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:android [tag]', 'Validate signed Android App Bundle (.aab), manage version codes, upload and synchronize Google Play track edits, and persist a signed delivery receipt')
    .option('--plan', 'Inspect and plan Google Play track edit without uploading or committing', { default: false })
    .option('--dry-run', 'Alias for --plan', { default: false })
    .option('--validate-only', 'Upload and validate the Google Play edit without committing it', { default: false })
    .option('--track <track>', 'Google Play track name (internal, alpha, beta, production, or custom)', { default: 'internal' })
    .option('--status <status>', 'Release status (completed, draft, halted, inProgress)', { default: 'completed' })
    .option('--rollout <fraction>', 'Staged rollout userFraction between 0 and 1 (requires --status inProgress)')
    .option('--aab <path>', 'Path to the signed .aab to validate and upload')
    .option('--mapping <path>', 'Path to R8/ProGuard mapping.txt to upload with the bundle')
    .option('--version-code <n>', 'Explicit Android versionCode override')
    .option('--notes <text>', 'Localized Google Play release notes (capped to 500 characters)')
    .option('--notes-file <path>', 'Read Google Play release notes from a file')
    .option('--receipt <path>', 'Path to read/write the verified Android delivery receipt JSON')
    .option('--expected-signer-sha256 <hex>', 'Require the signed AAB upload certificate SHA-256 fingerprint to match')
    .option('--changes-not-sent-for-review', 'Commit edit with changesNotSentForReview=true for Play Console review batching', { default: false })
    .option('--json', 'Print the verified delivery receipt as JSON', { default: false })
    .action(async (tag: string | undefined, options: AndroidReleaseCommandOptions) => {
      try { await releaseAndroidCommand(tag, options) }
      catch (error) {
        await log.error('Failed to deliver the Android Google Play release', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:testers', 'Make the addresses in ios.testFlightTesters testers of the app\'s internal TestFlight groups')
    .option('--dry-run', 'Report what would change without changing anything in App Store Connect', { default: false })
    .option('--invite <email>', 'Invite this one person to the App Store Connect team, with access to this app only, so the internal group can take them')
    .option('--first-name <name>', 'With --invite: their first name')
    .option('--last-name <name>', 'With --invite: their last name')
    .option('--role <role>', 'With --invite: their team role (default CUSTOMER_SUPPORT, the least capable)')
    .action(async (options: { dryRun?: boolean, invite?: string, firstName?: string, lastName?: string, role?: string }) => {
      try { await releaseTestersCommand(options) }
      catch (error) {
        await log.error('Failed to sync the TestFlight testers', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:notes [tag]', 'Print the tester notes of a mobile release tag (default: the newest v*-build.* tag), or set them as its TestFlight What to Test')
    .option('--from <ref>', 'Generate from the commits since this ref instead of the previous build tag')
    .option('--play', 'Fit the notes to Google Play\'s 500-character What\'s new', { default: false })
    .option('--markdown', 'Markdown, as the GitHub release shows the notes', { default: false })
    .option('--testflight', 'Set the notes as the TestFlight build\'s What to Test through App Store Connect', { default: false })
    .option('--wait [minutes]', 'With --testflight: wait this long for the build to appear (default 60)')
    .option('--notes <text>', 'Use this text instead')
    .option('--notes-file <path>', 'Read the text from a file instead')
    .action(async (tag: string | undefined, options: ReleaseNotesCommandOptions) => {
      try {
        await releaseNotesCommand(tag, options)
      }
      catch (error) {
        await log.error('Failed to produce the release notes', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:github [tag]', 'Create the GitHub release for a pushed tag (default: the newest), with the changes since the tag before it')
    .option('--assets <paths>', 'Attach comma-separated immutable native JSON receipts to the release')
    .option('--binaries <paths>', 'Attach comma-separated binary/installer artifacts (.dmg, .exe, .msi, .zip, .tar.gz) with SHA256SUMS.txt')
    .option('--dry-run', 'Print the release instead of creating it', { default: false })
    .action(async (tag: string | undefined, options: { dryRun?: boolean, assets?: string, binaries?: string }) => {
      const startTime = await intro('buddy release:github')

      try {
        if (!options.dryRun)
          await assertPublicationAllowed({ cwd: process.cwd(), channel: 'github-release' })
        const target = tag || git('describe', '--tags', '--abbrev=0')
        if (!git('tag', '--list', target))
          throw new Error(`there is no tag ${target}`)
        // An iOS build tag gets the same title and TestFlight line release:ios gives it.
        const ios = /^v\d+\.\d+\.\d+-build\.\d+$/.test(target)
          ? iosReleaseSummary(target, { numberedByXcodeCloud: appStoreConnectCredentials() !== null })
          : null
        let summary = ios?.body

        if (ios) {
          const configPath = join(process.cwd(), 'config/mobile.ts')
          const mobile = existsSync(configPath) ? await loadMobileConfig(configPath) : {}
          summary = githubSummary(ios.body, notesForTag(process.cwd(), target, mobile, { markdown: true }).text)
        }

        const result = await publishGitHubRelease({ cwd: process.cwd(), tag: target, name: ios?.name, summary, dryRun: options.dryRun })
        if (result.status === 'failed')
          throw new Error(describeGitHubRelease(target, result))

        if (options.assets && !options.dryRun) {
          const { attachGitHubReleaseAssets } = await import('@stacksjs/actions/github-release-assets')
          for (const link of await attachGitHubReleaseAssets({ cwd: process.cwd(), tag: target, files: options.assets.split(',') })) log.info(link)
        }

        if (options.binaries && !options.dryRun) {
          const { attachGitHubReleaseBinaries } = await import('@stacksjs/actions/github-release-assets')
          for (const link of await attachGitHubReleaseBinaries({ cwd: process.cwd(), tag: target, files: options.binaries.split(',') })) log.info(link)
        }

        log.info(options.dryRun && result.draft
          ? `Would create the GitHub release ${target} (${result.draft.name}):\n\n${result.draft.body}`
          : describeGitHubRelease(target, result))
        await outro(options.dryRun ? 'Dry run complete. Nothing was created.' : `GitHub release for ${target}`, { startTime, useSeconds: true })
      }
      catch (error) {
        await log.error('Failed to create the GitHub release', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:bootstrap-npm', 'Create framework packages npm has never seen and trust the release workflow to publish them')
    .option('--package <names>', 'Comma-separated package names to bootstrap; existing ones, framework or not, are only trusted (default: every public framework package missing from npm)')
    .option('--repository <owner/name>', 'GitHub repository whose workflow publishes (default: the origin remote)')
    .option('--workflow <file>', 'Publishing workflow file under .github/workflows', { default: 'release.yml' })
    .option('--dry-run', 'List what would be created without signing in or publishing', { default: false })
    .action(async (options: { package?: string, repository?: string, workflow: string, dryRun?: boolean }) => {
      const startTime = await intro('buddy release:bootstrap-npm')

      try {
        const { bootstrapNpmPackages, checkRegistryPresence, frameworkPackages, githubRepositoryFromRemote } = await import('@stacksjs/actions/release-registry-presence')
        const all = frameworkPackages(process.cwd())
        const requested = options.package?.split(',').map(name => name.trim()).filter(Boolean)
        // A name outside the framework, such as an app's own library
        // (@stacksjs/support-elements, published by hq.support), can be
        // re-trusted once it is on npm. Creating one needs its directory,
        // which only framework packages have here.
        const outside = requested?.filter(name => !all.some(pkg => pkg.name === name)) ?? []
        // Named packages that already exist only get the trust step; with no
        // names, every package npm has never seen is created and trusted.
        const candidates = requested
          ? [...all.filter(pkg => requested.includes(pkg.name)), ...outside.map(name => ({ name, dir: '' }))]
          : all
        const presence = await checkRegistryPresence(candidates)
        if (presence.unknown.length) throw new Error(`Could not reach npm for: ${presence.unknown.map(pkg => pkg.name).join(', ')}`)

        const missing = new Set(presence.missing.map(pkg => pkg.name))
        const missingOutside = outside.filter(name => missing.has(name))
        if (missingOutside.length) throw new Error(`Not a framework package and not on npm yet: ${missingOutside.join(', ')}. Publish it once from its own repository, then run this again to trust its workflow.`)

        const packages = requested
          ? candidates.map(pkg => ({ ...pkg, exists: !missing.has(pkg.name) }))
          : presence.missing

        if (!packages.length) {
          await outro('Every public framework package already exists on npm.', { startTime, useSeconds: true })
          return
        }

        const repository = options.repository ?? githubRepositoryFromRemote(git('remote', 'get-url', 'origin'))
        if (!repository) throw new Error('Could not read a GitHub repository from the origin remote; pass --repository owner/name')

        const steps = await bootstrapNpmPackages({ packages, repository, workflow: options.workflow, dryRun: options.dryRun })

        for (const step of steps) {
          if (step.action === 'already-trusted') log.info(`Already trusted: ${step.package} trusts ${repository}/${options.workflow}`)
          else if (step.action === 'revoke-moved') log.info(`${options.dryRun ? 'Would revoke' : 'Revoked'} ${step.package}'s trust in its repository's old name, which now redirects to ${repository}`)
          else log.info(`${options.dryRun ? 'Would run' : 'Ran'}: ${step.command.join(' ')}${step.action === 'publish-placeholder' ? ` (${step.package})` : ''}`)
        }

        await outro(options.dryRun
          ? `Dry run complete. ${packages.length} package(s) would be set up.`
          : `${packages.map(pkg => pkg.name).join(', ')} ${packages.length === 1 ? 'exists' : 'exist'} on npm and ${packages.length === 1 ? 'trusts' : 'trust'} ${repository}/${options.workflow}. Release again, or rerun the failed publish job.`, { startTime, useSeconds: true })
      }
      catch (error) {
        await log.error('Failed to bootstrap npm packages', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('release:verify <plan>', 'Verify exact source gates, published archives and installed consumer checks')
    .option('--output <path>', 'Save the successful verification receipt as JSON')
    .action(async (planPath: string, options: { output?: string }) => {
      let temporary: string | undefined

      try {
        const plan: unknown = JSON.parse(readFileSync(planPath, 'utf8'))
        validateReleaseEvidencePlan(plan)
        const receipt = await verifyReleaseEvidence(plan, { cwd: process.cwd(), token: resolveGitHubToken() ?? undefined })
        const json = `${JSON.stringify(receipt, null, 2)}\n`

        if (options.output) {
          temporary = `${options.output}.${crypto.randomUUID()}.tmp`
          writeFileSync(temporary, json, { flag: 'wx', mode: 0o600 })
          renameSync(temporary, options.output)
          temporary = undefined
          await printAsync(`Verified release evidence saved to ${options.output}`)
        }
        else {
          await printAsync(json.trimEnd())
        }
      }
      catch (error) {
        if (temporary) rmSync(temporary, { force: true })
        await log.error('Release verification failed', error)
        process.exitCode = ExitCode.FatalError
      }
    })

  buddy
    .command('release:orchestrate [tag]', 'Coordinate a unified multi-platform release under one release identity with idempotent receipt reuse')
    .option('--platforms <list>', 'Comma-separated platforms (web,desktop,ios,android)', { default: 'web,desktop,ios,android' })
    .option('--release-version <semver>', 'Explicit SemVer version (defaults to package.json version)')
    .option('--commit <sha>', 'Explicit Git commit SHA (defaults to current HEAD)')
    .option('--plan', 'Plan unified release without mutating stores', { default: false })
    .option('--dry-run', 'Alias for --plan', { default: false })
    .option('--receipt <path>', 'Path to read/write the unified release receipt JSON', { default: 'storage/framework/releases/unified-release-receipt.json' })
    .option('--desktop-receipt <path>', 'Ingest a verified DesktopDistributionReceipt JSON into the unified release')
    .option('--ios-receipt <path>', 'Ingest a verified iOS App Store delivery receipt JSON into the unified release')
    .option('--android-receipt <path>', 'Ingest a verified Android Google Play delivery receipt JSON into the unified release')
    .option('--artifact <spec>', 'Bind a local signed artifact as platform:kind:path (repeatable via comma-separated list)')
    .option('--force', 'Ignore previously succeeded platform jobs and re-run every target', { default: false })
    .option('--allow-dirty', 'Permit running from a dirty Git worktree', { default: false })
    .option('--json', 'Print the unified release receipt as JSON', { default: false })
    .action(async (
      tag: string | undefined,
      options: {
        platforms?: string
        releaseVersion?: string
        commit?: string
        plan?: boolean
        dryRun?: boolean
        receipt?: string
        desktopReceipt?: string
        iosReceipt?: string
        androidReceipt?: string
        artifact?: string
        force?: boolean
        allowDirty?: boolean
        json?: boolean
      },
    ) => {
      try {
        const root = process.cwd()
        const pkgPath = join(root, 'package.json')
        const pkg = existsSync(pkgPath) ? (JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string, version?: string }) : {}
        const version = String(options.releaseVersion || pkg.version || '0.0.0').trim()
        const commit = String(options.commit || git('rev-parse', 'HEAD')).trim()
        const branch = (() => {
          try { return git('rev-parse', '--abbrev-ref', 'HEAD').trim() }
          catch { return undefined }
        })()
        const dirty = (() => {
          try { return git('status', '--porcelain').trim().length > 0 }
          catch { return false }
        })()

        const parsedPlatforms = String(options.platforms || 'web,desktop,ios,android')
          .split(',')
          .map(p => p.trim().toLowerCase())
          .filter(Boolean)

        for (const p of parsedPlatforms) {
          if (!isReleasePlatform(p))
            throw new Error(`Unsupported platform "${p}". Choose from: web, desktop, ios, android.`)
        }

        const platforms = parsedPlatforms as ReleasePlatform[]

        const artifactsByPlatform = new Map<ReleasePlatform, Array<{ kind: ReleaseArtifactKind, path: string }>>()

        if (options.artifact) {
          for (const spec of String(options.artifact).split(',').map(s => s.trim()).filter(Boolean)) {
            const [rawPlat, rawKind, ...rest] = spec.split(':')
            const filePath = rest.join(':')
            if (!rawPlat || !isReleasePlatform(rawPlat) || !rawKind || !filePath)
              throw new Error(`Invalid --artifact specification "${spec}". Expected platform:kind:path.`)

            const list = artifactsByPlatform.get(rawPlat) ?? []
            list.push({ kind: rawKind as ReleaseArtifactKind, path: filePath })
            artifactsByPlatform.set(rawPlat, list)
          }
        }

        const mode = (options.plan || options.dryRun) ? 'plan' : 'apply'
        const runners: Partial<Record<ReleasePlatform, PlatformReleaseRunner>> = {}

        for (const platform of platforms) {
          runners[platform] = async (ctx) => {
            const { identity } = ctx

            if (platform === 'desktop' && options.desktopReceipt) {
              const raw = JSON.parse(readFileSync(options.desktopReceipt, 'utf8')) as DesktopDistributionReceipt
              const adapted = adaptDesktopDeliveryReceipt(raw, identity, { subReceiptPath: options.desktopReceipt })
              return {
                outcome: adapted.outcome === 'reused' ? 'succeeded' : adapted.outcome,
                artifacts: adapted.artifacts,
                store: adapted.store,
                subReceiptPath: adapted.subReceiptPath,
                subReceiptSha256: adapted.subReceiptSha256,
                error: adapted.error,
                warnings: adapted.warnings,
              }
            }

            if (platform === 'ios' && options.iosReceipt) {
              const raw = JSON.parse(readFileSync(options.iosReceipt, 'utf8')) as IosAppStoreDeliveryReceipt
              const adapted = adaptIosDeliveryReceipt(raw, identity, { subReceiptPath: options.iosReceipt })
              return {
                outcome: adapted.outcome === 'reused' ? 'succeeded' : adapted.outcome,
                artifacts: adapted.artifacts,
                store: adapted.store,
                subReceiptPath: adapted.subReceiptPath,
                subReceiptSha256: adapted.subReceiptSha256,
                error: adapted.error,
                warnings: adapted.warnings,
              }
            }

            if (platform === 'android' && options.androidReceipt) {
              const raw = JSON.parse(readFileSync(options.androidReceipt, 'utf8')) as AndroidPlayDeliveryReceipt
              const adapted = adaptAndroidDeliveryReceipt(raw, identity, { subReceiptPath: options.androidReceipt })
              return {
                outcome: adapted.outcome === 'reused' ? 'succeeded' : adapted.outcome,
                artifacts: adapted.artifacts,
                store: adapted.store,
                subReceiptPath: adapted.subReceiptPath,
                subReceiptSha256: adapted.subReceiptSha256,
                error: adapted.error,
                warnings: adapted.warnings,
              }
            }

            const boundArtifacts = (artifactsByPlatform.get(platform) ?? []).map(entry =>
              buildArtifactRecord(entry.path, entry.kind, { signed: true }),
            )

            if (ctx.mode === 'plan') {
              return {
                outcome: 'planned',
                artifacts: boundArtifacts,
                store: {
                  store: platform === 'ios' ? 'app-store-connect' : platform === 'android' ? 'google-play' : platform === 'desktop' ? 'github-releases' : 'web',
                  state: 'planned',
                  detail: `Planned ${platform} release for ${identity.releaseId}`,
                },
              }
            }

            if (boundArtifacts.length === 0) {
              return {
                outcome: 'failed',
                error: `No verified sub-receipt or signed artifact supplied for ${platform}. Pass --${platform}-receipt or --artifact ${platform}:<kind>:<path>.`,
              }
            }

            return {
              outcome: 'succeeded',
              artifacts: boundArtifacts,
              store: {
                store: platform === 'ios' ? 'app-store-connect' : platform === 'android' ? 'google-play' : platform === 'desktop' ? 'github-releases' : 'web',
                state: 'ready',
                detail: `Bound ${boundArtifacts.length} verified artifact(s) for ${identity.releaseId}`,
              },
            }
          }
        }

        const receipt = await orchestrateUnifiedRelease({
          mode,
          version,
          tag,
          source: { commit, branch, dirty },
          packages: pkg.name ? [{ name: pkg.name, version }] : [],
          platforms,
          runners,
          receiptPath: options.receipt,
          force: Boolean(options.force),
          allowDirty: Boolean(options.allowDirty),
        })

        if (options.json) {
          await printAsync(JSON.stringify(receipt, null, 2))
        }
        else {
          await printAsync(formatUnifiedReleaseSummary(receipt))
        }

        if (receipt.status === 'failed' || receipt.status === 'partial' || receipt.status === 'cancelled')
          process.exitCode = ExitCode.FatalError
      }
      catch (error) {
        await log.error('Unified release orchestration failed', error)
        process.exitCode = ExitCode.FatalError
      }
    })

  buddy
    .command('release:receipt <path>', 'Verify a unified multi-platform release receipt and its artifact/source digests')
    .option('--verify-artifacts', 'Verify SHA-256 and byte sizes of all retained artifacts on disk', { default: false })
    .option('--commit <sha>', 'Assert the receipt source commit matches this SHA')
    .option('--release-version <semver>', 'Assert the receipt version matches this SemVer')
    .option('--allow-incomplete', 'Exit 0 when integrity is valid even if aggregate status is partial or planned', { default: false })
    .option('--json', 'Print verification report as JSON', { default: false })
    .action(async (
      receiptPath: string,
      options: { verifyArtifacts?: boolean, commit?: string, releaseVersion?: string, allowIncomplete?: boolean, json?: boolean },
    ) => {
      try {
        const receipt = readUnifiedReleaseReceipt(receiptPath)
        if (!receipt)
          throw new Error(`No valid unified release receipt found at ${receiptPath}`)

        const report = verifyUnifiedReleaseReceipt(receipt, {
          verifyArtifactsOnDisk: Boolean(options.verifyArtifacts),
          expectedCommit: options.commit,
          expectedVersion: options.releaseVersion,
        })

        if (options.json) {
          await printAsync(JSON.stringify({ receipt, verification: report }, null, 2))
        }
        else {
          await printAsync(formatUnifiedReleaseSummary(receipt))
          await printAsync(report.valid
            ? `Verification: VALID (${report.checkedPlatforms} platform(s), ${report.verifiedArtifacts} on-disk artifact(s) verified)`
            : `Verification: INVALID (${report.errors.join('; ')})`)
        }

        const incomplete = receipt.status === 'failed' || receipt.status === 'partial' || receipt.status === 'cancelled'
        if (!report.valid || (!options.allowIncomplete && incomplete))
          process.exitCode = ExitCode.FatalError
      }
      catch (error) {
        await log.error('Unified release receipt verification failed', error)
        process.exitCode = ExitCode.FatalError
      }
    })

  onUnknownSubcommand(buddy, 'release')
}

export function resolveGitHubActionsUrl(
  remoteUrl?: string,
  repository: string | undefined = process.env.GITHUB_REPOSITORY,
  serverUrl: string = process.env.GITHUB_SERVER_URL ?? 'https://github.com',
): string {
  const repo = repository?.trim() || remoteUrl?.trim().match(/github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?$/)?.[1]
  return repo ? `${serverUrl.replace(/\/$/, '')}/${repo}/actions` : 'https://github.com/stacksjs/stacks/actions'
}

function readOriginRemote(): string | undefined {
  try {
    return execFileSync('git', ['config', '--get', 'remote.origin.url'], { encoding: 'utf8' }).trim()
  }
  catch {
    return undefined
  }
}
