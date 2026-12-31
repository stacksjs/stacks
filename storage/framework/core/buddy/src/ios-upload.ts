/**
 * `buddy release:ios` for an app whose builds this machine delivers itself
 * (`ios.testFlightDelivery: 'upload'` in config/mobile.ts), with no Xcode
 * Cloud product behind the tag.
 *
 * The steps are the ones a person does in Xcode's Organizer: archive the
 * Release configuration, export it signed for App Store Connect, upload the
 * IPA. Everything is authenticated by the App Store Connect API key, so no
 * Apple ID is signed in anywhere and the same command runs on a build machine.
 *
 * Signing has two halves, because an API key rarely has the role cloud-managed
 * distribution certificates need (Admin):
 *
 *   - The archive is signed automatically (`-allowProvisioningUpdates` with the
 *     key), which also registers the bundle id of any extension target and
 *     turns on the capabilities its entitlements ask for.
 *   - The export is signed manually with the Apple Distribution certificate in
 *     this keychain and one App Store profile per bundle id, which the App
 *     Store Connect API finds or creates (`AppStoreConnect.appStoreProfile`).
 *
 * The decisions (which arguments, which files, what is missing) are functions
 * of their inputs so they are tested without Xcode; the process runner is the
 * only part that touches the machine and is passed in.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import type { AppStoreConnect, AppStoreConnectCredentials, ProvisioningProfile } from './app-store-connect'
import { appStoreConnectKeyPath } from './app-store-connect'

export type TestFlightDelivery = 'xcode-cloud' | 'upload'

/** `ios.testFlightDelivery` as written, defaulting to the tag-built Xcode Cloud delivery. */
export function testFlightDelivery(value: unknown): TestFlightDelivery {
  if (value === undefined || value === null || value === 'xcode-cloud')
    return 'xcode-cloud'
  if (value === 'upload')
    return 'upload'

  throw new Error(`ios.testFlightDelivery must be 'xcode-cloud' or 'upload', not ${JSON.stringify(value)}`)
}

export interface UploadRequirements {
  platform: string
  /** Whether `xcodebuild` answers on this machine. */
  xcode: boolean
  teamId?: string
  credentials: AppStoreConnectCredentials | null
}

/** What an upload delivery cannot start without, each as a sentence that says how to supply it. */
export function missingForUpload(requirements: UploadRequirements): string[] {
  const missing: string[] = []
  if (requirements.platform !== 'darwin')
    missing.push('a Mac: archiving and signing an iOS app needs Xcode')
  else if (!requirements.xcode)
    missing.push('Xcode: install it from the App Store and select it with `sudo xcode-select --switch /Applications/Xcode.app`')
  if (!requirements.teamId?.trim())
    missing.push('ios.teamId in config/mobile.ts: the Apple developer team that signs the app')
  else if (!/^[A-Z0-9]{10}$/.test(requirements.teamId.trim()))
    missing.push(`a valid ios.teamId: ${JSON.stringify(requirements.teamId)} is not a ten-character Apple team id`)
  if (!requirements.credentials)
    missing.push('an App Store Connect API key: APP_STORE_CONNECT_KEY_ID and APP_STORE_CONNECT_ISSUER_ID, with the .p8 as APP_STORE_CONNECT_PRIVATE_KEY_PATH, APP_STORE_CONNECT_PRIVATE_KEY, or AuthKey_<key id>.p8 in ~/.appstoreconnect/private_keys')
  return missing
}

export interface IosReleaseArtifacts {
  /** The ignored directory everything below lives in. */
  directory: string
  archive: string
  derivedData: string
  exportDirectory: string
  exportOptions: string
  /** The signed IPA, kept until the build is in testers' hands. */
  ipa: string
  /** Written once Apple accepts the upload, so a resumed delivery does not send the build twice. */
  receipt: string
  log: string
}

/** Where a release's build products go: beside the Xcode project, under its ignored build directory, named for the tag. */
export function iosReleaseArtifacts(projectDirectory: string, tag: string): IosReleaseArtifacts {
  if (!/^v\d+\.\d+\.\d+-build\.\d+$/.test(tag))
    throw new Error(`${tag} is not an iOS build tag (v<version>-build.<n>)`)

  const directory = join(resolve(projectDirectory), 'build', 'release')
  return {
    directory,
    archive: join(directory, `${tag}.xcarchive`),
    // Shared between releases: Xcode reuses what did not change.
    derivedData: join(directory, 'DerivedData'),
    exportDirectory: join(directory, `${tag}-export`),
    exportOptions: join(directory, `${tag}-ExportOptions.plist`),
    ipa: join(directory, `${tag}.ipa`),
    receipt: join(directory, `${tag}.uploaded.json`),
    log: join(directory, `${tag}.log`),
  }
}

export interface CommandResult {
  code: number
  /** stdout then stderr. */
  output: string
}

export type CommandRunner = (argv: readonly string[], options?: { cwd?: string, env?: Record<string, string | undefined> }) => Promise<CommandResult>

/** Run a program to completion, collecting what it printed. Never a shell. */
export const runCommand: CommandRunner = async (argv, options = {}) => {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, output: stdout + stderr }
}

export interface KeyFile {
  path: string
  keyId: string
  issuerId: string
}

/**
 * Run `work` with the API key as a file, which is how xcodebuild and altool
 * take it. A key that already is a file is used where it lies. One given only
 * as contents is written to a private temporary file that is gone again when
 * `work` settles, whichever way it settles.
 */
export async function withKeyFile<T>(credentials: AppStoreConnectCredentials, work: (key: KeyFile) => Promise<T>, env: Record<string, string | undefined> = process.env): Promise<T> {
  if (!/^[A-Za-z0-9]+$/.test(credentials.keyId))
    throw new Error('APP_STORE_CONNECT_KEY_ID is not an App Store Connect key id')

  const existing = appStoreConnectKeyPath(env)
  if (existing)
    return work({ path: resolve(existing), keyId: credentials.keyId, issuerId: credentials.issuerId })
  // mkdtemp makes the directory 0700; the file is 0600 inside it.
  const directory = mkdtempSync(join(tmpdir(), 'stacks-app-store-connect-'))
  const path = join(directory, `AuthKey_${credentials.keyId}.p8`)

  try {
    writeFileSync(path, `${credentials.privateKey.trim()}\n`, { mode: 0o600, flag: 'wx' })
    return await work({ path, keyId: credentials.keyId, issuerId: credentials.issuerId })
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** xcodebuild's arguments for signing in as the API key instead of an Xcode account. */
export function authenticationArguments(key: KeyFile): string[] {
  return ['-allowProvisioningUpdates', '-authenticationKeyPath', key.path, '-authenticationKeyID', key.keyId, '-authenticationKeyIssuerID', key.issuerId]
}

export interface ArchiveOptions {
  project: string
  scheme: string
  archive: string
  derivedData: string
  teamId: string
  key: KeyFile
}

/** `xcodebuild archive` of the Release configuration for any iPhone, signed automatically for the team. */
export function archiveArguments(options: ArchiveOptions): string[] {
  return [
    'xcodebuild', 'archive',
    '-project', options.project,
    '-scheme', options.scheme,
    '-configuration', 'Release',
    '-destination', 'generic/platform=iOS',
    '-archivePath', options.archive,
    '-derivedDataPath', options.derivedData,
    ...authenticationArguments(options.key),
    `DEVELOPMENT_TEAM=${options.teamId}`,
    'CODE_SIGN_STYLE=Automatic',
  ]
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export interface ExportSigning {
  teamId: string
  /** SHA-1 of the Apple Distribution identity in the keychain. */
  certificateSha1: string
  /** Bundle id to the name of the App Store profile that signs it. */
  profiles: Record<string, string>
}

/**
 * The export options for an App Store Connect IPA signed with the given
 * certificate and profiles. Xcode leaves the version and build number alone
 * (the release allocated them), and the build stays usable for external
 * testing and the App Store, not internal testing only.
 */
export function exportOptionsPlist(signing: ExportSigning): string {
  const profiles = Object.entries(signing.profiles)
    .map(([bundleId, name]) => `    <key>${xml(bundleId)}</key><string>${xml(name)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>signingStyle</key><string>manual</string>
  <key>teamID</key><string>${xml(signing.teamId)}</string>
  <key>signingCertificate</key><string>${xml(signing.certificateSha1)}</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
  <key>provisioningProfiles</key>
  <dict>
${profiles}
  </dict>
</dict>
</plist>
`
}

export function exportArguments(options: { archive: string, exportDirectory: string, exportOptions: string }): string[] {
  return ['xcodebuild', '-exportArchive', '-archivePath', options.archive, '-exportPath', options.exportDirectory, '-exportOptionsPlist', options.exportOptions]
}

/** altool's arguments for sending (or, with `validate`, only checking) an IPA with the API key. */
export function uploadArguments(options: { ipa: string, key: KeyFile, validate?: boolean }): string[] {
  return ['xcrun', 'altool', options.validate ? '--validate-app' : '--upload-package', options.ipa, '--api-key', options.key.keyId, '--api-issuer', options.key.issuerId, '--p8-file-path', options.key.path, '--output-format', 'json']
}

export interface SigningIdentity {
  sha1: string
  name: string
}

/** The code signing identities `security find-identity -v -p codesigning` lists. */
export function parseSigningIdentities(output: string): SigningIdentity[] {
  const identities: SigningIdentity[] = []

  for (const line of output.split('\n')) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"\s*$/i.exec(line)
    if (match)
      identities.push({ sha1: match[1]!.toUpperCase(), name: match[2]! })
  }

  return identities
}

/** Of those, the App Store distribution identities of one team. */
export function distributionIdentities(identities: readonly SigningIdentity[], teamId: string): SigningIdentity[] {
  return identities.filter(identity => /^(?:Apple|iPhone) Distribution: /.test(identity.name) && identity.name.endsWith(`(${teamId})`))
}

/**
 * Every bundle in an archive that carries its own signature and so needs its
 * own profile: the app, then its extensions, watch app and app clips, however
 * deep they nest.
 */
export function archiveBundles(archive: string, list: (directory: string) => string[] = directory => existsSync(directory) ? readdirSync(directory) : []): string[] {
  const applications = join(archive, 'Products', 'Applications')
  const apps = list(applications).filter(name => name.endsWith('.app')).sort()
  if (apps.length !== 1)
    throw new Error(`${archive} holds ${apps.length} apps; a release archive holds exactly one`)

  const bundles: string[] = []
  const visit = (bundle: string) => {
    bundles.push(bundle)

    for (const folder of ['PlugIns', 'Extensions', 'Watch', 'AppClips']) {
      for (const name of list(join(bundle, folder)).sort()) {
        if (name.endsWith('.app') || name.endsWith('.appex'))
          visit(join(bundle, folder, name))
      }
    }
  }
  visit(join(applications, apps[0]!))
  return bundles
}

/** Last lines that say what went wrong, for an error a person reads. */
export function failureSummary(output: string, limit = 12): string {
  const lines = output.split('\n').map(line => line.trim()).filter(Boolean)
  const errors = [...new Set(lines.filter(line => /\berror\b[: ]|\*\* [A-Z ]+ FAILED \*\*|"product-errors"|ERROR ITMS/i.test(line)))]
  return (errors.length ? errors : lines).slice(-limit).join('\n')
}

async function plistValue(run: CommandRunner, plist: string, key: string): Promise<string> {
  const result = await run(['plutil', '-extract', key, 'raw', '-o', '-', plist])
  if (result.code !== 0)
    throw new Error(`Could not read ${key} from ${plist}: ${result.output.trim()}`)

  return result.output.trim()
}

/** Where Xcode looks for provisioning profiles: its own directory since Xcode 16, and the one before it. */
export function profileDirectories(home: string = process.env.HOME || homedir()): string[] {
  return [
    join(home, 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles'),
    join(home, 'Library', 'MobileDevice', 'Provisioning Profiles'),
  ]
}

function installProfile(profile: ProvisioningProfile, directories: readonly string[]): void {
  if (!/^[0-9a-f-]{36}$/i.test(profile.uuid))
    throw new Error(`App Store Connect returned an unexpected profile id for ${profile.bundleId}`)

  for (const directory of directories) {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `${profile.uuid}.mobileprovision`), Buffer.from(profile.content, 'base64'), { mode: 0o600 })
  }
}

export interface BuildIpaOptions {
  /** The generated Xcode project's directory (storage/framework/mobile/ios). */
  projectDirectory: string
  tag: string
  version: string
  build: number
  teamId: string
  credentials: AppStoreConnectCredentials
  api: Pick<AppStoreConnect, 'distributionCertificate' | 'appStoreProfile'>
  run?: CommandRunner
  env?: Record<string, string | undefined>
  /** Where installed profiles go; the user's own directories unless a test says otherwise. */
  profileDirectories?: readonly string[]
  onStep?: (message: string) => void
}

/** The single Xcode project in a directory, and the scheme Craft shares for it. */
export function xcodeProject(projectDirectory: string, list: (directory: string) => string[] = readdirSync): { project: string, scheme: string } {
  const projects = list(projectDirectory).filter(name => name.endsWith('.xcodeproj')).sort()
  if (projects.length !== 1)
    throw new Error(`${projectDirectory} holds ${projects.length} Xcode projects; build:ios generates exactly one`)

  return { project: join(projectDirectory, projects[0]!), scheme: basename(projects[0]!, '.xcodeproj') }
}

/**
 * Archive the generated project and export a signed App Store Connect IPA.
 * Entirely local: nothing is uploaded, tagged or pushed here. Returns the
 * IPA's path, with the archive beside it until `removeBuildProducts`.
 */
export async function buildIpa(options: BuildIpaOptions): Promise<IosReleaseArtifacts> {
  const run = options.run ?? runCommand
  const step = options.onStep ?? (() => {})
  const artifacts = iosReleaseArtifacts(options.projectDirectory, options.tag)
  const { project, scheme } = xcodeProject(resolve(options.projectDirectory))
  mkdirSync(artifacts.directory, { recursive: true })
  // Build products never belong in a commit, whatever the app's own ignores say.
  writeFileSync(join(artifacts.directory, '.gitignore'), '*\n')
  for (const stale of [artifacts.archive, artifacts.exportDirectory, artifacts.exportOptions, artifacts.ipa, artifacts.receipt])
    rmSync(stale, { recursive: true, force: true })

  step(`Archiving ${scheme} ${options.version} (${options.build}) for team ${options.teamId}`)
  let log = ''
  const archived = await withKeyFile(options.credentials, key => run(archiveArguments({ project, scheme, archive: artifacts.archive, derivedData: artifacts.derivedData, teamId: options.teamId, key })), options.env)
  log += archived.output
  writeFileSync(artifacts.log, log)
  if (archived.code !== 0 || !existsSync(artifacts.archive))
    throw new Error(`xcodebuild archive failed (the full log is ${artifacts.log}):\n${failureSummary(archived.output)}`)

  // The artifact itself, whatever the config said: a build under another
  // number would be rejected, or accepted as a build nobody tagged.
  const bundles = archiveBundles(artifacts.archive)
  const app = bundles[0]!
  const [archivedVersion, archivedBuild] = [await plistValue(run, join(app, 'Info.plist'), 'CFBundleShortVersionString'), await plistValue(run, join(app, 'Info.plist'), 'CFBundleVersion')]
  if (archivedVersion !== options.version || archivedBuild !== String(options.build))
    throw new Error(`The archive is ${archivedVersion} (${archivedBuild}), not ${options.version} (${options.build}): the generated project did not take the release's build number`)

  const identities = distributionIdentities(parseSigningIdentities((await run(['security', 'find-identity', '-v', '-p', 'codesigning'])).output), options.teamId)
  const certificate = identities.length ? await options.api.distributionCertificate(identities.map(identity => identity.sha1)) : null
  if (!certificate)
    throw new Error(`This keychain has no Apple Distribution certificate for team ${options.teamId} that App Store Connect still lists. Create one in Xcode (Settings, Accounts, Manage Certificates, Apple Distribution) or import the team's, then release again.`)

  const profiles: Record<string, string> = {}
  // The app comes first, and every other bundle in the archive is one of its extensions.
  const appBundleId = await plistValue(run, join(app, 'Info.plist'), 'CFBundleIdentifier')

  for (const bundle of bundles) {
    const bundleId = bundle === app ? appBundleId : await plistValue(run, join(bundle, 'Info.plist'), 'CFBundleIdentifier')
    const profile = await options.api.appStoreProfile(bundleId, certificate.id, bundle === app ? {} : { extensionOf: appBundleId })
    if (profile.registeredBundleId)
      step(`Registered the bundle id ${bundleId} with Apple, a new extension of ${appBundleId}`)
    installProfile(profile, options.profileDirectories ?? profileDirectories(options.env?.HOME))
    profiles[bundleId] = profile.name
    step(`${profile.created ? 'Created' : 'Using'} the App Store profile ${JSON.stringify(profile.name)} for ${bundleId}`)
  }

  writeFileSync(artifacts.exportOptions, exportOptionsPlist({ teamId: options.teamId, certificateSha1: certificate.sha1, profiles }))
  step('Exporting the App Store Connect IPA')
  const exported = await run(exportArguments(artifacts))
  log += `\n${exported.output}`
  writeFileSync(artifacts.log, log)
  const produced = existsSync(artifacts.exportDirectory) ? readdirSync(artifacts.exportDirectory).filter(name => name.endsWith('.ipa')) : []
  if (exported.code !== 0 || produced.length !== 1)
    throw new Error(`xcodebuild -exportArchive failed (the full log is ${artifacts.log}):\n${failureSummary(exported.output)}`)

  renameSync(join(artifacts.exportDirectory, produced[0]!), artifacts.ipa)
  rmSync(artifacts.exportDirectory, { recursive: true, force: true })
  rmSync(artifacts.exportOptions, { force: true })
  return artifacts
}

export interface UploadIpaOptions {
  ipa: string
  credentials: AppStoreConnectCredentials
  run?: CommandRunner
  env?: Record<string, string | undefined>
  /** Ask Apple to check the IPA without accepting it as a build. */
  validate?: boolean
}

/** Send the IPA to App Store Connect. Resolves once Apple has accepted the upload; processing follows. */
export async function uploadIpa(options: UploadIpaOptions): Promise<void> {
  if (!existsSync(options.ipa))
    throw new Error(`${options.ipa} does not exist`)

  const run = options.run ?? runCommand
  const result = await withKeyFile(options.credentials, key => run(uploadArguments({ ipa: options.ipa, key, validate: options.validate })), options.env)
  // altool has reported failures with a zero exit status before.
  if (result.code !== 0 || /"product-errors"/.test(result.output))
    throw new Error(`App Store Connect ${options.validate ? 'did not validate' : 'refused'} ${basename(options.ipa)}:\n${failureSummary(result.output)}`)
}

/** After an accepted upload: the archive and DerivedData go, the IPA stays until delivery is confirmed. */
export function removeBuildProducts(artifacts: IosReleaseArtifacts): void {
  for (const path of [artifacts.archive, artifacts.derivedData, artifacts.exportDirectory, artifacts.exportOptions])
    rmSync(path, { recursive: true, force: true })
}

/** After testers have the build: nothing of the release is left on disk but its log. */
export function removeIpa(artifacts: IosReleaseArtifacts): void {
  rmSync(artifacts.ipa, { force: true })
}
