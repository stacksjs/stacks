import type { CommandRunner } from '../src/commands/desktop-apple'
import { describe, expect, it, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import {
  buildUniversalPayload,
  captureCommand,
  ensureBetaGroups,
  inviteTestFlightTesters,
  isMachO,
  nestedCodePaths,
  parseList,
  renderWebviewStoreEntitlements,
  launcherSliceCompileArgs,
  mergeUniversalBinary,
  parseDistributionIdentities,
  parseLipoArchs,
  renderAppEntitlements,
  renderFailure,
  renderAppleWorkflowCaller,
  renderHelperEntitlements,
  isAppleCategory,
  renderInfoPlist,
  resolveAppleDesktopConfig,
  signingPlan,
  storeRejectionFindings,
  unsupportedMacosTarget,
  validateAppleDesktopConfig,
  withApiKeyFile,
  withKeychainIdentities,
} from '../src/commands/desktop-apple'

const config = {
  appName: 'Postline & Co',
  bundleId: 'com.stacksjs.postline',
  teamId: 'ABCDEFGHIJ',
  version: '1.2.3',
  buildNumber: '42',
  minimumMacos: '13.0',
  category: 'public.app-category.productivity',
  appSigningIdentity: 'Mac App Distribution: Stacks (ABCDEFGHIJ)',
  installerSigningIdentity: 'Mac Installer Distribution: Stacks (ABCDEFGHIJ)',
  provisioningProfile: '/tmp/postline.provisionprofile',
  apiKeyId: 'KEY123',
  apiIssuerId: 'issuer-id',
  apiKeyPath: '/tmp/AuthKey_KEY123.p8',
}

describe('Mach-O deployment targets', () => {
  it('checks every architecture against the advertised macOS minimum', () => {
    expect(unsupportedMacosTarget('    minos 13.0\n    minos 27.0\n', '15.0')).toBe('27.0')
    expect(unsupportedMacosTarget('    minos 15.0\n    minos 13.0\n', '15.0')).toBeUndefined()
  })

  it('checks older load commands and compares version components numerically', () => {
    const legacy = '      cmd LC_VERSION_MIN_MACOSX\n  cmdsize 16\n  version 15.10\n      sdk 27.2\n'
    expect(unsupportedMacosTarget(legacy, '15.9')).toBe('15.10')
    expect(unsupportedMacosTarget(legacy, '15.10.0')).toBeUndefined()
  })
})

describe('Mac App Store desktop automation', () => {
  test('renders escaped bundle metadata', () => {
    const plist = renderInfoPlist(config)
    expect(plist).toContain('<string>Postline &amp; Co</string>')
    expect(plist).toContain('<string>com.stacksjs.postline</string>')
    expect(plist).toContain('<string>42</string>')
    expect(plist).toContain('<string>public.app-category.productivity</string>')
  })

  test('uses a parent sandbox and inherited helper sandbox', () => {
    const app = renderAppEntitlements(config)
    const helper = renderHelperEntitlements()
    expect(app).toContain('<key>com.apple.security.app-sandbox</key>')
    expect(app).toContain('<key>com.apple.security.network.client</key>')
    expect(app).toContain('<string>ABCDEFGHIJ.com.stacksjs.postline</string>')
    expect(helper).toContain('<key>com.apple.security.inherit</key>')
    expect(helper).not.toContain('<key>com.apple.security.network.client</key>')
  })

  /**
   * The boundaries docs/packages/desktop.md states for the Store path
   * (stacksjs/stacks#2059). If one of these starts failing, the page is wrong
   * too.
   */
  test('grants the Store bundle only what the desktop docs say it gets', () => {
    const plist = renderInfoPlist(config)
    expect(plist).not.toContain('CFBundleURLTypes')
    expect(plist).not.toContain('NSAppTransportSecurity')
    expect(plist).not.toContain('UsageDescription')

    const granted = (entitlements: string): string[] =>
      [...entitlements.matchAll(/<key>(com\.apple\.security\.[^<]+)<\/key>/g)].map(match => match[1]!)
    expect(granted(renderAppEntitlements(config))).toEqual(['com.apple.security.app-sandbox', 'com.apple.security.network.client'])
    expect(granted(renderHelperEntitlements())).toEqual(['com.apple.security.app-sandbox', 'com.apple.security.inherit'])
  })

  /**
   * The ordering invariant, which only fails on a runner with real signing
   * identities - and this repository has none yet (stacksjs/stacks#2062), so
   * nothing would have caught a reordering until whoever provisioned them hit
   * it months later.
   */
  test('signs the embedded runtime before the bundle that contains it', () => {
    const plan = signingPlan({
      identity: 'Apple Distribution: Example (TEAM123456)',
      appPath: '/build/apple/Example.app',
      helperPath: '/build/apple/Example.app/Contents/MacOS/craft-runtime',
      appEntitlements: '/build/apple/app.entitlements',
      helperEntitlements: '/build/apple/helper.entitlements',
    })

    // Signing the parent seals a hash of everything inside it, so signing the
    // helper afterwards invalidates the parent - `codesign --verify` then fails
    // naming a file nobody touched.
    expect(plan.map(args => args.at(-1))).toEqual([
      '/build/apple/Example.app/Contents/MacOS/craft-runtime',
      '/build/apple/Example.app',
    ])
  })

  test('gives the helper and the bundle their own entitlements', () => {
    // They cannot share one invocation: the helper needs
    // `com.apple.security.inherit` and the parent needs the real grants.
    const plan = signingPlan({
      identity: 'Apple Distribution: Example (TEAM123456)',
      appPath: '/build/apple/Example.app',
      helperPath: '/build/apple/Example.app/Contents/MacOS/craft-runtime',
      appEntitlements: '/build/apple/app.entitlements',
      helperEntitlements: '/build/apple/helper.entitlements',
    })

    const entitlements = plan.map(args => args[args.indexOf('--entitlements') + 1])
    expect(entitlements).toEqual(['/build/apple/helper.entitlements', '/build/apple/app.entitlements'])

    for (const args of plan) {
      expect(args[0]).toBe('codesign')
      expect(args).toContain('--timestamp')
      expect(args[args.indexOf('--sign') + 1]).toBe('Apple Distribution: Example (TEAM123456)')
    }
  })

  test('signs from a given keychain file without touching the search list', () => {
    const input = {
      identity: '3rd Party Mac Developer Application: Example (TEAM123456)',
      appPath: '/build/apple/Example.app',
      helperPath: '/build/apple/Example.app/Contents/MacOS/craft-runtime',
      appEntitlements: '/build/apple/app.entitlements',
      helperEntitlements: '/build/apple/helper.entitlements',
    }

    for (const args of signingPlan({ ...input, keychain: '/tmp/signing.keychain-db' })) {
      expect(args[args.indexOf('--keychain') + 1]).toBe('/tmp/signing.keychain-db')
      // codesign reads options before the target, so the order is part of the contract.
      expect(args.indexOf('--keychain')).toBeLessThan(args.indexOf('--sign'))
    }
    for (const args of signingPlan(input))
      expect(args).not.toContain('--keychain')
  })

  test('resolves the keychain from the option or APPLE_KEYCHAIN', () => {
    const previous = process.env.APPLE_KEYCHAIN
    try {
      process.env.APPLE_KEYCHAIN = '/tmp/from-env.keychain-db'
      expect(resolveAppleDesktopConfig().keychain).toBe('/tmp/from-env.keychain-db')
      expect(resolveAppleDesktopConfig({ keychain: '/tmp/from-option.keychain-db' }).keychain).toBe('/tmp/from-option.keychain-db')
      delete process.env.APPLE_KEYCHAIN
      expect(resolveAppleDesktopConfig().keychain).toBeUndefined()
    }
    finally {
      if (previous === undefined) delete process.env.APPLE_KEYCHAIN
      else process.env.APPLE_KEYCHAIN = previous
    }
  })

  test('generates a reusable workflow caller with validation on by default', () => {
    const workflow = renderAppleWorkflowCaller()
    expect(workflow).toContain('uses: stacksjs/stacks/.github/workflows/desktop-app-store.yml@main')
    expect(workflow).toContain('desktop-url: ${{ vars.DESKTOP_URL }}')
    expect(workflow).toContain('app-version: ${{ vars.APPLE_APP_VERSION }}')
    expect(workflow).toContain('release-tag: ${{ inputs.release-tag }}')
    expect(workflow).toContain('mirror-s3: ${{ inputs.mirror-s3 }}')
    expect(workflow).toContain('s3-bucket: ${{ vars.RELEASE_S3_BUCKET }}')
    expect(workflow).toContain('validate-only:')
    expect(workflow).toContain('secrets: inherit')
    expect(workflow).toContain("universal: ${{ vars.APPLE_UNIVERSAL == 'true' }}")
  })

  test('reports malformed and missing release inputs before packaging', () => {
    const errors = validateAppleDesktopConfig({
      ...config,
      bundleId: 'not a bundle id',
      teamId: 'short',
      version: 'version-one',
      buildNumber: 'build 1',
      provisioningProfile: '',
      apiKeyPath: '',
    })
    expect(errors).toContain('APPLE_BUNDLE_ID must be a reverse-DNS bundle identifier')
    expect(errors).toContain('APPLE_TEAM_ID must be the 10-character Apple Developer team ID')
    expect(errors).toContain('The marketing version must contain one to three numeric components')
    expect(errors).toContain('The build number must contain only letters, numbers, periods, and hyphens')
    expect(errors).toContain('APPLE_PROVISIONING_PROFILE must point to an existing .provisionprofile file')
    expect(errors).toContain('APP_STORE_CONNECT_API_KEY_PATH must point to an existing .p8 file, or APP_STORE_CONNECT_API_KEY hold its text')
  })
})

describe('the App Store Connect key as an env value', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49\n-----END PRIVATE KEY-----'
  const withKey = (value: string | undefined, run: () => void): void => {
    const before = process.env.APP_STORE_CONNECT_API_KEY
    if (value === undefined) delete process.env.APP_STORE_CONNECT_API_KEY
    else process.env.APP_STORE_CONNECT_API_KEY = value
    try { run() }
    finally {
      if (before === undefined) delete process.env.APP_STORE_CONNECT_API_KEY
      else process.env.APP_STORE_CONNECT_API_KEY = before
    }
  }

  test('is written as a private AuthKey_<id>.p8, which is the name altool looks for', () => {
    withKey(pem, () => {
      const resolved = withApiKeyFile({ ...config, apiKeyPath: '' })
      expect(resolved.apiKeyPath.endsWith('/AuthKey_KEY123.p8')).toBe(true)
      expect(readFileSync(resolved.apiKeyPath, 'utf8')).toBe(`${pem}\n`)
      expect(statSync(resolved.apiKeyPath).mode & 0o777).toBe(0o600)
      rmSync(join(resolved.apiKeyPath, '..'), { recursive: true, force: true })
    })
  })

  test('accepts the literal \\n a dotenv file leaves in a one-line value', () => {
    withKey(pem.replaceAll('\n', '\\n'), () => {
      const resolved = withApiKeyFile({ ...config, apiKeyPath: '' })
      expect(readFileSync(resolved.apiKeyPath, 'utf8')).toBe(`${pem}\n`)
      rmSync(join(resolved.apiKeyPath, '..'), { recursive: true, force: true })
    })
  })

  test('leaves an explicit path alone, and writes nothing without a value', () => {
    withKey(pem, () => {
      expect(withApiKeyFile(config).apiKeyPath).toBe(config.apiKeyPath)
    })
    withKey(undefined, () => {
      const resolved = withApiKeyFile({ ...config, apiKeyPath: '' })
      expect(resolved.apiKeyPath).toBe('')
      expect(existsSync(resolved.apiKeyPath)).toBe(false)
    })
  })

  test('refuses a value that is not PEM text', () => {
    withKey('not a key', () => {
      expect(() => withApiKeyFile({ ...config, apiKeyPath: '' })).toThrow('PEM text')
    })
  })
})

/**
 * A failure prints its message once.
 *
 * `desktop:apple:doctor` exists to name what is missing, so what it prints is
 * its whole output contract, and that contract has been wrong in both
 * directions. First silent: `await log.error()` resolves on its own schedule
 * and `process.exit()` tore the process down first, so the command reported a
 * bare exit code 1 and no diagnosis. Then doubled: the fix arrived as
 * `process.stderr.write` *and* `console.error`, and both go to stderr, so
 * eleven missing credentials were listed and then listed again.
 *
 * Asserted on the rendered value and on the source, rather than by running the
 * command. An earlier version of this test spawned the CLI, which is not free:
 * it refuses to start outside a Stacks project, and inside one it writes - a
 * bare `bun cli.ts` in an empty directory creates `storage/`. A test that
 * mutates the tree every other package is then tested against is a bad trade
 * for observing one string.
 */
describe('desktop:apple:doctor output', () => {
  it('renders the message once, with a trailing newline', () => {
    expect(renderFailure(new Error('APPLE_TEAM_ID is required'))).toBe('APPLE_TEAM_ID is required\n')
    expect(renderFailure('plain string')).toBe('plain string\n')
  })

  it('keeps every line of a multi-line diagnosis', () => {
    // The doctor's real shape: one line per missing prerequisite, joined.
    const message = ['APPLE_BUNDLE_ID must be a reverse-DNS bundle identifier', 'APPLE_TEAM_ID is required'].join('\n')

    expect(renderFailure(new Error(message))).toBe(`${message}\n`)
  })

  /**
   * The invariant that actually broke, and it is a property of the source
   * rather than of any value: two writes to stderr print twice however
   * correctly each one renders. Source-scanned because `fail` ends in
   * `process.exit` and cannot be called in-process.
   */
  it('writes to stderr exactly once', () => {
    const source = readFileSync(resolve(import.meta.dir, '../src/commands/desktop-apple.ts'), 'utf-8')
    const body = source.slice(source.indexOf('function fail('), source.indexOf('export function desktopApple('))

    expect(body).toContain('process.exit(1)')
    expect(body.match(/process\.stderr\.write\(|console\.(?:error|warn|log)\(/g) ?? []).toHaveLength(1)
  })
})

/**
 * App Review answers hours or days later and names a rule rather than a file,
 * so every one of these is far cheaper to catch before the installer is built
 * (stacksjs/stacks#2199). A pure function of the paths, because this repository
 * cannot build a signed bundle at all until the platform identities exist
 * (#2062).
 */
describe('store rejection preflight', () => {
  /** The layout `packageApp` produces, which must pass cleanly. */
  const valid = [
    'Contents/Info.plist',
    'Contents/MacOS/stacks-desktop',
    'Contents/MacOS/craft-runtime',
    'Contents/MacOS/desktop.json',
    'Contents/embedded.provisionprofile',
    'Contents/Resources/AppIcon.icns',
    'Contents/_CodeSignature/CodeResources',
  ]

  it('passes the bundle the packager actually builds', () => {
    // Guards against the rules being so strict that the real output fails -
    // which is how a preflight gets disabled rather than fixed.
    expect(storeRejectionFindings(valid)).toEqual([])
  })

  it('requires the files that make it a bundle', () => {
    expect(storeRejectionFindings(['Contents/MacOS/stacks-desktop'])).toEqual([
      'missing required bundle file: Contents/Info.plist',
      'missing required bundle file: Contents/embedded.provisionprofile',
    ])
  })

  it('catches Finder debris, which rides along in any copied directory', () => {
    // `.DS_Store` is an automatic rejection and is invisible in a directory
    // listing, which is what makes it worth a rule rather than a habit.
    expect(storeRejectionFindings([...valid, 'Contents/Resources/.DS_Store']))
      .toContain('forbidden file in the bundle: Contents/Resources/.DS_Store')
    expect(storeRejectionFindings([...valid, 'Contents/Resources/._AppIcon.icns']))
      .toContain('forbidden file in the bundle: Contents/Resources/._AppIcon.icns')
  })

  it('catches nested code outside a location codesign seals', () => {
    expect(storeRejectionFindings([...valid, 'Contents/Resources/helper.dylib']))
      .toContain('nested code outside a signed location: Contents/Resources/helper.dylib')
    expect(storeRejectionFindings([...valid, 'Contents/Extra/Widget.app']))
      .toContain('nested code outside a signed location: Contents/Extra/Widget.app')
  })

  it('accepts nested code where Apple expects it', () => {
    for (const path of [
      'Contents/Frameworks/Sparkle.framework',
      'Contents/XPCServices/Updater.xpc',
      'Contents/PlugIns/Thing.app',
    ])
      expect(storeRejectionFindings([...valid, path])).toEqual([])
  })

  it('catches executable content filed as a resource', () => {
    expect(storeRejectionFindings([...valid, 'Contents/Resources/postinstall.sh']))
      .toContain('executable content under Resources: Contents/Resources/postinstall.sh')
  })
})

describe('isAppleCategory', () => {
  it('accepts the categories Apple issues, including game subcategories', () => {
    for (const category of [
      'public.app-category.productivity',
      'public.app-category.developer-tools',
      'public.app-category.action-games',
    ])
      expect(isAppleCategory(category)).toBeTrue()
  })

  it('rejects free text, which is the mistake that actually happens', () => {
    // A wrong category is not a build error - it reaches Info.plist and comes
    // back from App Store Connect after everything is built and signed.
    for (const category of ['Productivity', 'productivity', 'public.app-category.', 'public.app-category.Games', ''])
      expect(isAppleCategory(category)).toBeFalse()
  })

  /**
   * The shape, not a list. Apple's set changes and games carry their own
   * subcategories, so a hard-coded list would reject a legitimate value the day
   * Apple adds one - a worse failure than the one it prevents.
   */
  it('accepts a category it has never heard of, as long as it is shaped right', () => {
    expect(isAppleCategory('public.app-category.something-new')).toBeTrue()
  })
})

/**
 * A fake `lipo` and `bun build`: records every command and answers `-archs`
 * from a table, so the merge sequence can be asserted without a Mac.
 */
function fakeRunner(archs: Record<string, string>): { run: CommandRunner, calls: string[][] } {
  const calls: string[][] = []
  const run: CommandRunner = (args) => {
    calls.push(args)
    if (args[0] === 'lipo' && args[1] === '-archs') {
      const answer = archs[args[2]!]
      if (answer === undefined) throw new Error(`lipo -archs ${args[2]} exited with code 1`)
      return `${answer}\n`
    }
    return ''
  }
  return { run, calls }
}

/**
 * The universal arm64 + x86_64 merge (stacksjs/stacks#2199). A Store build
 * that carries only the build machine's architecture launches fine on that
 * machine and is missing on every other kind of Mac, so nothing short of
 * reading the binary back would notice.
 */
describe('universal binary merge', () => {
  const input = { name: 'craft-runtime', arm64: '/in/arm64/craft', x64: '/in/x64/craft', output: '/out/craft-runtime' }

  it('reads lipo -archs as a set', () => {
    expect(parseLipoArchs('x86_64 arm64\n')).toEqual(['arm64', 'x86_64'])
    expect(parseLipoArchs('arm64')).toEqual(['arm64'])
    expect(parseLipoArchs('')).toEqual([])
  })

  it('checks both inputs, merges, then reads the result back', () => {
    const { run, calls } = fakeRunner({ '/in/arm64/craft': 'arm64', '/in/x64/craft': 'x86_64', '/out/craft-runtime': 'x86_64 arm64' })

    expect(mergeUniversalBinary(input, run)).toEqual(['arm64', 'x86_64'])
    expect(calls).toEqual([
      ['lipo', '-archs', '/in/arm64/craft'],
      ['lipo', '-archs', '/in/x64/craft'],
      ['lipo', '-create', '-output', '/out/craft-runtime', '/in/arm64/craft', '/in/x64/craft'],
      ['lipo', '-archs', '/out/craft-runtime'],
    ])
  })

  it('names the file when an input is the wrong architecture, before running lipo -create', () => {
    // Two arm64 slices is the likely mistake on an Apple Silicon runner, and
    // lipo's own message ("have the same architectures") does not say which.
    const { run, calls } = fakeRunner({ '/in/arm64/craft': 'arm64', '/in/x64/craft': 'arm64' })

    expect(() => mergeUniversalBinary(input, run)).toThrow('craft-runtime: the x64 input /in/x64/craft contains arm64, expected only x86_64')
    expect(calls.some(args => args[1] === '-create')).toBeFalse()
  })

  it('refuses an input that is already universal', () => {
    const { run } = fakeRunner({ '/in/arm64/craft': 'x86_64 arm64', '/in/x64/craft': 'x86_64' })
    expect(() => mergeUniversalBinary(input, run)).toThrow('contains arm64 + x86_64, expected only arm64')
  })

  it('fails when the merged binary does not carry both architectures', () => {
    const { run } = fakeRunner({ '/in/arm64/craft': 'arm64', '/in/x64/craft': 'x86_64', '/out/craft-runtime': 'arm64' })
    expect(() => mergeUniversalBinary(input, run)).toThrow('the universal binary /out/craft-runtime contains arm64, expected arm64 + x86_64')
  })

  it('cross-compiles the launcher for each darwin target', () => {
    expect(launcherSliceCompileArgs(['build', '--compile', 'launcher.ts', '--outfile', '/o'], 'x64'))
      .toEqual(['bun', 'build', '--compile', 'launcher.ts', '--outfile', '/o', '--target=bun-darwin-x64'])
  })

  it('builds both launcher slices from one source, then merges launcher and runtime', () => {
    const directory = mkdtempSync(join(tmpdir(), 'stacks-universal-'))
    try {
      const { run, calls } = fakeRunner({
        [join(directory, 'arm64/stacks-desktop')]: 'arm64',
        [join(directory, 'x64/stacks-desktop')]: 'x86_64',
        [join(directory, 'stacks-desktop')]: 'arm64 x86_64',
        '/craft/arm64': 'arm64',
        '/craft/x64': 'x86_64',
        [join(directory, 'craft-runtime')]: 'arm64 x86_64',
      })

      const payload = buildUniversalPayload({
        directory,
        launcherCompileArgs: (architecture, outfile) => launcherSliceCompileArgs(['build', 'launcher.ts', '--outfile', outfile], architecture),
        craft: { arm64: '/craft/arm64', x64: '/craft/x64' },
      }, run)

      expect(payload).toEqual({
        launcher: join(directory, 'stacks-desktop'),
        runtime: join(directory, 'craft-runtime'),
        architectures: ['arm64', 'x86_64'],
      })
      expect(calls.filter(args => args[0] === 'bun').map(args => args.at(-1))).toEqual(['--target=bun-darwin-arm64', '--target=bun-darwin-x64'])
      expect(calls.filter(args => args[1] === '-create').map(args => args[3])).toEqual([
        join(directory, 'stacks-desktop'),
        join(directory, 'craft-runtime'),
      ])
    }
    finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('names both Craft slices as missing when --universal has neither', () => {
    const errors = validateAppleDesktopConfig({ ...config, universal: true }, false)
    expect(errors).toContain('CRAFT_BIN_ARM64 must point to a native Craft runtime for a universal build')
    expect(errors).toContain('CRAFT_BIN_X64 must point to a native Craft runtime for a universal build')
  })

  it('refuses a wrapper script as a Craft slice', () => {
    const directory = mkdtempSync(join(tmpdir(), 'stacks-universal-'))
    try {
      const script = join(directory, 'craft')
      writeFileSync(script, '#!/bin/sh\nexec craft "$@"\n')
      const errors = validateAppleDesktopConfig({ ...config, universal: true, craftArm64: script, craftX64: script }, false)
      expect(errors).toContain(`CRAFT_BIN_ARM64 points at a script, not a native Craft runtime: ${script}`)
    }
    finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('leaves a single-architecture build alone', () => {
    const errors = validateAppleDesktopConfig(config, false)
    expect(errors.filter(error => error.includes('CRAFT_BIN'))).toEqual([])
  })

  it('wires the reusable workflow to cross-compile Craft only when asked', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../../../../.github/workflows/desktop-app-store.yml'), 'utf8')
    expect(workflow).toContain('APPLE_UNIVERSAL: ${{ inputs.universal }}')
    expect(workflow).toContain('if: inputs.universal')
    expect(workflow).toContain('-Dtarget=x86_64-macos')
    expect(workflow).toContain('CRAFT_BIN_X64=')
  })

  /**
   * The real tools, when they are here. Everything above trusts the fake's
   * idea of what lipo prints; this is the check that the idea is right.
   */
  const realTools = process.platform === 'darwin' && Boolean(Bun.which('lipo')) && Boolean(Bun.which('clang'))
  it.skipIf(!realTools)('merges two real thin Mach-O binaries into one that lipo reports as universal', () => {
    const directory = mkdtempSync(join(tmpdir(), 'stacks-universal-real-'))
    try {
      const source = join(directory, 'main.c')
      writeFileSync(source, 'int main(void) { return 0; }\n')
      for (const [architecture, flag] of [['arm64', 'arm64'], ['x64', 'x86_64']] as const)
        captureCommand(['clang', '-arch', flag, source, '-o', join(directory, architecture)])

      const output = join(directory, 'universal')
      expect(mergeUniversalBinary({ name: 'fixture', arm64: join(directory, 'arm64'), x64: join(directory, 'x64'), output })).toEqual(['arm64', 'x86_64'])
      expect(parseLipoArchs(captureCommand(['lipo', '-archs', output]))).toEqual(['arm64', 'x86_64'])
    }
    finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('a native macOS app declared in config/desktop.ts', () => {
  const native = {
    appName: 'Library', bundleId: 'com.stacksjs.library', teamId: '3JJRNQW6B7', version: '1.4.0', buildNumber: '7', minimumSystemVersion: '14.0',
    category: 'public.app-category.productivity', url: 'https://example.com', nativeScreens: ['Main'], nativeScreensDir: 'resources/native', initialScreen: 'Main', sandbox: true, executable: 'Library',
  }

  test('supplies everything that is not a secret, so the Apple variables are only the credentials', () => {
    const config = resolveAppleDesktopConfig({}, native)
    expect(config).toMatchObject({ appName: 'Library', bundleId: 'com.stacksjs.library', teamId: '3JJRNQW6B7', version: '1.4.0', buildNumber: '7', minimumMacos: '14.0' })
  })

  test('a flag still wins over the config', () => {
    expect(resolveAppleDesktopConfig({ bundleId: 'com.example.other', appVersion: '2.0.0' }, native)).toMatchObject({ bundleId: 'com.example.other', version: '2.0.0', teamId: '3JJRNQW6B7' })
  })
})

describe('signing identities from the keychain', () => {
  const output = [
    '  1) 1111111111111111111111111111111111111111 "Apple Development: Someone (DXBQ84FJL4)"',
    '  2) 2222222222222222222222222222222222222222 "Apple Distribution: Other Team (ZZZZZZZZZZ)"',
    '  3) 3333333333333333333333333333333333333333 "Developer ID Application: Stacks (ABCDEFGHIJ)"',
    '  4) 4444444444444444444444444444444444444444 "Apple Distribution: Stacks (ABCDEFGHIJ)"',
    '  5) 5555555555555555555555555555555555555555 "3rd Party Mac Developer Installer: Stacks (ABCDEFGHIJ)"',
    '     5 valid identities found',
  ].join('\n')

  it('finds the team\'s Store app and installer identities, not Developer ID or another team\'s', () => {
    expect(parseDistributionIdentities(output, 'ABCDEFGHIJ')).toEqual({
      app: 'Apple Distribution: Stacks (ABCDEFGHIJ)',
      installer: '3rd Party Mac Developer Installer: Stacks (ABCDEFGHIJ)',
    })
  })

  it('accepts the older certificate names', () => {
    expect(parseDistributionIdentities('1) AB "3rd Party Mac Developer Application: Stacks (ABCDEFGHIJ)"\n2) CD "Mac Installer Distribution: Stacks (ABCDEFGHIJ)"', 'ABCDEFGHIJ')).toEqual({
      app: '3rd Party Mac Developer Application: Stacks (ABCDEFGHIJ)',
      installer: 'Mac Installer Distribution: Stacks (ABCDEFGHIJ)',
    })
  })

  it('fills only what was not named, and leaves named identities alone', () => {
    const unnamed = { ...config, appSigningIdentity: '', installerSigningIdentity: 'Mine' }
    const filled = withKeychainIdentities(unnamed, () => output)
    expect(filled.appSigningIdentity).toBe('Apple Distribution: Stacks (ABCDEFGHIJ)')
    expect(filled.installerSigningIdentity).toBe('Mine')
    let read = false
    withKeychainIdentities(config, () => { read = true; return output })
    expect(read).toBe(false)
  })

  it('reports the identity as missing when the keychain has none for the team', () => {
    const filled = withKeychainIdentities({ ...config, teamId: 'QQQQQQQQQQ', appSigningIdentity: '', installerSigningIdentity: '' }, () => output)
    expect(validateAppleDesktopConfig(filled, false)).toContain('APPLE_APP_SIGNING_IDENTITY is required')
  })

  it('refuses the unresolved word next as a build number', () => {
    expect(validateAppleDesktopConfig({ ...config, buildNumber: 'next' }, false).join('\n')).toContain('--build-number next is resolved by desktop:apple publish')
  })
})

describe('web view apps in the Mac App Store', () => {
  const webview = {
    appName: 'Postline',
    appId: 'org.stacksjs.postline',
    version: '0.3.3',
    buildNumber: '0.3.3',
    executable: 'Postline',
    slug: 'postline',
    output: 'storage/framework/desktop/webview',
    window: { title: 'Postline', width: 1400, height: 900 },
    agent: { views: 'resources/views' },
    macos: { minimumSystemVersion: '13.0', category: 'public.app-category.social-networking' },
    appStore: { teamId: '3JJRNQW6B7', testers: ['a@example.com'] },
  }

  test('config/desktop.ts webview supplies the name, bundle id, team, version and category', () => {
    const resolved = resolveAppleDesktopConfig({}, null, undefined, webview as never)
    expect(resolved.appName).toBe('Postline')
    expect(resolved.bundleId).toBe('org.stacksjs.postline')
    expect(resolved.teamId).toBe('3JJRNQW6B7')
    expect(resolved.version).toBe('0.3.3')
    expect(resolved.minimumMacos).toBe('13.0')
    expect(resolved.category).toBe('public.app-category.social-networking')
    expect(resolveAppleDesktopConfig({}, null, undefined, { ...webview, macos: { bundleId: 'org.example.store' } } as never).bundleId).toBe('org.example.store')
    expect(resolveAppleDesktopConfig({}, null, undefined, { ...webview, macos: { bundleId: 'org.example.direct' }, appStore: { bundleId: 'com.example.store' } } as never).bundleId).toBe('com.example.store')
  })

  test('the entitlements sandbox the app, let the agent listen on loopback, and keep its JIT', () => {
    const plist = renderWebviewStoreEntitlements({ teamId: 'ABCDE12345', bundleId: 'org.example.app' }, { 'com.apple.security.files.user-selected.read-write': true, 'com.apple.security.cs.disable-library-validation': false })
    for (const key of ['com.apple.security.app-sandbox', 'com.apple.security.network.client', 'com.apple.security.network.server', 'com.apple.security.cs.allow-jit', 'com.apple.security.files.user-selected.read-write'])
      expect(plist).toContain(`<key>${key}</key>\n  <true/>`)
    expect(plist).toContain('<key>com.apple.security.cs.disable-library-validation</key>\n  <false/>')
    expect(plist).toContain('<string>ABCDE12345.org.example.app</string>')
    if (Bun.which('plutil')) expect(Bun.spawnSync(['plutil', '-lint', '-'], { stdin: new TextEncoder().encode(plist) }).exitCode).toBe(0)
  })

  test('nested code is signed innermost first, the main executable last', () => {
    const files = [
      'Contents/Info.plist',
      'Contents/MacOS/Postline',
      'Contents/MacOS/craft-runtime',
      'Contents/Helpers/zav',
      'Contents/Frameworks/Lib.framework/Versions/A/Lib',
      'Contents/Resources/launcher.bundle.js',
      'Contents/_CodeSignature/CodeResources',
    ]
    const code = new Set(['Contents/MacOS/Postline', 'Contents/MacOS/craft-runtime', 'Contents/Helpers/zav', 'Contents/Frameworks/Lib.framework/Versions/A/Lib', 'Contents/_CodeSignature/CodeResources'])
    expect(nestedCodePaths(files, 'Postline', file => code.has(file))).toEqual([
      'Contents/Frameworks/Lib.framework/Versions/A/Lib',
      'Contents/Helpers/zav',
      'Contents/MacOS/craft-runtime',
    ])
  })

  test('Mach-O files are told from scripts and data by their magic', () => {
    expect(isMachO(new Uint8Array([0xCF, 0xFA, 0xED, 0xFE]))).toBe(true)
    expect(isMachO(new Uint8Array([0xCA, 0xFE, 0xBA, 0xBE]))).toBe(true)
    expect(isMachO(new TextEncoder().encode('#!/bin/sh'))).toBe(false)
    expect(isMachO(new Uint8Array([0xCF]))).toBe(false)
  })

  test('every helper is signed with the inheriting entitlements before the app', () => {
    const plan = signingPlan({ identity: 'Apple Distribution: X', appPath: '/A.app', helperPath: ['/A.app/Contents/Helpers/zav', '/A.app/Contents/MacOS/craft-runtime'], appEntitlements: '/app.plist', helperEntitlements: '/helper.plist' })
    expect(plan.map(args => args.at(-1))).toEqual(['/A.app/Contents/Helpers/zav', '/A.app/Contents/MacOS/craft-runtime', '/A.app'])
    expect(plan[0]).toContain('/helper.plist')
    expect(plan[2]).toContain('/app.plist')
  })

  test('lists are split on commas and lines, trimmed and deduplicated', () => {
    expect(parseList(' a@example.com, b@example.com\na@example.com ,, ')).toEqual(['a@example.com', 'b@example.com'])
    expect(parseList(['Internal Testers', ' Internal Testers '])).toEqual(['Internal Testers'])
    expect(parseList(undefined)).toEqual([])
  })
})

describe('TestFlight groups and testers', () => {
  function fakeClient(state: { groups: Array<{ id: string, attributes: { name: string, isInternalGroup?: boolean } }>, testers: string[], users: Array<{ id: string, attributes: { username: string, allAppsVisible: boolean } }> }) {
    const calls: Array<{ path: string, method: string, body?: any }> = []
    return {
      calls,
      async request<T>(path: string, init: RequestInit = {}): Promise<T> {
        const method = init.method ?? 'GET'
        const body = init.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ path, method, body })
        if (method === 'GET' && path.startsWith('/betaGroups')) return { data: state.groups } as T
        if (method === 'POST' && path === '/betaGroups') return { data: { id: 'new', attributes: body.data.attributes } } as T
        if (method === 'GET' && path.startsWith('/users')) {
          const name = new URLSearchParams(path.split('?')[1]).get('filter[username]')
          return { data: state.users.filter(user => user.attributes.username === name) } as T
        }
        if (method === 'GET' && path.startsWith('/betaTesters')) {
          const email = new URLSearchParams(path.split('?')[1]).get('filter[email]')
          return { data: state.testers.filter(item => item === email).map(item => ({ id: item, attributes: { email: item } })) } as T
        }
        return { data: {} } as T
      },
    }
  }

  test('a missing group is created as an internal one that gets every build', async () => {
    const client = fakeClient({ groups: [{ id: 'g1', attributes: { name: 'Beta' } }], testers: [], users: [] })
    const groups = await ensureBetaGroups(client, 'app1', ['Beta', 'Internal Testers'])
    expect(groups.map(group => [group.id, group.created])).toEqual([['g1', false], ['new', true]])
    const created = client.calls.find(call => call.method === 'POST')!
    expect(created.body.data.attributes).toMatchObject({ name: 'Internal Testers', isInternalGroup: true, hasAccessToAllBuilds: true })
    expect(created.body.data.relationships.app.data.id).toBe('app1')
  })

  test('testers are invited once, and a user limited to some apps is shown this one', async () => {
    const client = fakeClient({
      groups: [],
      testers: ['old@example.com'],
      users: [{ id: 'u1', attributes: { username: 'new@example.com', allAppsVisible: false } }],
    })
    const result = await inviteTestFlightTesters(client, 'app1', 'g1', ['new@example.com', 'old@example.com'])
    expect(result).toEqual({ invited: ['new@example.com'], existing: ['old@example.com'] })
    expect(client.calls.some(call => call.method === 'POST' && call.path === '/users/u1/relationships/visibleApps')).toBe(true)
    const invite = client.calls.find(call => call.method === 'POST' && call.path === '/betaTesters')!
    expect(invite.body.data).toMatchObject({ type: 'betaTesters', attributes: { email: 'new@example.com' } })
    expect(invite.body.data.relationships.betaGroups.data[0].id).toBe('g1')
  })

  test('falls back to iOS-style APP_STORE_CONNECT_KEY_ID/ISSUER_ID and auto-discovers AuthKey .p8', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-asc-key-'))
    const keyFile = join(dir, 'AuthKey_KEY999.p8')
    writeFileSync(keyFile, '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----\n')
    const saved = {
      apiKeyId: process.env.APP_STORE_CONNECT_API_KEY_ID,
      keyId: process.env.APP_STORE_CONNECT_KEY_ID,
      apiIssuerId: process.env.APP_STORE_CONNECT_API_ISSUER_ID,
      issuerId: process.env.APP_STORE_CONNECT_ISSUER_ID,
      apiKeyPath: process.env.APP_STORE_CONNECT_API_KEY_PATH,
      privateKeyPath: process.env.APP_STORE_CONNECT_PRIVATE_KEY_PATH,
      apiKey: process.env.APP_STORE_CONNECT_API_KEY,
      privateKey: process.env.APP_STORE_CONNECT_PRIVATE_KEY,
      keysDir: process.env.API_PRIVATE_KEYS_DIR,
    }
    try {
      delete process.env.APP_STORE_CONNECT_API_KEY_ID
      delete process.env.APP_STORE_CONNECT_API_ISSUER_ID
      delete process.env.APP_STORE_CONNECT_API_KEY_PATH
      delete process.env.APP_STORE_CONNECT_PRIVATE_KEY_PATH
      delete process.env.APP_STORE_CONNECT_API_KEY
      delete process.env.APP_STORE_CONNECT_PRIVATE_KEY
      process.env.APP_STORE_CONNECT_KEY_ID = 'KEY999'
      process.env.APP_STORE_CONNECT_ISSUER_ID = 'issuer-999'
      process.env.API_PRIVATE_KEYS_DIR = dir

      const resolved = resolveAppleDesktopConfig()
      expect(resolved.apiKeyId).toBe('KEY999')
      expect(resolved.apiIssuerId).toBe('issuer-999')
      expect(resolved.apiKeyPath).toBe(resolve(keyFile))
    }
    finally {
      for (const [k, v] of Object.entries({
        APP_STORE_CONNECT_API_KEY_ID: saved.apiKeyId,
        APP_STORE_CONNECT_KEY_ID: saved.keyId,
        APP_STORE_CONNECT_API_ISSUER_ID: saved.apiIssuerId,
        APP_STORE_CONNECT_ISSUER_ID: saved.issuerId,
        APP_STORE_CONNECT_API_KEY_PATH: saved.apiKeyPath,
        APP_STORE_CONNECT_PRIVATE_KEY_PATH: saved.privateKeyPath,
        APP_STORE_CONNECT_API_KEY: saved.apiKey,
        APP_STORE_CONNECT_PRIVATE_KEY: saved.privateKey,
        API_PRIVATE_KEYS_DIR: saved.keysDir,
      })) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
