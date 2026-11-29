import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandRunner } from '../src/ios-upload'
import { archiveArguments, archiveBundles, authenticationArguments, buildIpa, distributionIdentities, exportOptionsPlist, failureSummary, iosReleaseArtifacts, missingForUpload, parseSigningIdentities, removeBuildProducts, removeIpa, testFlightDelivery, uploadArguments, uploadIpa, withKeyFile, xcodeProject } from '../src/ios-upload'

const credentials = { keyId: 'ABC123', issuerId: 'issuer-uuid', privateKey: '-----BEGIN PRIVATE KEY-----\nMIG\n-----END PRIVATE KEY-----' }
const key = { path: '/keys/AuthKey_ABC123.p8', keyId: 'ABC123', issuerId: 'issuer-uuid' }
const TEAM = 'TEAM123456'
const SHA = 'A'.repeat(40)

describe('ios.testFlightDelivery', () => {
  it('is Xcode Cloud unless the app says it uploads its own builds', () => {
    expect(testFlightDelivery(undefined)).toBe('xcode-cloud')
    expect(testFlightDelivery('xcode-cloud')).toBe('xcode-cloud')
    expect(testFlightDelivery('upload')).toBe('upload')
    expect(() => testFlightDelivery('fastlane')).toThrow(`'xcode-cloud' or 'upload'`)
  })

  it('names everything an upload cannot start without, before anything is built', () => {
    expect(missingForUpload({ platform: 'darwin', xcode: true, teamId: TEAM, credentials })).toEqual([])
    const linux = missingForUpload({ platform: 'linux', xcode: false, teamId: undefined, credentials: null })
    expect(linux).toHaveLength(3)
    expect(linux[0]).toContain('a Mac')
    expect(linux[1]).toContain('ios.teamId')
    expect(linux[2]).toContain('APP_STORE_CONNECT_KEY_ID')
    expect(missingForUpload({ platform: 'darwin', xcode: false, teamId: TEAM, credentials })[0]).toContain('xcode-select')
    expect(missingForUpload({ platform: 'darwin', xcode: true, teamId: 'my team', credentials })[0]).toContain('not a ten-character Apple team id')
  })
})

describe('the commands an upload delivery runs', () => {
  it('keeps a release\'s build products beside the project, named for its tag', () => {
    const artifacts = iosReleaseArtifacts('/app/storage/framework/mobile/ios', 'v1.0.0-build.2')
    expect(artifacts).toEqual({
      directory: '/app/storage/framework/mobile/ios/build/release',
      archive: '/app/storage/framework/mobile/ios/build/release/v1.0.0-build.2.xcarchive',
      derivedData: '/app/storage/framework/mobile/ios/build/release/DerivedData',
      exportDirectory: '/app/storage/framework/mobile/ios/build/release/v1.0.0-build.2-export',
      exportOptions: '/app/storage/framework/mobile/ios/build/release/v1.0.0-build.2-ExportOptions.plist',
      ipa: '/app/storage/framework/mobile/ios/build/release/v1.0.0-build.2.ipa',
      receipt: '/app/storage/framework/mobile/ios/build/release/v1.0.0-build.2.uploaded.json',
      log: '/app/storage/framework/mobile/ios/build/release/v1.0.0-build.2.log',
    })
    // A tag is a file name here: nothing but a build tag is one.
    expect(() => iosReleaseArtifacts('/app', '../../etc')).toThrow('not an iOS build tag')
  })

  it('archives Release for any iPhone, signed in as the API key', () => {
    expect(authenticationArguments(key)).toEqual(['-allowProvisioningUpdates', '-authenticationKeyPath', '/keys/AuthKey_ABC123.p8', '-authenticationKeyID', 'ABC123', '-authenticationKeyIssuerID', 'issuer-uuid'])
    expect(archiveArguments({ project: '/p/App.xcodeproj', scheme: 'App', archive: '/p/a.xcarchive', derivedData: '/p/dd', teamId: TEAM, key })).toEqual([
      'xcodebuild', 'archive', '-project', '/p/App.xcodeproj', '-scheme', 'App', '-configuration', 'Release', '-destination', 'generic/platform=iOS',
      '-archivePath', '/p/a.xcarchive', '-derivedDataPath', '/p/dd',
      '-allowProvisioningUpdates', '-authenticationKeyPath', '/keys/AuthKey_ABC123.p8', '-authenticationKeyID', 'ABC123', '-authenticationKeyIssuerID', 'issuer-uuid',
      `DEVELOPMENT_TEAM=${TEAM}`, 'CODE_SIGN_STYLE=Automatic',
    ])
  })

  it('exports for App Store Connect with the keychain\'s certificate and one profile per bundle, the version left alone', () => {
    const plist = exportOptionsPlist({ teamId: TEAM, certificateSha1: SHA, profiles: { 'org.example.app': 'Stacks App Store org.example.app', 'org.example.app.liveactivity': 'A <b> & c' } })
    expect(plist).toContain('<key>method</key><string>app-store-connect</string>')
    expect(plist).toContain('<key>destination</key><string>export</string>')
    expect(plist).toContain('<key>signingStyle</key><string>manual</string>')
    expect(plist).toContain(`<key>teamID</key><string>${TEAM}</string>`)
    expect(plist).toContain(`<key>signingCertificate</key><string>${SHA}</string>`)
    expect(plist).toContain('<key>manageAppVersionAndBuildNumber</key><false/>')
    expect(plist).toContain('<key>org.example.app</key><string>Stacks App Store org.example.app</string>')
    expect(plist).toContain('<key>org.example.app.liveactivity</key><string>A &lt;b&gt; &amp; c</string>')
    // A build limited to internal testing could never go to external testers or the App Store.
    expect(plist).not.toContain('testFlightInternalTestingOnly')
  })

  it('uploads, or only validates, with altool and the key file', () => {
    expect(uploadArguments({ ipa: '/p/app.ipa', key })).toEqual(['xcrun', 'altool', '--upload-package', '/p/app.ipa', '--api-key', 'ABC123', '--api-issuer', 'issuer-uuid', '--p8-file-path', '/keys/AuthKey_ABC123.p8', '--output-format', 'json'])
    expect(uploadArguments({ ipa: '/p/app.ipa', key, validate: true })[2]).toBe('--validate-app')
  })

  it('reads the keychain\'s identities and keeps the team\'s distribution ones', () => {
    const identities = parseSigningIdentities(`  1) ${'B'.repeat(40)} "Apple Development: Dev Person (ABCDE12345)"
  2) ${'c'.repeat(40)} "Developer ID Application: Example (${TEAM})"
  3) ${SHA} "Apple Distribution: Example (${TEAM})"
  4) ${'D'.repeat(40)} "Apple Distribution: Another Team (OTHER12345)"
     4 valid identities found`)
    expect(identities).toHaveLength(4)
    expect(identities[1]!.sha1).toBe('C'.repeat(40))
    expect(distributionIdentities(identities, TEAM)).toEqual([{ sha1: SHA, name: `Apple Distribution: Example (${TEAM})` }])
  })

  it('finds every signed bundle in an archive: the app, then what nests in it', () => {
    const tree: Record<string, string[]> = {
      '/a/Products/Applications': ['Example.app'],
      '/a/Products/Applications/Example.app/PlugIns': ['ExampleLiveActivity.appex', 'Notes.txt', 'CraftNotificationService.appex'],
      '/a/Products/Applications/Example.app/Watch': ['ExampleWatch.app'],
      '/a/Products/Applications/Example.app/Watch/ExampleWatch.app/PlugIns': ['ExampleWatchExtension.appex'],
    }
    expect(archiveBundles('/a', directory => tree[directory] ?? [])).toEqual([
      '/a/Products/Applications/Example.app',
      '/a/Products/Applications/Example.app/PlugIns/CraftNotificationService.appex',
      '/a/Products/Applications/Example.app/PlugIns/ExampleLiveActivity.appex',
      '/a/Products/Applications/Example.app/Watch/ExampleWatch.app',
      '/a/Products/Applications/Example.app/Watch/ExampleWatch.app/PlugIns/ExampleWatchExtension.appex',
    ])
    expect(() => archiveBundles('/empty', () => [])).toThrow('exactly one')
  })

  it('names the one generated project and its scheme', () => {
    expect(xcodeProject('/p', () => ['Info.plist', 'Tipami.xcodeproj', 'Sources'])).toEqual({ project: '/p/Tipami.xcodeproj', scheme: 'Tipami' })
    expect(() => xcodeProject('/p', () => ['A.xcodeproj', 'B.xcodeproj'])).toThrow('exactly one')
  })

  it('keeps the lines that say what failed', () => {
    const summary = failureSummary('CompileSwift normal arm64\nnote: something\nerror: exportArchive Cloud signing permission error\nerror: exportArchive No profiles for \'org.example.app\' were found\n** EXPORT FAILED **\n')
    expect(summary).toBe('error: exportArchive Cloud signing permission error\nerror: exportArchive No profiles for \'org.example.app\' were found\n** EXPORT FAILED **')
    expect(failureSummary('one\ntwo\n')).toBe('one\ntwo')
  })
})

describe('the API key as a file', () => {
  it('uses a key file where it lies', async () => {
    const home = mkdtempSync(join(tmpdir(), 'key-home-'))
    mkdirSync(join(home, '.appstoreconnect', 'private_keys'), { recursive: true })
    const file = join(home, '.appstoreconnect', 'private_keys', 'AuthKey_ABC123.p8')
    writeFileSync(file, credentials.privateKey)
    const seen = await withKeyFile(credentials, async found => found, { HOME: home, APP_STORE_CONNECT_KEY_ID: 'ABC123' })
    expect(seen).toEqual({ path: file, keyId: 'ABC123', issuerId: 'issuer-uuid' })
    expect(existsSync(file)).toBe(true)
  })

  it('writes a key given as contents to a private file that is gone afterwards, success or not', async () => {
    const env = { HOME: mkdtempSync(join(tmpdir(), 'key-none-')), APP_STORE_CONNECT_KEY_ID: 'ABC123', APP_STORE_CONNECT_PRIVATE_KEY: credentials.privateKey }
    let path = ''
    await withKeyFile(credentials, async (found) => {
      path = found.path
      expect(found.path.endsWith('/AuthKey_ABC123.p8')).toBe(true)
      expect(readFileSync(found.path, 'utf8').trim()).toBe(credentials.privateKey)
      expect(statSync(found.path).mode & 0o777).toBe(0o600)
    }, env)
    expect(existsSync(path)).toBe(false)
    await expect(withKeyFile(credentials, async (found) => { path = found.path; throw new Error('xcodebuild failed') }, env)).rejects.toThrow('xcodebuild failed')
    expect(existsSync(path)).toBe(false)
    await expect(withKeyFile({ ...credentials, keyId: '../escape' }, async () => {}, env)).rejects.toThrow('key id')
  })
})

/** A generated project directory and a runner that plays Xcode: archive, plutil, security, export. */
function fakeMac(options: { archiveBuild?: string, archiveCode?: number, exportCode?: number, identities?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ios-release-'))
  const projectDirectory = join(root, 'storage/framework/mobile/ios')
  mkdirSync(join(projectDirectory, 'Example.xcodeproj'), { recursive: true })
  const home = join(root, 'home')
  const profileDirectories = [join(home, 'xcode-profiles'), join(home, 'legacy-profiles')]
  const calls: string[][] = []
  const identifiers: Record<string, string> = { 'Example.app': 'org.example.app', 'ExampleLiveActivity.appex': 'org.example.app.liveactivity' }
  const run: CommandRunner = async (argv) => {
    calls.push([...argv])
    if (argv[0] === 'xcodebuild' && argv[1] === 'archive') {
      if (options.archiveCode) return { code: options.archiveCode, output: 'error: No signing certificate "iOS Development" found\n** ARCHIVE FAILED **\n' }
      const app = join(argv[argv.indexOf('-archivePath') + 1]!, 'Products/Applications/Example.app')
      mkdirSync(join(app, 'PlugIns/ExampleLiveActivity.appex'), { recursive: true })
      return { code: 0, output: '** ARCHIVE SUCCEEDED **\n' }
    }
    if (argv[0] === 'plutil') {
      const [, , keyName, , , , plist] = argv
      if (keyName === 'CFBundleShortVersionString') return { code: 0, output: '1.0.0\n' }
      if (keyName === 'CFBundleVersion') return { code: 0, output: `${options.archiveBuild ?? '2'}\n` }
      return { code: 0, output: `${identifiers[plist!.split('/').at(-2)!]}\n` }
    }
    if (argv[0] === 'security') return { code: 0, output: options.identities ?? `  1) ${SHA} "Apple Distribution: Example (${TEAM})"\n` }
    if (argv[0] === 'xcodebuild' && argv[1] === '-exportArchive') {
      if (options.exportCode) return { code: options.exportCode, output: 'error: exportArchive No profiles for \'org.example.app\' were found\n** EXPORT FAILED **\n' }
      const directory = argv[argv.indexOf('-exportPath') + 1]!
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'Example.ipa'), 'ipa')
      return { code: 0, output: '** EXPORT SUCCEEDED **\n' }
    }
    return { code: 1, output: `unexpected ${argv.join(' ')}` }
  }
  const asked: string[] = []
  const api = {
    distributionCertificate: async (sha1: readonly string[]) => sha1.includes(SHA) ? { id: 'c-ours', sha1: SHA, name: 'Apple Distribution: Example' } : null,
    appStoreProfile: async (bundleId: string, certificateId: string) => {
      asked.push(`${bundleId}:${certificateId}`)
      return { id: `p-${bundleId}`, name: `Stacks App Store ${bundleId}`, uuid: bundleId.endsWith('liveactivity') ? '22222222-2222-2222-2222-222222222222' : '11111111-1111-1111-1111-111111111111', content: Buffer.from(`profile for ${bundleId}`).toString('base64'), bundleId, created: bundleId.endsWith('liveactivity') }
    },
  }
  const env = { HOME: home, APP_STORE_CONNECT_KEY_ID: 'ABC123', APP_STORE_CONNECT_PRIVATE_KEY: credentials.privateKey }
  const build = (extra: Record<string, unknown> = {}) => buildIpa({ projectDirectory, tag: 'v1.0.0-build.2', version: '1.0.0', build: 2, teamId: TEAM, credentials, api, run, env, profileDirectories, ...extra })
  return { projectDirectory, profileDirectories, calls, asked, build, run, env }
}

describe('archiving and exporting a release', () => {
  it('archives, provisions every bundle through the API and leaves one signed IPA', async () => {
    const mac = fakeMac()
    const steps: string[] = []
    const artifacts = await mac.build({ onStep: (message: string) => steps.push(message) })
    expect(readFileSync(artifacts.ipa, 'utf8')).toBe('ipa')
    // The app and its extension each got their own profile, for the certificate in the keychain.
    expect(mac.asked).toEqual(['org.example.app:c-ours', 'org.example.app.liveactivity:c-ours'])
    for (const directory of mac.profileDirectories) {
      expect(readdirSync(directory).sort()).toEqual(['11111111-1111-1111-1111-111111111111.mobileprovision', '22222222-2222-2222-2222-222222222222.mobileprovision'])
      expect(readFileSync(join(directory, '11111111-1111-1111-1111-111111111111.mobileprovision'), 'utf8')).toBe('profile for org.example.app')
    }
    // Build products are never committed, whatever the app ignores.
    expect(readFileSync(join(artifacts.directory, '.gitignore'), 'utf8')).toBe('*\n')
    // The archive stays for the upload; the export scratch is gone.
    expect(existsSync(artifacts.archive)).toBe(true)
    expect(existsSync(artifacts.exportDirectory)).toBe(false)
    expect(existsSync(artifacts.exportOptions)).toBe(false)
    const archive = mac.calls.find(argv => argv[1] === 'archive')!
    expect(archive).toContain(`DEVELOPMENT_TEAM=${TEAM}`)
    expect(archive).toContain('-allowProvisioningUpdates')
    // The key given as contents was a file only while xcodebuild ran.
    expect(existsSync(archive[archive.indexOf('-authenticationKeyPath') + 1]!)).toBe(false)
    expect(steps).toEqual([
      `Archiving Example 1.0.0 (2) for team ${TEAM}`,
      'Using the App Store profile "Stacks App Store org.example.app" for org.example.app',
      'Created the App Store profile "Stacks App Store org.example.app.liveactivity" for org.example.app.liveactivity',
      'Exporting the App Store Connect IPA',
    ])
    removeBuildProducts(artifacts)
    expect(existsSync(artifacts.archive)).toBe(false)
    expect(existsSync(artifacts.ipa)).toBe(true)
    removeIpa(artifacts)
    expect(existsSync(artifacts.ipa)).toBe(false)
  })

  it('stops on an archive that is not the build the release numbered', async () => {
    const mac = fakeMac({ archiveBuild: '1' })
    await expect(mac.build()).rejects.toThrow('The archive is 1.0.0 (1), not 1.0.0 (2)')
    expect(mac.calls.some(argv => argv[1] === '-exportArchive')).toBe(false)
  })

  it('says what xcodebuild said when the archive or the export fails, and where the log is', async () => {
    const failed = fakeMac({ archiveCode: 65 })
    await expect(failed.build()).rejects.toThrow('No signing certificate')
    const refused = fakeMac({ exportCode: 70 })
    const error = await refused.build().catch((reason: Error) => reason)
    expect((error as Error).message).toContain('xcodebuild -exportArchive failed')
    expect((error as Error).message).toContain('No profiles for')
    expect((error as Error).message).toContain('v1.0.0-build.2.log')
  })

  it('needs the team\'s distribution certificate in this keychain', async () => {
    const mac = fakeMac({ identities: '  1) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Apple Development: Dev Person (ABCDE12345)"\n' })
    await expect(mac.build()).rejects.toThrow(`no Apple Distribution certificate for team ${TEAM}`)
    expect(mac.asked).toEqual([])
  })
})

describe('uploading the IPA', () => {
  const ipa = join(mkdtempSync(join(tmpdir(), 'ipa-')), 'v1.0.0-build.2.ipa')
  writeFileSync(ipa, 'ipa')
  const env = { HOME: mkdtempSync(join(tmpdir(), 'upload-home-')), APP_STORE_CONNECT_KEY_ID: 'ABC123', APP_STORE_CONNECT_PRIVATE_KEY: credentials.privateKey }

  it('hands altool the IPA and the key', async () => {
    const calls: string[][] = []
    await uploadIpa({ ipa, credentials, env, run: async (argv) => { calls.push([...argv]); return { code: 0, output: '{"success-message":"No errors uploading archive"}' } } })
    expect(calls[0]!.slice(0, 4)).toEqual(['xcrun', 'altool', '--upload-package', ipa])
    expect(calls[0]).toContain('ABC123')
  })

  it('reports Apple\'s refusal, a zero exit status included', async () => {
    const refusal = '"product-errors" : [\n"detail" : "The bundle version must be higher than the previously uploaded version."\nERROR: [altool] Failed to upload package.'
    await expect(uploadIpa({ ipa, credentials, env, run: async () => ({ code: 0, output: refusal }) })).rejects.toThrow('refused v1.0.0-build.2.ipa')
    await expect(uploadIpa({ ipa, credentials, env, validate: true, run: async () => ({ code: 31, output: refusal }) })).rejects.toThrow('did not validate')
    await expect(uploadIpa({ ipa: `${ipa}.gone`, credentials, env, run: async () => ({ code: 0, output: '' }) })).rejects.toThrow('does not exist')
  })
})
