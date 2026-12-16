/**
 * Apple signing and provisioning reconciliation tests (stacksjs/stacks#2960).
 *
 * Exercises the maintained `AppStoreConnect.reconcileSigningResources()`
 * interface, expiry diagnostics, permission/prerequisite classification,
 * local `.provisionprofile` plist inspection, invalid input guards,
 * cancellation via `AbortSignal`, and idempotent repeated execution against
 * deterministic offline App Store Connect fixtures.
 */

import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  AppleProvisioningError,
  AppStoreConnect,
  diagnoseAppleApiError,
  enrichProvisioningReport,
  evaluateExpiry,
  formatAppleProvisioningSummary,
  inspectProvisioningProfilePlist,
} from '../src/app-store-connect'

const NOW = Date.parse('2026-12-16T00:00:00.000Z')
const SAMPLE_CSR = '-----BEGIN CERTIFICATE REQUEST-----\nMIIFixtureCsrPayloadForStacks2960==\n-----END CERTIFICATE REQUEST-----'

interface FakeTeamState {
  bundleIds: Array<{ id: string, identifier: string, name: string, platform: string }>
  capabilities: Array<{ id: string, bundleId: string, capabilityType: string }>
  certificates: Array<{ id: string, certificateType: string, displayName: string, serialNumber: string, expirationDate: string, certificateContent: string }>
  profiles: Array<{ id: string, bundleId: string, name: string, profileType: string, profileState: string, uuid: string, expirationDate: string, profileContent: string, certificateIds: string[] }>
  apps: Array<{ id: string, bundleId: string, name: string }>
  calls: Array<{ method: string, path: string }>
}

function createFakeAppleServer(initial: Partial<FakeTeamState> = {}) {
  const state: FakeTeamState = {
    bundleIds: [...(initial.bundleIds ?? [])],
    capabilities: [...(initial.capabilities ?? [])],
    certificates: [...(initial.certificates ?? [])],
    profiles: [...(initial.profiles ?? [])],
    apps: [...(initial.apps ?? [])],
    calls: [],
  }
  let seq = 100

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

  const fetchImpl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    if (init.signal?.aborted)
      throw new DOMException('Aborted', 'AbortError')
    const url = new URL(input)
    const method = (init.method ?? 'GET').toUpperCase()
    const path = `${url.pathname}${url.search}`
    state.calls.push({ method, path })

    // Bundle IDs
    if (method === 'GET' && url.pathname === '/v1/bundleIds') {
      const prefix = url.searchParams.get('filter[identifier]') ?? ''
      const rows = state.bundleIds
        .filter(item => !prefix || item.identifier.startsWith(prefix))
        .map(item => ({ id: item.id, type: 'bundleIds', attributes: { identifier: item.identifier, name: item.name, platform: item.platform } }))
      return json({ data: rows })
    }
    if (method === 'POST' && url.pathname === '/v1/bundleIds') {
      const payload = JSON.parse(String(init.body)) as any
      const id = `bid-${++seq}`
      const row = { id, identifier: payload.data.attributes.identifier, name: payload.data.attributes.name, platform: payload.data.attributes.platform }
      state.bundleIds.push(row)
      return json({ data: { id, type: 'bundleIds', attributes: payload.data.attributes } }, 201)
    }

    // Capabilities
    const capMatch = /^\/v1\/bundleIds\/([^/]+)\/bundleIdCapabilities$/.exec(url.pathname)
    if (method === 'GET' && capMatch) {
      const bid = decodeURIComponent(capMatch[1]!)
      const rows = state.capabilities
        .filter(c => c.bundleId === bid)
        .map(c => ({ id: c.id, type: 'bundleIdCapabilities', attributes: { capabilityType: c.capabilityType } }))
      return json({ data: rows })
    }
    if (method === 'POST' && url.pathname === '/v1/bundleIdCapabilities') {
      const payload = JSON.parse(String(init.body)) as any
      const id = `cap-${++seq}`
      state.capabilities.push({ id, bundleId: payload.data.relationships.bundleId.data.id, capabilityType: payload.data.attributes.capabilityType })
      return json({ data: { id, type: 'bundleIdCapabilities', attributes: payload.data.attributes } }, 201)
    }

    // Certificates
    if (method === 'GET' && url.pathname === '/v1/certificates') {
      const types = (url.searchParams.get('filter[certificateType]') ?? '').split(',').filter(Boolean)
      const rows = state.certificates
        .filter(c => !types.length || types.includes(c.certificateType))
        .map(c => ({
          id: c.id,
          type: 'certificates',
          attributes: {
            certificateType: c.certificateType,
            displayName: c.displayName,
            serialNumber: c.serialNumber,
            expirationDate: c.expirationDate,
            certificateContent: c.certificateContent,
          },
        }))
      return json({ data: rows })
    }
    if (method === 'POST' && url.pathname === '/v1/certificates') {
      const payload = JSON.parse(String(init.body)) as any
      const id = `cert-${++seq}`
      const certType = payload.data.attributes.certificateType
      const row = {
        id,
        certificateType: certType,
        displayName: `Created ${certType}`,
        serialNumber: `SER${seq}`,
        expirationDate: '2027-12-16T00:00:00.000Z',
        certificateContent: Buffer.from(`der-${id}`).toString('base64'),
      }
      state.certificates.push(row)
      return json({ data: { id, type: 'certificates', attributes: row } }, 201)
    }

    // Profiles
    const profListMatch = /^\/v1\/bundleIds\/([^/]+)\/profiles$/.exec(url.pathname)
    if (method === 'GET' && profListMatch) {
      const bid = decodeURIComponent(profListMatch[1]!)
      const rows = state.profiles
        .filter(p => p.bundleId === bid)
        .map(p => ({
          id: p.id,
          type: 'profiles',
          attributes: {
            name: p.name,
            profileType: p.profileType,
            profileState: p.profileState,
            uuid: p.uuid,
            expirationDate: p.expirationDate,
            profileContent: p.profileContent,
          },
        }))
      return json({ data: rows })
    }
    const profCertsMatch = /^\/v1\/profiles\/([^/]+)\/certificates$/.exec(url.pathname)
    if (method === 'GET' && profCertsMatch) {
      const pid = decodeURIComponent(profCertsMatch[1]!)
      const prof = state.profiles.find(p => p.id === pid)
      return json({ data: (prof?.certificateIds ?? []).map(id => ({ id, type: 'certificates', attributes: { serialNumber: id } })) })
    }
    const profDelMatch = /^\/v1\/profiles\/([^/]+)$/.exec(url.pathname)
    if (method === 'DELETE' && profDelMatch) {
      const pid = decodeURIComponent(profDelMatch[1]!)
      state.profiles = state.profiles.filter(p => p.id !== pid)
      return new Response(null, { status: 204 })
    }
    if (method === 'POST' && url.pathname === '/v1/profiles') {
      const payload = JSON.parse(String(init.body)) as any
      const id = `prof-${++seq}`
      const row = {
        id,
        bundleId: payload.data.relationships.bundleId.data.id,
        name: payload.data.attributes.name,
        profileType: payload.data.attributes.profileType,
        profileState: 'ACTIVE',
        uuid: `uuid-${id}`,
        expirationDate: '2027-12-16T00:00:00.000Z',
        profileContent: Buffer.from(`profile-${id}`).toString('base64'),
        certificateIds: payload.data.relationships.certificates.data.map((c: any) => c.id),
      }
      state.profiles.push(row)
      return json({ data: { id, type: 'profiles', attributes: row } }, 201)
    }

    // Apps
    if (method === 'GET' && url.pathname === '/v1/apps') {
      const bundleId = url.searchParams.get('filter[bundleId]') ?? ''
      const rows = state.apps
        .filter(a => !bundleId || a.bundleId === bundleId)
        .map(a => ({ id: a.id, type: 'apps', attributes: { bundleId: a.bundleId, name: a.name } }))
      return json({ data: rows })
    }

    return json({ errors: [{ status: '404', title: 'Not Found' }] }, 404)
  }

  return { state, fetchImpl }
}

describe('Apple signing & provisioning reconciliation (#2960)', () => {
  it('reuses existing team resources, creates only missing ones, and is idempotent across plan and repeated apply', async () => {
    const existingAppCertDer = Buffer.from('existing-mac-app-cert-der')
    const server = createFakeAppleServer({
      bundleIds: [
        // Prefix sibling must NOT be mistaken for com.stacksjs.settlers
        { id: 'bid-widget', identifier: 'com.stacksjs.settlers.widget', name: 'Widget', platform: 'MAC_OS' },
      ],
      certificates: [
        {
          id: 'cert-app-existing',
          certificateType: 'MAC_APP_DISTRIBUTION',
          displayName: '3rd Party Mac Developer Application: Stacks',
          serialNumber: 'EXIST001',
          expirationDate: '2027-06-01T00:00:00.000Z',
          certificateContent: existingAppCertDer.toString('base64'),
        },
      ],
      apps: [],
    })

    const api = new AppStoreConnect('fixture-token', server.fetchImpl)

    // 1. Plan mode: read-only, zero mutations, accurate preview.
    const planned = await api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers Gold',
      mode: 'plan',
      capabilities: ['ICLOUD', 'GAME_CENTER'],
      csrs: { MAC_INSTALLER_DISTRIBUTION: SAMPLE_CSR },
      now: () => NOW,
    })

    expect(server.state.calls.every(c => c.method === 'GET')).toBe(true)
    expect(planned.receipt.ready).toBe(false)
    expect(planned.receipt.mutations).toEqual([])
    expect(planned.receipt.bundleIdentifier.action).toBe('would-create')
    expect(planned.receipt.capabilities.map(c => c.action)).toEqual(['would-create', 'would-create'])
    expect(planned.receipt.certificates).toMatchObject([
      { type: 'MAC_APP_DISTRIBUTION', id: 'cert-app-existing', action: 'reuse' },
      { type: 'MAC_INSTALLER_DISTRIBUTION', id: null, action: 'would-create' },
    ])
    expect(planned.receipt.profile.action).toBe('would-create')
    expect(planned.receipt.appRecord.exists).toBe(false)
    expect(planned.receipt.prerequisites.some(p => p.code === 'missing-app-record' && p.severity === 'warning')).toBe(true)
    expect(formatAppleProvisioningSummary(planned.receipt)).toContain('action required')

    // 2. Apply mode: creates ONLY missing bundle ID, capabilities, installer cert, and profile; reuses existing app cert.
    const applied = await api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers Gold',
      mode: 'apply',
      capabilities: ['ICLOUD', 'GAME_CENTER'],
      csrs: { MAC_INSTALLER_DISTRIBUTION: SAMPLE_CSR },
      now: () => NOW,
    })

    expect(applied.receipt.ready).toBe(true)
    expect(applied.receipt.bundleIdentifier.action).toBe('create')
    expect(applied.receipt.capabilities.map(c => c.action)).toEqual(['create', 'create'])
    expect(applied.receipt.certificates).toMatchObject([
      { type: 'MAC_APP_DISTRIBUTION', id: 'cert-app-existing', action: 'reuse' },
      { type: 'MAC_INSTALLER_DISTRIBUTION', action: 'create' },
    ])
    expect(applied.receipt.profile.action).toBe('create')
    expect(applied.artifacts.profile?.profileContent).toBeTruthy()
    expect(applied.receipt.mutations.map(m => `${m.resource}:${m.action}`)).toEqual([
      'bundleId:created',
      'capability:created',
      'capability:created',
      'certificate:created',
      'profile:created',
    ])
    // Receipt JSON carries no raw certificate/profile payloads or CSR secrets.
    expect(JSON.stringify(applied.receipt)).not.toContain(SAMPLE_CSR)
    expect(applied.receipt.receiptSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(formatAppleProvisioningSummary(applied.receipt)).toContain('ready')

    // 3. Repeated apply (idempotency): zero mutations, all resources reused, deterministic receipt hash.
    const callsBeforeRepeat = server.state.calls.length
    const repeated1 = await api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers Gold',
      mode: 'apply',
      capabilities: ['ICLOUD', 'GAME_CENTER'],
      csrs: { MAC_INSTALLER_DISTRIBUTION: SAMPLE_CSR },
      now: () => NOW,
    })
    const callsDuringRepeat = server.state.calls.slice(callsBeforeRepeat)
    expect(callsDuringRepeat.every(c => c.method === 'GET')).toBe(true)
    expect(repeated1.receipt.ready).toBe(true)
    expect(repeated1.receipt.mutations).toEqual([])
    expect(repeated1.receipt.bundleIdentifier.action).toBe('reuse')
    expect(repeated1.receipt.capabilities.map(c => c.action)).toEqual(['reuse', 'reuse'])
    expect(repeated1.receipt.certificates.map(c => c.action)).toEqual(['reuse', 'reuse'])
    expect(repeated1.receipt.profile.action).toBe('reuse')

    const repeated2 = await api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers Gold',
      mode: 'apply',
      capabilities: ['ICLOUD', 'GAME_CENTER'],
      csrs: { MAC_INSTALLER_DISTRIBUTION: SAMPLE_CSR },
      now: () => NOW,
    })
    expect(repeated2.receipt.receiptSha256).toBe(repeated1.receipt.receiptSha256)
  })

  it('prefers the team certificate matching local keychain SHA-1 and replaces only stale managed profiles', async () => {
    const certADer = Buffer.from('ios-cert-a')
    const certBDer = Buffer.from('ios-cert-b')
    const certBSha1 = createHash('sha1').update(certBDer).digest('hex').toUpperCase()

    const server = createFakeAppleServer({
      bundleIds: [{ id: 'bid-ios', identifier: 'com.stacksjs.settlers', name: 'Settlers', platform: 'IOS' }],
      certificates: [
        {
          id: 'cert-a',
          certificateType: 'DISTRIBUTION',
          displayName: 'Apple Distribution A',
          serialNumber: 'AAA',
          expirationDate: '2028-01-01T00:00:00.000Z',
          certificateContent: certADer.toString('base64'),
        },
        {
          id: 'cert-b-local',
          certificateType: 'DISTRIBUTION',
          displayName: 'Apple Distribution B',
          serialNumber: 'BBB',
          expirationDate: '2027-01-05T00:00:00.000Z', // expiring within 30 days!
          certificateContent: certBDer.toString('base64'),
        },
      ],
      profiles: [
        {
          id: 'prof-managed-expired',
          bundleId: 'bid-ios',
          name: 'Stacks iOS App Store com.stacksjs.settlers',
          profileType: 'IOS_APP_STORE',
          profileState: 'INVALID',
          uuid: 'old-uuid',
          expirationDate: '2026-11-01T00:00:00.000Z',
          profileContent: Buffer.from('old').toString('base64'),
          certificateIds: ['cert-a'],
        },
        {
          id: 'prof-other-team',
          bundleId: 'bid-ios',
          name: 'Manual Team Profile',
          profileType: 'IOS_APP_STORE',
          profileState: 'INVALID',
          uuid: 'other-uuid',
          expirationDate: '2026-10-01T00:00:00.000Z',
          profileContent: Buffer.from('other').toString('base64'),
          certificateIds: ['cert-a'],
        },
      ],
      apps: [{ id: 'app-1', bundleId: 'com.stacksjs.settlers', name: 'Settlers' }],
    })

    const api = new AppStoreConnect('fixture-token', server.fetchImpl)

    const plan = await api.reconcileSigningResources({
      platform: 'IOS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers',
      mode: 'plan',
      localCertificateSha1s: [certBSha1],
      now: () => NOW,
    })

    expect(plan.receipt.certificates[0]).toMatchObject({
      id: 'cert-b-local',
      action: 'reuse',
      matchedLocalKeychain: true,
    })
    expect(plan.receipt.profile.action).toBe('would-replace')
    expect(plan.receipt.profile.replacedProfileIds).toEqual(['prof-managed-expired'])
    expect(plan.receipt.prerequisites.some(p => p.code === 'expiring-certificate')).toBe(true)
    expect(plan.receipt.prerequisites.some(p => p.code === 'expired-profile')).toBe(true)

    const applied = await api.reconcileSigningResources({
      platform: 'IOS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers',
      mode: 'apply',
      localCertificateSha1s: [certBSha1],
      now: () => NOW,
    })

    expect(applied.receipt.profile.action).toBe('replace')
    expect(applied.receipt.ready).toBe(true)
    // Only the managed stale profile was deleted; the unrelated manual profile remains untouched.
    expect(server.state.profiles.some(p => p.id === 'prof-managed-expired')).toBe(false)
    expect(server.state.profiles.some(p => p.id === 'prof-other-team')).toBe(true)
  })

  it('reports missing CSR prerequisites, API permission/agreement errors, and certificate limits accurately', async () => {
    const emptyServer = createFakeAppleServer({
      certificates: [
        {
          id: 'cert-expired',
          certificateType: 'DISTRIBUTION',
          displayName: 'Expired Distribution',
          serialNumber: 'EXP1',
          expirationDate: '2026-01-01T00:00:00.000Z',
          certificateContent: Buffer.from('expired-der').toString('base64'),
        },
      ],
    })
    const api = new AppStoreConnect('fixture-token', emptyServer.fetchImpl)
    const missingCsr = await api.reconcileSigningResources({
      platform: 'IOS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers',
      mode: 'plan',
      now: () => NOW,
    })
    expect(missingCsr.receipt.ready).toBe(false)
    expect(missingCsr.receipt.certificates[0]?.action).toBe('missing-prerequisite')
    expect(missingCsr.receipt.profile.action).toBe('missing-prerequisite')
    expect(missingCsr.receipt.prerequisites.some(p => p.code === 'missing-csr' && p.severity === 'error')).toBe(true)
    expect(missingCsr.receipt.prerequisites.some(p => p.code === 'expired-certificate' && p.severity === 'warning')).toBe(true)

    // API error diagnostics across 401, 403 role, 403 agreement, and 409 cert limit.
    const statusCases: Array<[number, string, string]> = [
      [401, '{"errors":[{"code":"NOT_AUTHORIZED"}]}', 'authentication-failed'],
      [403, '{"errors":[{"code":"FORBIDDEN_ERROR","detail":"Key lacks provisioning role"}]}', 'insufficient-role'],
      [403, '{"errors":[{"code":"FORBIDDEN","detail":"PAID_APPLICATIONS agreement required"}]}', 'agreement-pending'],
      [409, '{"errors":[{"code":"MAX_CERTIFICATES","detail":"maximum number of certificates reached"}]}', 'certificate-limit'],
    ]

    for (const [status, body, expectedCode] of statusCases) {
      const failingApi = new AppStoreConnect('fixture-token', async () => new Response(body, { status }))
      let caught: unknown
      try {
        await failingApi.reconcileSigningResources({
          platform: 'IOS',
          bundleId: 'com.stacksjs.settlers',
          appName: 'Settlers',
          mode: 'plan',
        })
      }
      catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(AppleProvisioningError)
      expect((caught as AppleProvisioningError).diagnostic.code).toBe(expectedCode)
      expect(diagnoseAppleApiError(caught)?.code).toBe(expectedCode)
    }
  })

  it('validates certificate/profile expiry and local .provisionprofile plists strictly', () => {
    expect(evaluateExpiry({ resource: 'certificate', name: 'Cert', expiresAt: '2026-12-01T00:00:00Z' }, { now: NOW }).status).toBe('expired')
    expect(evaluateExpiry({ resource: 'certificate', name: 'Cert', expiresAt: '2026-12-30T00:00:00Z' }, { now: NOW }).status).toBe('expiring-soon')
    expect(evaluateExpiry({ resource: 'certificate', name: 'Cert', expiresAt: '2027-06-01T00:00:00Z' }, { now: NOW }).status).toBe('valid')
    expect(evaluateExpiry({ resource: 'profile', name: 'Prof', expiresAt: null }, { now: NOW }).status).toBe('unknown')

    const makePlist = (opts: { teamId: string, appId: string, expiresAt: string }) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Name</key><string>Settlers Mac Store</string>
  <key>UUID</key><string>11111111-2222-3333-4444-555555555555</string>
  <key>ExpirationDate</key><date>${opts.expiresAt}</date>
  <key>TeamIdentifier</key><array><string>${opts.teamId}</string></array>
  <key>Entitlements</key><dict>
    <key>com.apple.application-identifier</key><string>${opts.appId}</string>
  </dict>
</dict></plist>`

    const ok = inspectProvisioningProfilePlist(
      makePlist({ teamId: 'ABCDE12345', appId: 'ABCDE12345.com.stacksjs.settlers', expiresAt: '2027-06-01T00:00:00Z' }),
      { teamId: 'ABCDE12345', bundleId: 'com.stacksjs.settlers' },
      { now: NOW },
    )
    expect(ok.valid).toBe(true)
    expect(ok.errors).toEqual([])
    expect(ok.warnings).toEqual([])

    // Expiring within 30 days -> valid with warning.
    const expiringSoon = inspectProvisioningProfilePlist(
      makePlist({ teamId: 'ABCDE12345', appId: 'ABCDE12345.com.stacksjs.settlers', expiresAt: '2026-12-25T00:00:00Z' }),
      { teamId: 'ABCDE12345', bundleId: 'com.stacksjs.settlers' },
      { now: NOW },
    )
    expect(expiringSoon.valid).toBe(true)
    expect(expiringSoon.warnings).toHaveLength(1)
    expect(expiringSoon.warnings[0]).toContain('expires in 9 days')

    // Expired profile must be rejected.
    const expired = inspectProvisioningProfilePlist(
      makePlist({ teamId: 'ABCDE12345', appId: 'ABCDE12345.com.stacksjs.settlers', expiresAt: '2026-11-01T00:00:00Z' }),
      { teamId: 'ABCDE12345', bundleId: 'com.stacksjs.settlers' },
      { now: NOW },
    )
    expect(expired.valid).toBe(false)
    expect(expired.errors.some(e => e.includes('expired on 2026-11-01'))).toBe(true)

    // Prefix collision (.widget) must NOT match parent bundle ID.
    const prefixCollision = inspectProvisioningProfilePlist(
      makePlist({ teamId: 'ABCDE12345', appId: 'ABCDE12345.com.stacksjs.settlers.widget', expiresAt: '2027-06-01T00:00:00Z' }),
      { teamId: 'ABCDE12345', bundleId: 'com.stacksjs.settlers' },
      { now: NOW },
    )
    expect(prefixCollision.valid).toBe(false)
    expect(prefixCollision.errors.some(e => e.includes('does not match ABCDE12345.com.stacksjs.settlers'))).toBe(true)

    // Enriching ts-pantry provision report produces matching expiry & prerequisite entries.
    const enriched = enrichProvisioningReport({
      certificates: [{ id: 'c1', type: 'MAC_APP_DISTRIBUTION', name: 'App Cert', expirationDate: '2026-12-20T00:00:00Z' }],
      profile: { id: 'p1', name: 'Mac Store', profileState: 'ACTIVE', expirationDate: '2026-11-01T00:00:00Z' },
      appRecord: { exists: false, manualAction: 'Create app in App Store Connect' },
    }, { now: NOW })
    expect(enriched.expiryDiagnostics).toHaveLength(2)
    expect(enriched.prerequisites.map(p => p.code)).toEqual(['expiring-certificate', 'expired-profile', 'missing-app-record'])
  })

  it('rejects invalid input before any API call and halts cleanly on AbortSignal cancellation', async () => {
    const server = createFakeAppleServer()
    const api = new AppStoreConnect('fixture-token', server.fetchImpl)

    await expect(api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'not a bundle id',
      appName: 'Settlers',
    })).rejects.toThrow(/Invalid Apple bundle identifier/)

    await expect(api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers',
      csrs: { MAC_APP_DISTRIBUTION: 'not-a-csr' },
    })).rejects.toThrow(/Invalid PEM certificate signing request/)

    await expect(api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers',
      capabilities: ['not-uppercase'],
    })).rejects.toThrow(/Invalid Apple capability type/)

    expect(server.state.calls).toEqual([])

    // Pre-aborted signal performs zero requests.
    const preAborted = new AbortController()
    preAborted.abort(new Error('operator cancelled'))
    await expect(api.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers',
      mode: 'apply',
      signal: preAborted.signal,
    })).rejects.toThrow(/cancelled/)
    expect(server.state.calls).toEqual([])

    // Mid-flight cancellation after first GET prevents any POST/DELETE mutation.
    const midFlight = new AbortController()
    let seenCalls = 0
    const abortingApi = new AppStoreConnect('fixture-token', async (input, init) => {
      seenCalls++
      if (seenCalls === 1) {
        const res = await server.fetchImpl(input, init)
        midFlight.abort(new Error('cancelled mid-plan'))
        return res
      }
      return server.fetchImpl(input, init)
    })

    await expect(abortingApi.reconcileSigningResources({
      platform: 'MAC_OS',
      bundleId: 'com.stacksjs.settlers',
      appName: 'Settlers',
      mode: 'apply',
      signal: midFlight.signal,
    })).rejects.toThrow(/cancelled/)
    expect(server.state.calls.every(c => c.method === 'GET')).toBe(true)
  })
})
