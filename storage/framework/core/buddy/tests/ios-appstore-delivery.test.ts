import type { CommandRunner } from '../src/ios-upload'
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AppStoreConnect,
  computeIosDeliveryReceiptHash,
  deliverIosAppStoreRelease,
  formatIosDeliverySummary,
  IosDeliveryError,
  monitorIosBuildDelivery,
  readIosDeliveryReceipt,
  sha256File,
  validateSignedIosArchive,
  validateSignedIosIpa,
  verifyIosDeliveryReceipt,
  waitForBuild,
} from '../src/app-store-connect'

const TEAM_ID = 'TEAM123456'
const BUNDLE_ID = 'com.stacksjs.settlers'
const CREDENTIALS = {
  keyId: 'KEY1234567',
  issuerId: 'issuer-uuid-1234',
  privateKey: '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEH\n-----END PRIVATE KEY-----',
}

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function profilePlist(options: { name?: string, uuid?: string, teamId?: string, bundleId?: string, expiresAt?: string } = {}): string {
  const teamId = options.teamId ?? TEAM_ID
  const bundleId = options.bundleId ?? BUNDLE_ID
  const name = options.name ?? `Stacks App Store ${bundleId}`
  const uuid = options.uuid ?? '11111111-1111-1111-1111-111111111111'
  const expiresAt = options.expiresAt ?? '2027-06-01T00:00:00Z'
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Name</key><string>${name}</string>
  <key>UUID</key><string>${uuid}</string>
  <key>TeamIdentifier</key><array><string>${teamId}</string></array>
  <key>ExpirationDate</key><date>${expiresAt}</date>
  <key>Entitlements</key>
  <dict>
    <key>application-identifier</key><string>${teamId}.${bundleId}</string>
  </dict>
</dict>
</plist>`
}

function createFakeArchiveFixture(options: { includeExtension?: boolean, includeEmbeddedProfile?: boolean } = {}): {
  root: string
  archivePath: string
  ipaPath: string
  appBundlePath: string
  extBundlePath: string
} {
  const root = makeTempDir('ios-delivery-fixture-')
  const archivePath = join(root, 'v1.2.0-build.42.xcarchive')
  const appBundlePath = join(archivePath, 'Products', 'Applications', 'Settlers.app')
  const extBundlePath = join(appBundlePath, 'PlugIns', 'SettlersWidget.appex')
  mkdirSync(appBundlePath, { recursive: true })
  writeFileSync(join(appBundlePath, 'Info.plist'), '<plist/>')
  if (options.includeEmbeddedProfile !== false)
    writeFileSync(join(appBundlePath, 'embedded.mobileprovision'), 'cms-app')
  if (options.includeExtension) {
    mkdirSync(extBundlePath, { recursive: true })
    writeFileSync(join(extBundlePath, 'Info.plist'), '<plist/>')
    if (options.includeEmbeddedProfile !== false)
      writeFileSync(join(extBundlePath, 'embedded.mobileprovision'), 'cms-ext')
  }
  const ipaPath = join(root, 'v1.2.0-build.42.ipa')
  writeFileSync(ipaPath, 'signed-ipa-binary-payload-v1.2.0-42')
  return { root, archivePath, ipaPath, appBundlePath, extBundlePath }
}

function createSigningRunner(options: {
  version?: string
  build?: string
  bundleId?: string
  teamIdentifier?: string
  authority?: string
  codesignVerifyCode?: number
  profileExpiresAt?: string
  altoolCode?: number
  altoolOutput?: string
  calls?: string[][]
} = {}): CommandRunner {
  const calls = options.calls ?? []
  return async (argv) => {
    calls.push([...argv])
    if (argv[0] === 'plutil') {
      const key = argv[2]
      const plist = argv[6] ?? ''
      const isExt = plist.includes('.appex')
      if (key === 'CFBundleIdentifier')
        return { code: 0, output: `${isExt ? `${options.bundleId ?? BUNDLE_ID}.widget` : (options.bundleId ?? BUNDLE_ID)}\n` }
      if (key === 'CFBundleShortVersionString')
        return { code: 0, output: `${options.version ?? '1.2.0'}\n` }
      if (key === 'CFBundleVersion')
        return { code: 0, output: `${options.build ?? '42'}\n` }
    }
    if (argv[0] === 'codesign' && argv[1] === '--verify') {
      const code = options.codesignVerifyCode ?? 0
      return { code, output: code === 0 ? 'valid on disk\nsatisfies its Designated Requirement\n' : 'code object is not signed at all\n' }
    }
    if (argv[0] === 'codesign' && argv[1] === '-dvv') {
      return {
        code: 0,
        output: [
          `Authority=${options.authority ?? `Apple Distribution: Stacks Inc (${TEAM_ID})`}`,
          'Authority=Apple Worldwide Developer Relations Certification Authority',
          `TeamIdentifier=${options.teamIdentifier ?? TEAM_ID}`,
        ].join('\n'),
      }
    }
    if (argv[0] === 'security' && argv[1] === 'cms') {
      const target = argv[4] ?? ''
      const isExt = target.includes('.appex')
      return {
        code: 0,
        output: profilePlist({
          bundleId: isExt ? `${BUNDLE_ID}.widget` : BUNDLE_ID,
          expiresAt: options.profileExpiresAt ?? '2027-06-01T00:00:00Z',
        }),
      }
    }
    if (argv[0] === 'xcrun' && argv[1] === 'altool') {
      return {
        code: options.altoolCode ?? 0,
        output: options.altoolOutput ?? '{"os-version":"15.0","success-message":"No errors uploading"}',
      }
    }
    return { code: 1, output: `unexpected command: ${argv.join(' ')}` }
  }
}

interface FakeStoreState {
  builds: Array<{ id: string, version: string, number: number, processingState: string, expired: boolean, uploadedDate: string }>
  internalBuildState: string
  groups: Array<{ id: string, name: string, isInternalGroup: boolean, hasAccessToAllBuilds?: boolean }>
  groupMemberships: Map<string, Set<string>>
  betaNotes: Map<string, Record<string, string>>
  versions: Array<{
    id: string
    platform: string
    versionString: string
    appStoreState: string
    releaseType?: string
    earliestReleaseDate?: string
    copyright?: string
    attachedBuildId?: string | null
  }>
  localizations: Array<{
    id: string
    versionId: string
    locale: string
    whatsNew?: string
    description?: string
    keywords?: string
    promotionalText?: string
    supportUrl?: string
    marketingUrl?: string
  }>
  requests: Array<{ method: string, path: string, body?: any }>
}

function createFakeStore(initial: Partial<FakeStoreState> = {}): { api: AppStoreConnect, state: FakeStoreState } {
  const state: FakeStoreState = {
    builds: initial.builds ?? [],
    internalBuildState: initial.internalBuildState ?? 'IN_BETA_TESTING',
    groups: initial.groups ?? [{ id: 'grp-team', name: 'Core Team', isInternalGroup: true, hasAccessToAllBuilds: false }],
    groupMemberships: initial.groupMemberships ?? new Map(),
    betaNotes: initial.betaNotes ?? new Map(),
    versions: initial.versions ?? [],
    localizations: initial.localizations ?? [],
    requests: [],
  }
  let nextId = 1

  const api = new AppStoreConnect('test-jwt', async (input, init) => {
    const url = new URL(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    state.requests.push({ method, path: url.pathname + url.search, body })

    // Apps lookup
    if (method === 'GET' && url.pathname === '/v1/apps') {
      const bundle = url.searchParams.get('filter[bundleId]')
      if (bundle === BUNDLE_ID)
        return Response.json({ data: [{ id: 'app-settlers', attributes: { bundleId: BUNDLE_ID } }] })
      return Response.json({ data: [] })
    }

    // Builds query
    if (method === 'GET' && url.pathname === '/v1/builds') {
      const versionFilter = url.searchParams.get('filter[preReleaseVersion.version]')
      const numberFilter = url.searchParams.get('filter[version]')
      const matched = state.builds.filter(b =>
        (!versionFilter || b.version === versionFilter)
        && (!numberFilter || String(b.number) === numberFilter),
      )
      return Response.json({
        data: matched.map(b => ({
          id: b.id,
          attributes: {
            version: String(b.number),
            uploadedDate: b.uploadedDate,
            processingState: b.processingState,
            expired: b.expired,
          },
        })),
      })
    }

    // Expire build
    if (method === 'PATCH' && /^\/v1\/builds\/[^/]+$/.test(url.pathname)) {
      const buildId = decodeURIComponent(url.pathname.split('/')[3]!)
      const found = state.builds.find(b => b.id === buildId)
      if (found && body?.data?.attributes?.expired === true)
        found.expired = true
      return Response.json({ data: { id: buildId } })
    }

    // Beta groups for app
    if (method === 'GET' && url.pathname === '/v1/apps/app-settlers/betaGroups') {
      return Response.json({
        data: state.groups.map(g => ({
          id: g.id,
          attributes: { name: g.name, isInternalGroup: g.isInternalGroup, hasAccessToAllBuilds: g.hasAccessToAllBuilds ?? false },
        })),
      })
    }

    // Filtered beta groups for a build
    if (method === 'GET' && url.pathname === '/v1/betaGroups') {
      const buildId = url.searchParams.get('filter[builds]') ?? ''
      const ids = [...(state.groupMemberships.get(buildId) ?? [])]
      return Response.json({
        data: ids.map(id => {
          const g = state.groups.find(group => group.id === id)
          return { id, attributes: { name: g?.name ?? id, isInternalGroup: g?.isInternalGroup ?? true } }
        }),
      })
    }

    // Assign build to beta group
    if (method === 'POST' && /^\/v1\/betaGroups\/[^/]+\/relationships\/builds$/.test(url.pathname)) {
      const groupId = decodeURIComponent(url.pathname.split('/')[3]!)
      for (const item of body?.data ?? []) {
        const set = state.groupMemberships.get(item.id) ?? new Set<string>()
        set.add(groupId)
        state.groupMemberships.set(item.id, set)
      }
      return new Response(null, { status: 204 })
    }

    // Build beta detail
    if (method === 'GET' && /^\/v1\/builds\/[^/]+\/buildBetaDetail$/.test(url.pathname)) {
      return Response.json({ data: { attributes: { internalBuildState: state.internalBuildState } } })
    }

    // Beta build localizations (What to Test)
    if (method === 'GET' && /^\/v1\/builds\/[^/]+\/betaBuildLocalizations$/.test(url.pathname)) {
      const buildId = decodeURIComponent(url.pathname.split('/')[3]!)
      const notes = state.betaNotes.get(buildId) ?? {}
      return Response.json({
        data: Object.entries(notes).map(([locale, whatsNew]) => ({
          id: `bbl-${buildId}-${locale}`,
          attributes: { locale, whatsNew },
        })),
      })
    }
    if (method === 'POST' && url.pathname === '/v1/betaBuildLocalizations') {
      const buildId = String(body?.data?.relationships?.build?.data?.id ?? '')
      const locale = String(body?.data?.attributes?.locale ?? '')
      const whatsNew = String(body?.data?.attributes?.whatsNew ?? '')
      const notes = state.betaNotes.get(buildId) ?? {}
      notes[locale] = whatsNew
      state.betaNotes.set(buildId, notes)
      return Response.json({ data: { id: `bbl-${buildId}-${locale}`, attributes: { locale, whatsNew } } })
    }
    if (method === 'PATCH' && url.pathname.startsWith('/v1/betaBuildLocalizations/')) {
      return Response.json({ data: body?.data ?? {} })
    }

    // App Store versions list
    if (method === 'GET' && url.pathname === '/v1/apps/app-settlers/appStoreVersions') {
      const platformFilter = url.searchParams.get('filter[platform]')
      const matched = state.versions.filter(v => !platformFilter || v.platform === platformFilter)
      return Response.json({
        data: matched.map(v => ({
          id: v.id,
          attributes: {
            platform: v.platform,
            versionString: v.versionString,
            appStoreState: v.appStoreState,
            releaseType: v.releaseType,
            earliestReleaseDate: v.earliestReleaseDate,
            copyright: v.copyright,
          },
        })),
      })
    }

    // Create App Store version
    if (method === 'POST' && url.pathname === '/v1/appStoreVersions') {
      const attrs = body?.data?.attributes ?? {}
      const id = `ver-${nextId++}`
      const created = {
        id,
        platform: String(attrs.platform ?? 'IOS'),
        versionString: String(attrs.versionString ?? ''),
        appStoreState: 'PREPARE_FOR_SUBMISSION',
        releaseType: attrs.releaseType,
        earliestReleaseDate: attrs.earliestReleaseDate,
        copyright: attrs.copyright,
        attachedBuildId: null,
      }
      state.versions.push(created)
      return Response.json({
        data: {
          id,
          attributes: {
            platform: created.platform,
            versionString: created.versionString,
            appStoreState: created.appStoreState,
            releaseType: created.releaseType,
            earliestReleaseDate: created.earliestReleaseDate,
            copyright: created.copyright,
          },
        },
      })
    }

    // Patch App Store version attributes
    if (method === 'PATCH' && /^\/v1\/appStoreVersions\/[^/]+$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split('/')[3]!)
      const found = state.versions.find(v => v.id === id)
      if (!found) return new Response('Not found', { status: 404 })
      Object.assign(found, body?.data?.attributes ?? {})
      return Response.json({
        data: {
          id: found.id,
          attributes: {
            platform: found.platform,
            versionString: found.versionString,
            appStoreState: found.appStoreState,
            releaseType: found.releaseType,
            earliestReleaseDate: found.earliestReleaseDate,
            copyright: found.copyright,
          },
        },
      })
    }

    // Get build attached to App Store version
    if (method === 'GET' && /^\/v1\/appStoreVersions\/[^/]+\/build$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split('/')[3]!)
      const found = state.versions.find(v => v.id === id)
      if (!found || !found.attachedBuildId)
        return Response.json({ data: null })
      const b = state.builds.find(candidate => candidate.id === found.attachedBuildId)
      return Response.json({
        data: {
          id: found.attachedBuildId,
          attributes: {
            version: String(b?.number ?? ''),
            processingState: b?.processingState ?? 'VALID',
            expired: b?.expired ?? false,
          },
        },
      })
    }

    // Attach build to App Store version
    if (method === 'PATCH' && /^\/v1\/appStoreVersions\/[^/]+\/relationships\/build$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split('/')[3]!)
      const found = state.versions.find(v => v.id === id)
      if (!found) return new Response('Not found', { status: 404 })
      found.attachedBuildId = body?.data?.id ?? null
      return new Response(null, { status: 204 })
    }

    // List App Store version localizations
    if (method === 'GET' && /^\/v1\/appStoreVersions\/[^/]+\/appStoreVersionLocalizations$/.test(url.pathname)) {
      const versionId = decodeURIComponent(url.pathname.split('/')[3]!)
      const matched = state.localizations.filter(l => l.versionId === versionId)
      return Response.json({
        data: matched.map(l => ({
          id: l.id,
          attributes: {
            locale: l.locale,
            whatsNew: l.whatsNew,
            description: l.description,
            keywords: l.keywords,
            promotionalText: l.promotionalText,
            supportUrl: l.supportUrl,
            marketingUrl: l.marketingUrl,
          },
        })),
      })
    }

    // Create App Store version localization
    if (method === 'POST' && url.pathname === '/v1/appStoreVersionLocalizations') {
      const attrs = body?.data?.attributes ?? {}
      const versionId = String(body?.data?.relationships?.appStoreVersion?.data?.id ?? '')
      const id = `loc-${nextId++}`
      const created = { id, versionId, locale: String(attrs.locale ?? ''), ...attrs }
      state.localizations.push(created)
      return Response.json({ data: { id, attributes: attrs } })
    }

    // Patch App Store version localization
    if (method === 'PATCH' && /^\/v1\/appStoreVersionLocalizations\/[^/]+$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split('/')[3]!)
      const found = state.localizations.find(l => l.id === id)
      if (!found) return new Response('Not found', { status: 404 })
      Object.assign(found, body?.data?.attributes ?? {})
      return Response.json({ data: { id: found.id, attributes: found } })
    }

    return new Response(`Unhandled App Store Connect mock route: ${method} ${url.pathname}`, { status: 404 })
  })

  return { api, state }
}

describe('signed iOS archive and IPA validation', () => {
  it('validates a signed archive including nested extensions, distribution authority, and unexpired embedded profiles', async () => {
    const fixture = createFakeArchiveFixture({ includeExtension: true })
    const result = await validateSignedIosArchive({
      archive: fixture.archivePath,
      expectedBundleId: BUNDLE_ID,
      expectedVersion: '1.2.0',
      expectedBuild: 42,
      teamId: TEAM_ID,
      run: createSigningRunner(),
      now: () => Date.parse('2026-12-16T00:00:00Z'),
    })

    expect(result.valid).toBe(true)
    expect(result.errors).toEqual([])
    expect(result.bundles).toHaveLength(2)
    expect(result.bundles[0]!.bundleId).toBe(BUNDLE_ID)
    expect(result.bundles[0]!.codesignVerified).toBe(true)
    expect(result.bundles[0]!.teamIdentifier).toBe(TEAM_ID)
    expect(result.bundles[0]!.profileInspection?.valid).toBe(true)
    expect(result.bundles[1]!.bundleId).toBe(`${BUNDLE_ID}.widget`)
  })

  it('rejects broken signatures, mismatched version/build, wrong team, non-distribution authority, and expired profiles', async () => {
    const fixture = createFakeArchiveFixture()
    const now = () => Date.parse('2026-12-16T00:00:00Z')

    const badSig = await validateSignedIosArchive({
      archive: fixture.archivePath,
      expectedBundleId: BUNDLE_ID,
      expectedVersion: '1.2.0',
      expectedBuild: 42,
      teamId: TEAM_ID,
      run: createSigningRunner({ codesignVerifyCode: 1 }),
      now,
    })
    expect(badSig.valid).toBe(false)
    expect(badSig.errors.some(e => e.includes('Code signature verification failed'))).toBe(true)

    const mismatch = await validateSignedIosArchive({
      archive: fixture.archivePath,
      expectedBundleId: BUNDLE_ID,
      expectedVersion: '1.2.0',
      expectedBuild: 42,
      teamId: TEAM_ID,
      run: createSigningRunner({
        version: '1.1.0',
        build: '41',
        teamIdentifier: 'WRONG99999',
        authority: 'Apple Development: Dev (WRONG99999)',
        profileExpiresAt: '2026-01-01T00:00:00Z',
      }),
      now,
    })
    expect(mismatch.valid).toBe(false)
    expect(mismatch.errors.some(e => e.includes('CFBundleShortVersionString'))).toBe(true)
    expect(mismatch.errors.some(e => e.includes('CFBundleVersion'))).toBe(true)
    expect(mismatch.errors.some(e => e.includes('TeamIdentifier'))).toBe(true)
    expect(mismatch.errors.some(e => e.includes('Apple Distribution authority'))).toBe(true)
    expect(mismatch.errors.some(e => e.includes('expired'))).toBe(true)
  })

  it('computes IPA SHA-256, rejects empty/missing IPAs, and disposes temporary key files on altool validation failure', async () => {
    const fixture = createFakeArchiveFixture()
    const env = { HOME: makeTempDir('altool-home-'), APP_STORE_CONNECT_KEY_ID: CREDENTIALS.keyId, APP_STORE_CONNECT_PRIVATE_KEY: CREDENTIALS.privateKey }
    let keyPathDuringRun = ''

    const ok = await validateSignedIosIpa({
      ipa: fixture.ipaPath,
      credentials: CREDENTIALS,
      runAltoolValidate: true,
      env,
      run: async (argv) => {
        keyPathDuringRun = argv[argv.indexOf('--p8-file-path') + 1]!
        expect(existsSync(keyPathDuringRun)).toBe(true)
        return { code: 0, output: '{"success":true}' }
      },
    })
    expect(ok.valid).toBe(true)
    expect(ok.altoolValidated).toBe(true)
    expect(ok.sha256).toBe(sha256File(fixture.ipaPath).sha256)
    expect(ok.bytes).toBeGreaterThan(0)
    expect(existsSync(keyPathDuringRun)).toBe(false)

    // Ensure key file is also disposed when altool rejects the IPA.
    const failed = await validateSignedIosIpa({
      ipa: fixture.ipaPath,
      credentials: CREDENTIALS,
      runAltoolValidate: true,
      env,
      run: async (argv) => {
        keyPathDuringRun = argv[argv.indexOf('--p8-file-path') + 1]!
        return { code: 1, output: '"product-errors": [{"message": "Invalid binary"}]' }
      },
    })
    expect(failed.valid).toBe(false)
    expect(failed.altoolValidated).toBe(false)
    expect(existsSync(keyPathDuringRun)).toBe(false)

    const emptyIpa = join(fixture.root, 'empty.ipa')
    writeFileSync(emptyIpa, '')
    const emptyRes = await validateSignedIosIpa({ ipa: emptyIpa })
    expect(emptyRes.valid).toBe(false)
    expect(emptyRes.errors[0]).toContain('empty')
  })

  it('rejects invalid inputs with IosDeliveryError(invalid-input)', async () => {
    await expect(validateSignedIosArchive({
      archive: '',
      expectedBundleId: BUNDLE_ID,
      expectedVersion: '1.2.0',
      expectedBuild: 42,
      teamId: TEAM_ID,
    })).rejects.toMatchObject({ name: 'IosDeliveryError', code: 'invalid-input' })

    await expect(validateSignedIosArchive({
      archive: '/tmp/app.xcarchive',
      expectedBundleId: 'bad',
      expectedVersion: '1.2.0',
      expectedBuild: 42,
      teamId: TEAM_ID,
    })).rejects.toBeInstanceOf(IosDeliveryError)
  })
})

describe('upload processing and TestFlight monitoring', () => {
  it('tracks PROCESSING -> VALID -> IN_BETA_TESTING transitions, assigns group, sets notes, and retires older builds', async () => {
    let clock = Date.parse('2026-12-16T10:00:00Z')
    const { api, state } = createFakeStore({
      builds: [
        { id: 'b-39', version: '1.2.0', number: 39, processingState: 'VALID', expired: false, uploadedDate: '2026-12-10T00:00:00Z' },
        { id: 'b-40', version: '1.2.0', number: 40, processingState: 'VALID', expired: false, uploadedDate: '2026-12-11T00:00:00Z' },
        { id: 'b-41', version: '1.2.0', number: 41, processingState: 'VALID', expired: false, uploadedDate: '2026-12-12T00:00:00Z' },
      ],
      internalBuildState: 'READY_FOR_BETA_TESTING',
    })

    let poll = 0
    const result = await monitorIosBuildDelivery(api, {
      appId: 'app-settlers',
      version: '1.2.0',
      buildNumber: 42,
      groups: ['Core Team'],
      notes: { 'en-US': 'Verify native iOS campaign launch.' },
      keepBuilds: 1,
      timeoutMs: 120_000,
      intervalMs: 30_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
        poll += 1
        if (poll === 1) {
          state.builds.push({ id: 'b-42', version: '1.2.0', number: 42, processingState: 'PROCESSING', expired: false, uploadedDate: '2026-12-16T10:00:30Z' })
        }
        else if (poll === 2) {
          state.builds.find(b => b.id === 'b-42')!.processingState = 'VALID'
          state.internalBuildState = 'IN_BETA_TESTING'
        }
      },
    })

    expect(result.status).toBe('ready')
    expect(result.build?.id).toBe('b-42')
    expect(result.internalBuildState).toBe('IN_BETA_TESTING')
    expect(result.groupIds).toEqual(['grp-team'])
    expect(result.expiredOlderBuildIds).toEqual(['b-40', 'b-39'])
    expect(state.betaNotes.get('b-42')).toEqual({ 'en-US': 'Verify native iOS campaign launch.' })
    expect(result.transitions.map(t => t.phase)).toEqual([
      'waiting-for-build',
      'processing',
      'valid',
      'testflight-assigning',
      'in-beta-testing',
    ])
  })

  it('reports FAILED / INVALID / expired builds without expiring older builds', async () => {
    for (const scenario of [
      { processingState: 'FAILED', expired: false, expectedStatus: 'processing-failed', expectedPhase: 'failed' },
      { processingState: 'INVALID', expired: false, expectedStatus: 'processing-failed', expectedPhase: 'invalid' },
      { processingState: 'VALID', expired: true, expectedStatus: 'expired', expectedPhase: 'expired' },
    ] as const) {
      const { api, state } = createFakeStore({
        builds: [
          { id: 'b-41', version: '1.2.0', number: 41, processingState: 'VALID', expired: false, uploadedDate: '2026-12-12T00:00:00Z' },
          { id: 'b-42', version: '1.2.0', number: 42, processingState: scenario.processingState, expired: scenario.expired, uploadedDate: '2026-12-16T10:00:00Z' },
        ],
      })

      const result = await monitorIosBuildDelivery(api, {
        appId: 'app-settlers',
        version: '1.2.0',
        buildNumber: 42,
        groups: ['Core Team'],
        keepBuilds: 1,
        timeoutMs: 60_000,
        intervalMs: 10_000,
      })

      expect(result.status).toBe(scenario.expectedStatus)
      expect(result.expiredOlderBuildIds).toEqual([])
      expect(result.transitions.at(-1)?.phase).toBe(scenario.expectedPhase)
      expect(state.builds.find(b => b.id === 'b-41')?.expired).toBe(false)
    }
  })

  it('handles cancellation via AbortSignal cleanly in monitorIosBuildDelivery, waitForBuild, and deliverBuild', async () => {
    const controller = new AbortController()
    const { api } = createFakeStore({ builds: [] })

    const monitored = await monitorIosBuildDelivery(api, {
      appId: 'app-settlers',
      version: '1.2.0',
      buildNumber: 42,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      signal: controller.signal,
      sleep: async () => {
        controller.abort()
      },
    })
    expect(monitored.status).toBe('cancelled')
    expect(monitored.transitions.map(t => t.phase)).toEqual(['waiting-for-build', 'cancelled'])

    const aborted = new AbortController()
    aborted.abort()
    await expect(waitForBuild(api, 'app-settlers', '1.2.0', 42, {
      timeoutMs: 30_000,
      intervalMs: 5_000,
      signal: aborted.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })

    await expect(api.deliverBuild('app-settlers', '1.2.0', 42, {
      timeoutMs: 30_000,
      intervalMs: 5_000,
      signal: aborted.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('App Store version and metadata synchronization', () => {
  it('creates version, attaches build, syncs localizations, and is a zero-write no-op on repeated execution', async () => {
    const { api, state } = createFakeStore({
      builds: [{ id: 'b-42', version: '1.2.0', number: 42, processingState: 'VALID', expired: false, uploadedDate: '2026-12-16T10:00:00Z' }],
      versions: [{ id: 'ver-live', platform: 'IOS', versionString: '1.1.0', appStoreState: 'READY_FOR_SALE' }],
    })

    const syncInput = {
      appId: 'app-settlers',
      versionString: '1.2.0',
      platform: 'IOS' as const,
      mode: 'apply' as const,
      buildId: 'b-42',
      releaseType: 'MANUAL' as const,
      copyright: '2026 Stacks Inc.',
      localizations: {
        'en-US': {
          description: 'Build your settlement and lead your citizens across the Riverlands.',
          whatsNew: 'Added native iOS Metal rendering and TestFlight sign-in.',
          keywords: 'strategy,settlement,rts',
          supportUrl: 'https://stacksjs.com/support',
        },
        'de-DE': {
          description: 'Baue deine Siedlung auf.',
          whatsNew: 'Natives iOS-Update.',
        },
      },
    }

    const first = await api.syncAppStoreVersion(syncInput)
    expect(first.version.action).toBe('create')
    expect(first.version.appStoreState).toBe('PREPARE_FOR_SUBMISSION')
    expect(first.buildAttachment.action).toBe('attached')
    expect(first.buildAttachment.attachedBuildId).toBe('b-42')
    expect(first.localizations.map(l => `${l.locale}:${l.action}`)).toEqual(['en-US:created', 'de-DE:created'])
    expect(first.reviewReadiness).toEqual({ ready: true, blockers: [], warnings: [] })
    expect(state.versions.filter(v => v.versionString === '1.2.0')).toHaveLength(1)

    // Repeat the exact same sync: zero writes, zero duplicate versions!
    const requestCountBeforeRepeat = state.requests.length
    const second = await api.syncAppStoreVersion(syncInput)
    const repeatWrites = state.requests.slice(requestCountBeforeRepeat).filter(r => r.method !== 'GET')

    expect(repeatWrites).toEqual([])
    expect(second.version.action).toBe('reuse')
    expect(second.version.attributesAction).toBe('unchanged')
    expect(second.buildAttachment.action).toBe('unchanged')
    expect(second.localizations.map(l => `${l.locale}:${l.action}`)).toEqual(['en-US:unchanged', 'de-DE:unchanged'])
    expect(second.reviewReadiness.ready).toBe(true)
    expect(state.versions.filter(v => v.versionString === '1.2.0')).toHaveLength(1)

    // Update one field on one locale: only that locale is patched.
    const third = await api.syncAppStoreVersion({
      ...syncInput,
      localizations: {
        ...syncInput.localizations,
        'en-US': {
          ...syncInput.localizations['en-US'],
          whatsNew: 'Updated release notes for build 42.',
        },
      },
    })
    expect(third.localizations.find(l => l.locale === 'en-US')).toMatchObject({
      action: 'updated',
      changedFields: ['whatsNew'],
    })
    expect(third.localizations.find(l => l.locale === 'de-DE')?.action).toBe('unchanged')
  })

  it('keeps plan mode read-only and never fabricates review readiness', async () => {
    const { api, state } = createFakeStore({
      builds: [{ id: 'b-42', version: '1.2.0', number: 42, processingState: 'VALID', expired: false, uploadedDate: '2026-12-16T10:00:00Z' }],
    })

    const planned = await api.syncAppStoreVersion({
      appId: 'app-settlers',
      versionString: '1.2.0',
      mode: 'plan',
      buildId: 'b-42',
      localizations: { 'en-US': { description: 'Planned app description' } },
    })

    expect(state.requests.filter(r => r.method !== 'GET')).toEqual([])
    expect(planned.version.action).toBe('would-create')
    expect(planned.buildAttachment.action).toBe('would-attach')
    expect(planned.localizations[0]?.action).toBe('would-create')
    expect(planned.reviewReadiness.ready).toBe(false)
    expect(planned.reviewReadiness.blockers.some(b => b.includes('plan mode'))).toBe(true)
  })

  it('refuses to duplicate a locked version, flags conflicting drafts, and reports missing review metadata', async () => {
    const lockedStore = createFakeStore({
      versions: [{ id: 'ver-1', platform: 'IOS', versionString: '1.2.0', appStoreState: 'READY_FOR_SALE' }],
    })
    const locked = await lockedStore.api.syncAppStoreVersion({
      appId: 'app-settlers',
      versionString: '1.2.0',
      mode: 'apply',
    })
    expect(locked.version.action).toBe('locked')
    expect(locked.reviewReadiness.ready).toBe(false)
    expect(lockedStore.state.versions).toHaveLength(1)
    expect(lockedStore.state.requests.filter(r => r.method !== 'GET')).toEqual([])

    const conflictStore = createFakeStore({
      versions: [{ id: 'ver-draft', platform: 'IOS', versionString: '1.1.9', appStoreState: 'PREPARE_FOR_SUBMISSION' }],
    })
    const conflict = await conflictStore.api.syncAppStoreVersion({
      appId: 'app-settlers',
      versionString: '1.2.0',
      mode: 'apply',
    })
    expect(conflict.version.action).toBe('conflict')
    expect(conflict.reviewReadiness.ready).toBe(false)
    expect(conflictStore.state.versions).toHaveLength(1)

    // Missing build and missing whatsNew for an update when a live version exists
    const incompleteStore = createFakeStore({
      versions: [
        { id: 'ver-live', platform: 'IOS', versionString: '1.1.0', appStoreState: 'READY_FOR_SALE' },
        { id: 'ver-12', platform: 'IOS', versionString: '1.2.0', appStoreState: 'PREPARE_FOR_SUBMISSION' },
      ],
    })
    const incomplete = await incompleteStore.api.syncAppStoreVersion({
      appId: 'app-settlers',
      versionString: '1.2.0',
      mode: 'apply',
      localizations: { 'en-US': { description: 'Has description but missing whatsNew' } },
    })
    expect(incomplete.reviewReadiness.ready).toBe(false)
    expect(incomplete.reviewReadiness.blockers.some(b => b.includes('no processed build attached'))).toBe(true)
    expect(incomplete.reviewReadiness.blockers.some(b => b.includes('whatsNew'))).toBe(true)
  })

  it('rejects invalid sync options cleanly before calling App Store Connect', async () => {
    const { api, state } = createFakeStore()

    await expect(api.syncAppStoreVersion({
      appId: 'app-settlers',
      versionString: 'not-a-version',
    })).rejects.toMatchObject({ name: 'IosDeliveryError', code: 'invalid-input' })

    await expect(api.syncAppStoreVersion({
      appId: 'app-settlers',
      versionString: '1.2.0',
      releaseType: 'SCHEDULED',
    })).rejects.toMatchObject({ name: 'IosDeliveryError', code: 'invalid-input' })

    await expect(api.syncAppStoreVersion({
      appId: 'app-settlers',
      versionString: '1.2.0',
      localizations: { 'en-US': { supportUrl: 'javascript:alert(1)' } },
    })).rejects.toMatchObject({ name: 'IosDeliveryError', code: 'invalid-input' })

    expect(state.requests).toEqual([])
  })
})

describe('end-to-end iOS App Store delivery receipts and idempotent retries', () => {
  it('binds source, packages, tests, signing, upload, TestFlight, and App Store version into a verifiable receipt and retries without duplicate upload or version', async () => {
    const fixture = createFakeArchiveFixture({ includeExtension: true })
    const receiptPath = join(fixture.root, 'v1.2.0-build.42.delivery-receipt.json')
    const env = { HOME: makeTempDir('delivery-home-'), APP_STORE_CONNECT_KEY_ID: CREDENTIALS.keyId, APP_STORE_CONNECT_PRIVATE_KEY: CREDENTIALS.privateKey }
    const calls: string[][] = []
    const run = createSigningRunner({ calls })

    const { api, state } = createFakeStore({
      builds: [{ id: 'b-41', version: '1.2.0', number: 41, processingState: 'VALID', expired: false, uploadedDate: '2026-12-12T00:00:00Z' }],
      versions: [{ id: 'ver-live', platform: 'IOS', versionString: '1.1.0', appStoreState: 'READY_FOR_SALE' }],
      internalBuildState: 'IN_BETA_TESTING',
    })

    // First attempt: upload succeeds, then cancellation arrives during monitoring BEFORE Apple lists the build.
    const abortController = new AbortController()
    const firstReceipt = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { repository: 'stacksjs/the-settlers-iii-remake', commitSha: 'abc123def456', branch: 'main', tag: 'v1.2.0-build.42' },
      packages: [{ name: '@stacksjs/buddy', version: '0.75.850' }],
      tests: { passed: true, command: 'bun test', summary: 'All native iOS tests passed' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      archivePath: fixture.archivePath,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api,
      run,
      env,
      groups: ['Core Team'],
      keepBuilds: 1,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      now: () => Date.parse('2026-12-16T12:00:00Z'),
      signal: abortController.signal,
      sleep: async () => {
        abortController.abort()
      },
      appStore: {
        releaseType: 'MANUAL',
        copyright: '2026 Stacks Inc.',
        localizations: {
          'en-US': {
            description: 'Settlers native iOS build.',
            whatsNew: 'Riverlands native iOS campaign release.',
            supportUrl: 'https://stacksjs.com/support',
          },
        },
      },
    })

    expect(firstReceipt.status).toBe('cancelled')
    expect(firstReceipt.upload.status).toBe('uploaded')
    expect(firstReceipt.upload.attemptCount).toBe(1)
    expect(firstReceipt.upload.ipaSha256).toBe(sha256File(fixture.ipaPath).sha256)
    expect(verifyIosDeliveryReceipt(firstReceipt)).toBe(true)
    expect(calls.filter(c => c[0] === 'xcrun' && c[1] === 'altool')).toHaveLength(1)

    // Now Apple has ingested build 42, and we retry the exact same delivery!
    state.builds.push({ id: 'b-42', version: '1.2.0', number: 42, processingState: 'VALID', expired: false, uploadedDate: '2026-12-16T12:01:00Z' })

    const retryReceipt = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { repository: 'stacksjs/the-settlers-iii-remake', commitSha: 'abc123def456', branch: 'main', tag: 'v1.2.0-build.42' },
      packages: [{ name: '@stacksjs/buddy', version: '0.75.850' }],
      tests: { passed: true, command: 'bun test', summary: 'All native iOS tests passed' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      archivePath: fixture.archivePath,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api,
      run,
      env,
      groups: ['Core Team'],
      keepBuilds: 1,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      now: () => Date.parse('2026-12-16T12:02:00Z'),
      appStore: {
        releaseType: 'MANUAL',
        copyright: '2026 Stacks Inc.',
        localizations: {
          'en-US': {
            description: 'Settlers native iOS build.',
            whatsNew: 'Riverlands native iOS campaign release.',
            supportUrl: 'https://stacksjs.com/support',
          },
        },
      },
    })

    // Upload was NOT re-run, version was created once, build attached, receipt verified!
    expect(calls.filter(c => c[0] === 'xcrun' && c[1] === 'altool')).toHaveLength(1)
    expect(retryReceipt.status).toBe('ready-for-review')
    expect(retryReceipt.upload.status).toBe('reused-existing-build')
    expect(retryReceipt.processing?.status).toBe('ready')
    expect(retryReceipt.appStoreVersion?.version.action).toBe('create')
    expect(retryReceipt.appStoreVersion?.reviewReadiness.ready).toBe(true)

    // Third run (repeated execution): zero new uploads, zero duplicate versions!
    const thirdReceipt = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { repository: 'stacksjs/the-settlers-iii-remake', commitSha: 'abc123def456', branch: 'main', tag: 'v1.2.0-build.42' },
      packages: [{ name: '@stacksjs/buddy', version: '0.75.850' }],
      tests: { passed: true, command: 'bun test', summary: 'All native iOS tests passed' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      archivePath: fixture.archivePath,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api,
      run,
      env,
      groups: ['Core Team'],
      keepBuilds: 1,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      now: () => Date.parse('2026-12-16T12:03:00Z'),
      appStore: {
        releaseType: 'MANUAL',
        copyright: '2026 Stacks Inc.',
        localizations: {
          'en-US': {
            description: 'Settlers native iOS build.',
            whatsNew: 'Riverlands native iOS campaign release.',
            supportUrl: 'https://stacksjs.com/support',
          },
        },
      },
    })

    expect(calls.filter(c => c[0] === 'xcrun' && c[1] === 'altool')).toHaveLength(1)
    expect(state.versions.filter(v => v.versionString === '1.2.0')).toHaveLength(1)
    expect(thirdReceipt.status).toBe('ready-for-review')
    expect(thirdReceipt.appStoreVersion?.version.action).toBe('reuse')
    expect(thirdReceipt.appStoreVersion?.buildAttachment.action).toBe('unchanged')

    // Saved receipt on disk passes verification, and tampering invalidates it.
    const readBack = readIosDeliveryReceipt(receiptPath)
    expect(readBack.valid).toBe(true)
    expect(readBack.receipt?.receiptSha256).toBe(computeIosDeliveryReceiptHash(readBack.receipt!))
    expect(formatIosDeliverySummary(readBack.receipt!)).toContain('ready-for-review')

    const tampered = JSON.parse(readFileSync(receiptPath, 'utf8'))
    tampered.status = 'failed'
    writeFileSync(receiptPath, JSON.stringify(tampered))
    expect(readIosDeliveryReceipt(receiptPath).valid).toBe(false)
  })

  it('reuses prior accepted upload receipt even while Apple has not listed the build yet', async () => {
    const fixture = createFakeArchiveFixture()
    const receiptPath = join(fixture.root, 'resume.delivery-receipt.json')
    const env = { HOME: makeTempDir('resume-home-'), APP_STORE_CONNECT_KEY_ID: CREDENTIALS.keyId, APP_STORE_CONNECT_PRIVATE_KEY: CREDENTIALS.privateKey }
    const calls: string[][] = []
    const run = createSigningRunner({ calls })
    const { api, state } = createFakeStore({ builds: [] })

    // Run 1: uploads IPA, then times out waiting for Apple to list the build.
    const run1 = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { commitSha: '1111', branch: 'main', tag: 'v1.2.0-build.42' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api,
      run,
      env,
      timeoutMs: 0,
      intervalMs: 1_000,
    })
    expect(run1.status).toBe('failed')
    expect(run1.upload.status).toBe('uploaded')
    expect(calls.filter(c => c[0] === 'xcrun')).toHaveLength(1)

    // Run 2: Apple still hasn't listed the build on initial check, but appears on poll 1.
    // Must reuse receipt and NOT call altool a second time!
    let clock = Date.parse('2026-12-16T12:05:00Z')
    const run2 = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { commitSha: '1111', branch: 'main', tag: 'v1.2.0-build.42' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api,
      run,
      env,
      timeoutMs: 30_000,
      intervalMs: 10_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
        state.builds.push({ id: 'b-42', version: '1.2.0', number: 42, processingState: 'VALID', expired: false, uploadedDate: '2026-12-16T12:05:10Z' })
      },
    })

    expect(calls.filter(c => c[0] === 'xcrun')).toHaveLength(1)
    expect(run2.upload.status).toBe('reused-receipt')
    expect(run2.status).toBe('delivered-testflight')
  })

  it('blocks delivery and retains failure receipt when tests fail, signing fails, or processing fails', async () => {
    const fixture = createFakeArchiveFixture()
    const receiptPath = join(fixture.root, 'failed.delivery-receipt.json')
    const calls: string[][] = []
    const { api } = createFakeStore({ builds: [] })

    const failedTests = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { commitSha: 'deadbeef', branch: 'main', tag: 'v1.2.0-build.42' },
      tests: { passed: false, summary: '2 integration tests failed' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api,
      run: createSigningRunner({ calls }),
    })
    expect(failedTests.status).toBe('failed')
    expect(failedTests.errors[0]).toContain('2 integration tests failed')
    expect(calls).toEqual([])
    expect(readIosDeliveryReceipt(receiptPath).valid).toBe(true)

    const failedSigning = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { commitSha: 'deadbeef', branch: 'main', tag: 'v1.2.0-build.42' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      archivePath: fixture.archivePath,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api,
      run: createSigningRunner({ codesignVerifyCode: 1, calls }),
    })
    expect(failedSigning.status).toBe('failed')
    expect(failedSigning.signing.archiveValidation?.valid).toBe(false)
    expect(calls.filter(c => c[0] === 'xcrun')).toEqual([])

    const invalidBuildStore = createFakeStore({
      builds: [{ id: 'b-42', version: '1.2.0', number: 42, processingState: 'INVALID', expired: false, uploadedDate: '2026-12-16T12:00:00Z' }],
    })
    const env = { HOME: makeTempDir('invalid-home-'), APP_STORE_CONNECT_KEY_ID: CREDENTIALS.keyId, APP_STORE_CONNECT_PRIVATE_KEY: CREDENTIALS.privateKey }
    const failedProcessing = await deliverIosAppStoreRelease({
      mode: 'apply',
      source: { commitSha: 'deadbeef', branch: 'main', tag: 'v1.2.0-build.42' },
      bundleId: BUNDLE_ID,
      teamId: TEAM_ID,
      version: '1.2.0',
      buildNumber: 42,
      ipaPath: fixture.ipaPath,
      receiptPath,
      credentials: CREDENTIALS,
      api: invalidBuildStore.api,
      run: createSigningRunner(),
      env,
      appStore: {
        localizations: { 'en-US': { description: 'Should not sync on invalid build' } },
      },
    })
    expect(failedProcessing.status).toBe('failed')
    expect(failedProcessing.processing?.status).toBe('processing-failed')
    expect(failedProcessing.appStoreVersion).toBeNull()
    expect(invalidBuildStore.state.versions).toEqual([])
  })
})
