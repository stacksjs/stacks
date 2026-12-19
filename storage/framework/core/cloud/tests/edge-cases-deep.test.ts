import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloudflarePurger, cloudfrontPurger, purgeCdn, useCdnPurger } from '../src/cdn-purge'
import { handler as originRequestHandler } from '../src/edge/origin-request'
import {
  addJumpBox,
  applyPurchaseFlags,
  declaresJumpBox,
  deleteJumpBox,
  deleteParameterStore,
  deleteStacksBuckets,
  deleteStacksFunctions,
  deleteSubnets,
  deleteVpcs,
  diffStackTemplate,
  getJumpBoxState,
  getOrCreateTimestamp,
  hasBeenDeployed,
  purchaseDomain,
  purchaseOptionsFromContactInfo,
  stacksCloudName,
  stacksCloudRegion,
} from '../src/helpers'
import { projectBackupDue, runHostBackup } from '../src/host-backup/backup'
import { alreadyArchived, cleanupRestoreChecks, cleanupStaging, deploymentBackups } from '../src/host-backup/deploy-archives'
import { databaseName, retireMissingDatabase } from '../src/host-backup/inventory'
import { isReferenced, managedSites, processReferences, releaseCandidates, withSiteLocks } from '../src/host-backup/maintenance'
import { staleRecoveryProviders } from '../src/host-backup/project-recovery'
import { categorizeEmail, ImapServer } from '../src/imap/imap-server'
import { SmtpServer } from '../src/imap/smtp-server'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  useCdnPurger(null)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('cdn-purge edge cases', () => {
  it('guards against zero, negative, and non-finite batchSize and maxCallsPerMinute without hanging', async () => {
    const cfCalls: Array<{ zone: string, opts: unknown }> = []
    const cf = cloudflarePurger({
      client: {
        async purgeCache(zone, opts) {
          cfCalls.push({ zone, opts })
          return true
        },
      },
      zone: 'example.com',
      batchSize: 0,
      maxCallsPerMinute: 0,
      sleep: async () => {},
    })
    const resZero = await cf.purge({ urls: ['https://example.com/a', 'https://example.com/b'] })
    expect(resZero).toHaveLength(1)
    expect(resZero[0]?.ok).toBe(true)
    expect(cfCalls).toHaveLength(1)

    const cfNeg = cloudflarePurger({
      client: { async purgeCache() { return true } },
      zone: 'example.com',
      batchSize: -5,
      maxCallsPerMinute: Number.NaN,
      sleep: async () => {},
    })
    const resNeg = await cfNeg.purge({ tags: ['t1', 't2'] })
    expect(resNeg).toHaveLength(1)
    expect(resNeg[0]?.ok).toBe(true)

    const cfFrontCalls: string[][] = []
    const cfFront = cloudfrontPurger({
      client: {
        async createInvalidation({ paths }) {
          cfFrontCalls.push(paths)
          return { Id: 'I-1', Status: 'InProgress' }
        },
      },
      distributionId: 'DIST1',
      batchSize: Number.POSITIVE_INFINITY,
      maxCallsPerMinute: -10,
      sleep: async () => {},
    })
    const resFront = await cfFront.purge({ urls: ['https://example.com/x', '/y', 'relative/path'] })
    expect(resFront).toHaveLength(1)
    expect(resFront[0]?.ok).toBe(true)
    expect(cfFrontCalls[0]).toEqual(['/x', '/y', '/relative/path'])
  })

  it('normalizes trailing wildcards and query strings for CloudFront prefixes and URLs', async () => {
    const receivedPaths: string[][] = []
    const purger = cloudfrontPurger({
      client: {
        async createInvalidation({ paths }) {
          receivedPaths.push(paths)
          return { Id: 'INV-42', Status: 'InProgress' }
        },
      },
      distributionId: 'D123',
      batchSize: 2,
      sleep: async () => {},
    })
    const results = await purger.purge({
      urls: ['https://cdn.example.com/api/items?page=1&sort=asc', 'no-leading-slash?k=v', 'https://cdn.example.com/z'],
      prefixes: ['/v1/suggest***', 'v2/docs/*', '', '/'],
      tags: ['unsupported-tag'],
    })
    expect(receivedPaths).toEqual([
      ['/api/items?page=1&sort=asc', '/no-leading-slash?k=v'],
      ['/z'],
      ['/v1/suggest*', '/v2/docs/*'],
      ['/*'],
    ])
    expect(results.find(r => r.kind === 'prefix' && !r.ok)).toMatchObject({ items: [''], error: expect.stringContaining('blank') })
    const tagResult = results.find(r => r.kind === 'tag')
    expect(tagResult?.ok).toBe(false)
    expect(tagResult?.error).toContain('cache tag')
  })

  it('reports empty purge request and provider exception cleanly through purgeCdn', async () => {
    useCdnPurger(cloudflarePurger({
      client: {
        async purgeCache() {
          throw new Error('rate limited 429')
        },
      },
      zone: 'example.com',
      sleep: async () => {},
    }))
    const empty = await purgeCdn({})
    expect(empty.provider).toBe('cloudflare')
    expect(empty.ok).toBe(false)
    expect(empty.results[0]?.ok).toBe(false)

    const failed = await purgeCdn({ everything: true })
    expect(failed.ok).toBe(false)
    expect(failed.results[0]?.error).toBe('rate limited 429')
  })
})

describe('edge origin-request handler edge cases', () => {
  function runOrigin(uri: string): Promise<{ error: Error | null, uri?: string }> {
    return new Promise((resolve) => {
      originRequestHandler({ Records: [{ cf: { request: { uri } } }] }, {}, (err, result) => {
        resolve({ error: err, uri: result && 'uri' in result ? result.uri : undefined })
      })
    })
  }

  it('rewrites root, suffixless, versioned paths, and trailing slashes while preserving files', async () => {
    expect((await runOrigin('/')).uri).toBe('/index.html')
    expect((await runOrigin('/about')).uri).toBe('/about.html')
    expect((await runOrigin('/v1.2/guide')).uri).toBe('/v1.2/guide.html')
    expect((await runOrigin('/blog/post/')).uri).toBe('/blog/post.html')
    expect((await runOrigin('/assets/app.js')).uri).toBe('/assets/app.js')
    expect((await runOrigin('/page.html')).uri).toBe('/page.html')
    expect((await runOrigin('/dir/.well-known')).uri).toBe('/dir/.well-known')
    expect((await runOrigin('')).uri).toBe('')
  })

  it('returns an error cleanly when Records is empty', async () => {
    const err = await new Promise<Error | null>((resolve) => {
      originRequestHandler({ Records: [] }, {}, e => resolve(e))
    })
    expect(err).toBeInstanceOf(Error)
    expect(err?.message).toContain('no records')
  })
})

describe('cloud helpers edge cases', () => {
  // AWS_REGION outranks the config's regions by design; a runner or an
  // earlier test that sets it would decide the region these cases assert.
  let awsRegion: string | undefined
  beforeEach(() => {
    awsRegion = process.env.AWS_REGION
    delete process.env.AWS_REGION
  })
  afterEach(() => {
    if (awsRegion === undefined) delete process.env.AWS_REGION
    else process.env.AWS_REGION = awsRegion
  })

  it('prevents prototype pollution and Object.prototype property lookup in applyPurchaseFlags', () => {
    const base = purchaseOptionsFromContactInfo({
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      countryCode: 'US',
      privacy: true,
    })

    const malicious = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","toString":"override","firstName":"Grace","years":"0","contactType":"company"}')
    const out = applyPurchaseFlags(base, malicious)

    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(out.registrantFirstName).toBe('Grace')
    expect(out.years).toBe(1) // 0 falls back to 1
    expect(out.contactType).toBe('COMPANY')
    expect(typeof out.toString).toBe('function')
  })

  it('normalizes invalid, negative, fractional, and NaN years in applyPurchaseFlags', () => {
    const base = purchaseOptionsFromContactInfo({})
    expect(applyPurchaseFlags(base, { years: -3 }).years).toBe(1)
    expect(applyPurchaseFlags(base, { years: 2.5 }).years).toBe(1)
    expect(applyPurchaseFlags(base, { years: 'abc' }).years).toBe(1)
    expect(applyPurchaseFlags(base, { years: '5' }).years).toBe(5)
    expect(applyPurchaseFlags(base, { privacy: 'false', privacyAdmin: 'true' }).privacyAdmin).toBe(true)
    expect(applyPurchaseFlags(base, { privacy: 'false', privacyAdmin: 'true' }).privacyTech).toBe(false)
    expect(applyPurchaseFlags(base, { privacy: 'false', privacyAdmin: 'true' }).privacyRegistrant).toBe(false)
  })

  it('handles non-Error rejection and phone formatting in purchaseDomain', async () => {
    let capturedInput: Record<string, unknown> | undefined
    const opts = purchaseOptionsFromContactInfo({
      firstName: 'Test',
      lastName: 'User',
      phoneNumber: '1.5551234567',
      email: 'test@example.com',
      countryCode: 'US',
    })
    const okRes = await purchaseDomain('example.org', opts, {
      async registerDomain(input) {
        capturedInput = input as unknown as Record<string, unknown>
        return { OperationId: 'op-999' }
      },
    })
    expect(okRes.isOk).toBe(true)
    expect((capturedInput?.RegistrantContact as Record<string, unknown>)?.PhoneNumber).toBe('+1.5551234567')

    const errRes = await purchaseDomain('taken.org', opts, {
      async registerDomain() {
        throw 'string-error-from-sdk'
      },
    })
    expect(errRes.isErr).toBe(true)
    if (errRes.isErr)
      expect(errRes.error.message).toBe('string-error-from-sdk')
  })

  it('matches subnet Name tags case-insensitively and ignores non-string tag values in deleteSubnets', async () => {
    const requests: Array<{ region: string, action: string, params?: Record<string, string> }> = []
    const res = await deleteSubnets({
      config: { project: { name: 'demo', region: 'eu-west-1' } },
      client: () => ({
        describeVpcs: async () => ({ Vpcs: [] }),
        terminateInstances: async () => ({}),
        describeSubnets: async () => ({
          Subnets: [
            { SubnetId: 'subnet-upper', Tags: [{ Key: 'Name', Value: 'Demo-Public-1' }] },
            { SubnetId: 'subnet-nonstring', Tags: [{ Key: 'Name', Value: 123 as unknown as string }] },
            { SubnetId: 'subnet-other', Tags: [{ Key: 'Name', Value: 'unrelated-subnet' }] },
          ],
        }),
      }),
      request: async (region, action, params) => {
        requests.push({ region, action, params })
        if (action === 'DescribeNetworkInterfaces')
          return { networkInterfaceSet: {} }
        return {}
      },
    })

    expect(res.isOk).toBe(true)
    expect(requests.filter(r => r.action === 'DeleteSubnet').map(r => r.params?.SubnetId)).toEqual(['subnet-upper'])
  })

  it('handles VPCs, buckets, functions, parameters, timestamp, diff, and jump box edge states', async () => {
    expect(await stacksCloudName({ project: { name: '' } })).toBe('stacks-cloud')
    expect(await stacksCloudRegion({ project: { region: 'ap-southeast-2' }, environments: { staging: { region: 'eu-central-1' } } }, 'staging')).toBe('eu-central-1')
    expect(declaresJumpBox({})).toBe(false)
    expect(declaresJumpBox({ infrastructure: { jumpBox: false } })).toBe(false)
    expect(declaresJumpBox({ infrastructure: { jumpBox: true } })).toBe(true)
    expect(declaresJumpBox({ infrastructure: { jumpBox: {} } })).toBe(true)
    expect(declaresJumpBox({ infrastructure: { jumpBox: { enabled: false } } })).toBe(false)

    // Jump box DELETE_COMPLETE stack counts as not deployed
    const jb = await getJumpBoxState({
      config: { project: { name: 'app', region: 'us-west-2' }, infrastructure: { jumpBox: true } },
      cloudFormation: () => ({
        describeStacks: async () => ({ Stacks: [{ StackStatus: 'DELETE_COMPLETE', Outputs: [{ OutputKey: 'JumpBoxInstanceId', OutputValue: 'i-old' }] }] }),
      }),
    })
    expect(jb.isOk).toBe(true)
    if (jb.isOk) {
      expect(jb.value.deployed).toBe(false)
      expect(jb.value.instanceId).toBeUndefined()
    }

    const addMsg = await addJumpBox({
      config: { project: { name: 'app', region: 'us-west-2' }, infrastructure: { jumpBox: true } },
      cloudFormation: () => ({
        describeStacks: async () => { throw new Error('Stack with id app-cloud does not exist') },
      }),
    })
    expect(addMsg.isOk).toBe(true)
    if (addMsg.isOk)
      expect(addMsg.value.done).toBe(false)

    const delMsg = await deleteJumpBox({
      config: { project: { name: 'app', region: 'us-west-2' }, infrastructure: { jumpBox: false } },
      cloudFormation: () => ({
        describeStacks: async () => ({ Stacks: [{ StackStatus: 'CREATE_COMPLETE', Outputs: [{ OutputKey: 'JumpBoxInstanceId', OutputValue: 'i-123' }] }] }),
      }),
    })
    expect(delMsg.isOk).toBe(true)
    if (delMsg.isOk) {
      expect(delMsg.value.done).toBe(false)
      expect(delMsg.value.message).toContain('i-123')
    }

    // diffStackTemplate compares JSON structurally (ignoring key order/whitespace) and YAML textually
    const sameJson = await diffStackTemplate('{"b":2,"a":1}', {
      config: { project: { name: 'app', region: 'us-west-2' } },
      client: () => ({ getTemplate: async () => ({ TemplateBody: '{\n  "a": 1,\n  "b": 2\n}' }) }),
    })
    expect(sameJson.isOk && sameJson.value.changed).toBe(false)

    const diffYaml = await diffStackTemplate('Resources:\n  A: {}\n', {
      config: { project: { name: 'app', region: 'us-west-2' } },
      client: () => ({ getTemplate: async () => ({ TemplateBody: 'Resources:\n  B: {}\n' }) }),
    })
    expect(diffYaml.isOk && diffYaml.value.changed).toBe(true)

    const credErr = await diffStackTemplate('{}', {
      config: { project: { name: 'app', region: 'us-west-2' } },
      client: () => ({ getTemplate: async () => { throw new Error('ExpiredTokenException') } }),
    })
    expect(credErr.isErr).toBe(true)

    // deleteStacksFunctions tolerates replicated Lambda@Edge error
    const fnRes = await deleteStacksFunctions({
      config: { project: { region: 'us-east-1' } },
      client: () => ({
        listFunctions: async () => ({ Functions: [{ FunctionName: 'stacks-edge-fn' }] }),
        deleteFunction: async () => { throw new Error('Lambda was unable to delete because it is a replicated function') },
      }),
    })
    expect(fnRes.isOk).toBe(true)

    // deleteVpcs, deleteParameterStore, hasBeenDeployed, getOrCreateTimestamp, deleteStacksBuckets
    const vpcRes = await deleteVpcs({
      config: { project: { region: 'us-east-1' } },
      client: () => ({ describeVpcs: async () => ({ Vpcs: [] }), describeSubnets: async () => ({}), terminateInstances: async () => ({}) }),
      request: async () => ({}),
    })
    expect(vpcRes.isOk).toBe(true)

    const paramRes = await deleteParameterStore({
      config: { project: { region: 'us-east-1' } },
      client: () => ({ describeParameters: async () => ({ Parameters: [] }), deleteParameter: async () => ({}) }),
    })
    expect(paramRes.isOk).toBe(true)

    const deployedRes = await hasBeenDeployed({
      config: { project: { region: 'us-east-1' } },
      client: () => ({ listBuckets: async () => ({ Buckets: [] }) }),
    })
    expect(deployedRes.isOk && deployedRes.value).toBe(false)

    let putVal = ''
    const ts = await getOrCreateTimestamp({
      config: { project: { region: 'us-east-1' } },
      client: () => ({
        getParameter: async () => { throw new Error('ParameterNotFound') },
        putParameter: async (p) => { putVal = p.Value; return {} },
      }),
    })
    expect(ts).toBe(putVal)
    expect(Number(ts)).toBeGreaterThan(0)

    const bucketErr = await deleteStacksBuckets({
      config: { project: { region: 'us-east-1' } },
      client: () => ({ listBuckets: async () => ({}) }) as never,
    })
    expect(bucketErr.isErr).toBe(true)
  })
})

describe('host-backup edge cases', () => {
  it('validates databaseName strictly against SQL injection, traversal, and punctuation', () => {
    expect(databaseName('app_prod_01')).toBe('app_prod_01')
    expect(() => databaseName('')).toThrow()
    expect(() => databaseName('___')).toThrow()
    expect(() => databaseName('db; DROP TABLE users;--')).toThrow()
    expect(() => databaseName('../etc/passwd')).toThrow()
    expect(() => databaseName('db-with-hyphen')).toThrow()
    expect(() => databaseName('db name')).toThrow()
  })

  it('handles root, trailing slashes, and sibling prefix boundaries in isReferenced', () => {
    expect(isReferenced('/', new Set(['/var/www']))).toBe(true)
    expect(isReferenced('/', new Set(['relative']))).toBe(false)
    expect(isReferenced('/var/www/app/', new Set(['/var/www/app/file']))).toBe(true)
    expect(isReferenced('/var/www/app', new Set(['/var/www/app-other/file']))).toBe(false)
    expect(isReferenced('/var/www/app', new Set(['/var/www/app']))).toBe(true)
  })

  it('does not mutate caller sites array in withSiteLocks', async () => {
    const dir = makeTempDir('locks-')
    const sites = [join(dir, 'z-site'), join(dir, 'a-site')]
    const originalOrder = [...sites]
    // Missing deploy.lock returns false without throwing and preserves input array order
    const ok = await withSiteLocks(sites, async () => {})
    expect(ok).toBe(false)
    expect(sites).toEqual(originalOrder)
  })

  it('handles corrupt, null, array, and prototype keys safely in alreadyArchived', () => {
    const dir = makeTempDir('manifest-')
    const plan = {
      uploads: [{ path: '/a', fingerprint: '1:2:3:4:5', size: 10, mtime: 1 }],
      removals: [],
    }

    const corrupt = join(dir, 'corrupt.json')
    writeFileSync(corrupt, '{not-json')
    expect(alreadyArchived(plan, corrupt)).toBe(false)

    const nullFile = join(dir, 'null.json')
    writeFileSync(nullFile, 'null')
    expect(alreadyArchived(plan, nullFile)).toBe(false)

    const arrayFile = join(dir, 'array.json')
    writeFileSync(arrayFile, '["/a"]')
    expect(alreadyArchived(plan, arrayFile)).toBe(false)

    const protoPlan = {
      uploads: [{ path: 'toString', fingerprint: String(Object.prototype.toString), size: 1, mtime: 1 }],
      removals: [],
    }
    const emptyObj = join(dir, 'empty.json')
    writeFileSync(emptyObj, '{"other":"1"}')
    expect(alreadyArchived(protoPlan, emptyObj)).toBe(false)
  })

  it('parses octal-escaped mountinfo paths and deleted fd symlinks in processReferences', () => {
    const proc = makeTempDir('proc-')
    mkdirSync(join(proc, 'self'), { recursive: true })
    writeFileSync(join(proc, 'self/mountinfo'), '22 1 8:1 / /mnt/my\\040backup\\011dir rw - ext4 /dev/sda1 rw\n')
    mkdirSync(join(proc, '1234/fd'), { recursive: true })
    symlinkSync('/var/www/app/releases/abc1234 (deleted)', join(proc, '1234/fd/3'))
    writeFileSync(join(proc, '1234/cmdline'), '/usr/bin/bun\0--flag\0/srv/data/file\0')

    const refs = processReferences(proc)
    expect(refs.has('/mnt/my backup\tdir')).toBe(true)
    expect(refs.has('/var/www/app/releases/abc1234')).toBe(true)
    expect(refs.has('/srv/data/file')).toBe(true)
    expect(refs.has('--flag')).toBe(false)
  })

  it('evaluates projectBackupDue and staleRecoveryProviders across boundary ages and corrupted timestamps', () => {
    const now = 1_700_000_000
    const repos = { aws: '/etc/aws', hetzner: '/etc/hetzner' }
    const fresh = {
      aws: { timestamp: now - 36 * 3600, source_timestamp: now - 900, snapshot: 's1', databases: 1, restore_verified: true },
      hetzner: { timestamp: now, source_timestamp: now, snapshot: 's2', databases: 1, restore_verified: true },
    }
    expect(projectBackupDue(fresh, repos, now)).toBe(false)
    expect(projectBackupDue(fresh, repos, now + 1)).toBe(true) // exceeds 36h
    expect(projectBackupDue({ ...fresh, error: 'last run failed' }, repos, now)).toBe(true)
    expect(projectBackupDue({
      ...fresh,
      aws: { ...fresh.aws, timestamp: now + 10 }, // future timestamp -> negative age -> due
    }, repos, now)).toBe(true)

    expect(staleRecoveryProviders({ projects: { app: fresh } }, 'app', ['aws', 'hetzner'], now)).toEqual([])
    expect(staleRecoveryProviders({ projects: { app: fresh } }, 'app', ['aws', 'hetzner'], now + 1)).toEqual(['aws'])
    expect(staleRecoveryProviders({
      projects: {
        app: {
          aws: { timestamp: now, source_timestamp: Number.NaN, snapshot: 's1', databases: 1, restore_verified: true },
          hetzner: { timestamp: now, source_timestamp: now + 1, snapshot: 's2', databases: 1, restore_verified: true },
        },
      },
    }, 'app', ['aws', 'hetzner'], now)).toEqual(['aws', 'hetzner'])
  })

  it('rejects invalid project names, empty archives, and live database retirement', async () => {
    const dir = makeTempDir('hb-')
    await expect(runHostBackup({ repositories: {}, projects: {} }, join(dir, 'state.json'), {}, {})).rejects.toThrow('No backup repositories')
    await expect(runHostBackup(
      { repositories: { aws: '/etc/aws' }, projects: { '../escape': {} } },
      join(dir, 'state.json'),
      {},
      { aws: {} as never },
    )).rejects.toThrow('Invalid backup project name')

    const inventory = {
      repositories: { aws: '/etc/aws' },
      projects: {
        liveDb: { postgres: ['liveDb'] },
        mixedDb: { postgres: ['mixedDb'], files: ['/srv'] },
        goneDb: { postgres: ['goneDb'] },
      },
    }
    expect(() => retireMissingDatabase(inventory, 'liveDb', new Set(['liveDb']))).toThrow('live database')
    expect(() => retireMissingDatabase(inventory, 'mixedDb', new Set())).toThrow('database-only')
    retireMissingDatabase(inventory, 'goneDb', new Set())
    expect(inventory.projects.goneDb).toBeUndefined()
    expect(inventory.retired_databases?.map(r => r.name)).toEqual(['goneDb'])
  })

  it('respects markers, age thresholds, and references in cleanupStaging, cleanupRestoreChecks, deploymentBackups, managedSites, and releaseCandidates', () => {
    const root = makeTempDir('maint-')
    const now = Date.now()
    const oldTime = new Date(now - 3 * 3600_000)

    // Without staging marker, cleanupStaging refuses to touch .partial files
    const stage = join(root, 'stage')
    const dbs = join(stage, 'app/databases')
    mkdirSync(dbs, { recursive: true })
    const partial = join(dbs, 'dump.partial')
    writeFileSync(partial, 'abc')
    utimesSync(partial, oldTime, oldTime)
    cleanupStaging(stage, new Set(), true, now)
    expect(Bun.file(partial).size).toBe(3)

    // cleanupRestoreChecks ignores directories without valid marker content
    const rc = join(root, 'rc')
    mkdirSync(join(rc, '.restore-check-1'), { recursive: true })
    writeFileSync(join(rc, '.restore-check-1/.mail-host-restore-check'), 'wrong content\n')
    utimesSync(join(rc, '.restore-check-1/.mail-host-restore-check'), oldTime, oldTime)
    cleanupRestoreChecks(rc, new Set(), true, now)
    expect(Bun.file(join(rc, '.restore-check-1/.mail-host-restore-check')).size).toBeGreaterThan(0)

    // deploymentBackups ignores empty files and invalid names
    const bdir = join(root, 'backups')
    mkdirSync(bdir, { recursive: true })
    writeFileSync(join(bdir, '2026-01-01T00-00-00.postgres.sql'), '')
    writeFileSync(join(bdir, 'random.sql'), 'data')
    const plan = deploymentBackups(bdir, new Set(), now)
    expect(plan.uploads).toEqual([])
    expect(plan.removals).toEqual([])

    // managedSites ignores invalid owner names
    const web = join(root, 'web')
    mkdirSync(join(web, 'bad/.ts-cloud'), { recursive: true })
    writeFileSync(join(web, 'bad/.ts-cloud/owner'), '../evil\n')
    mkdirSync(join(web, 'good/.ts-cloud'), { recursive: true })
    writeFileSync(join(web, 'good/.ts-cloud/owner'), 'good_app\n')
    expect(managedSites(web).map(s => s.project)).toEqual(['good_app'])

    // releaseCandidates returns empty when current symlink points outside releases/
    const site = join(root, 'site')
    mkdirSync(join(site, 'releases/abcdef1'), { recursive: true })
    mkdirSync(join(root, 'outside'), { recursive: true })
    symlinkSync(join(root, 'outside'), join(site, 'current'))
    expect(releaseCandidates(site, new Set(), now)).toEqual([])
  })
})

describe('imap-server categorization and protocol helpers edge cases', () => {
  it('categorizes domains on domain boundaries so x.com does not hijack dropbox/netflix/fedex/amex/box', () => {
    expect(categorizeEmail('Alice <alert@dropbox.com>', {})).toBe('updates')
    expect(categorizeEmail('Netflix <info@netflix.com>', {})).toBe('promotions')
    expect(categorizeEmail('FedEx <tracking@fedex.com>', {})).toBe('updates')
    expect(categorizeEmail('Amex <billing@amex.com>', {})).toBe('updates')
    expect(categorizeEmail('Box <team@box.com>', {})).toBe('updates')
    expect(categorizeEmail('X <info@x.com>', {})).toBe('social')
    expect(categorizeEmail('X <info@mail.x.com>', {})).toBe('social')
    expect(categorizeEmail('Kernel <dev@lists.kernel.org>', {})).toBe('forums')
    expect(categorizeEmail('Mailman <bot@sub.mailman.example.org>', {})).toBe('forums')
    expect(categorizeEmail('friend@personal-domain.example', {})).toBe('primary')
  })

  it('matches mixed-case headers, prefix headers, and mixed-case custom patterns in categorizeEmail', () => {
    expect(categorizeEmail('owner@custom.example', { 'List-Unsubscribe': '<mailto:unsub@custom.example>' })).toBe('forums')
    expect(categorizeEmail('owner@custom.example', { 'X-Mailchimp-ID': 'abc123' })).toBe('promotions')
    expect(categorizeEmail('owner@custom.example', { 'X-SES-Outgoing': '2026.01.01' })).toBe('promotions')
    expect(categorizeEmail('user@MyCustomSocial.ORG', {}, {
      social: { domains: ['MyCustomSocial.ORG'] },
    })).toBe('social')
  })

  it('parses LF-only headers without bleeding body lines or allowing prototype pollution', () => {
    const imap = new ImapServer({
      bucket: 'b',
      domain: 'example.com',
      users: {},
    }) as unknown as {
      parseHeaders: (raw: string) => Record<string, string>
      buildFetchResponse: (session: unknown, msg: unknown, seq: number, items: string, includeUid?: boolean) => Promise<string>
      buildEnvelope: (msg: unknown) => string
      formatImapDate: (d: Date) => string
      parseSequenceSet: (set: string, max: number) => number[]
      matchesRecipientAddress: (header: string, email: string) => boolean
      getFolderPrefix: (folder: string, email?: string) => string
    }

    const lfEmail = [
      'From: real@example.com',
      'Subject: Hello',
      ' folded line',
      '__proto__: evil',
      'constructor: bad',
      '',
      'From: spoofed@evil.com',
      'Subject: Hijacked',
    ].join('\n')

    const parsed = imap.parseHeaders(lfEmail)
    expect(parsed.from).toBe('real@example.com')
    expect(parsed.subject).toBe('Hello folded line')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(parsed)).toBeNull()
  })

  it('computes UTF-8 byte lengths for IMAP literals and splits LF-only emails in buildFetchResponse', async () => {
    const imap = new ImapServer({
      bucket: 'b',
      domain: 'example.com',
      users: {},
    }) as unknown as {
      buildFetchResponse: (session: unknown, msg: unknown, seq: number, items: string, includeUid?: boolean) => Promise<string>
      buildEnvelope: (msg: unknown) => string
      formatImapDate: (d: Date) => string
      parseSequenceSet: (set: string, max: number) => number[]
      matchesRecipientAddress: (header: string, email: string) => boolean
      getFolderPrefix: (folder: string, email?: string) => string
    }

    const raw = 'From: a@example.com\nSubject: Café 🎉\n\nBody with 日本語 🚀'
    const msg = {
      uid: 7,
      key: 'k',
      size: Buffer.byteLength(raw, 'utf8'),
      date: new Date('2026-06-15T23:30:45Z'),
      flags: ['\\Seen'],
      from: 'Alice <alice@example.com>',
      to: 'Bob <bob@example.com>',
      subject: 'Path C:\\tmp\\"quoted"\r\ninjected',
      raw,
    }

    const bodyResp = await imap.buildFetchResponse({}, msg, 1, '(BODY[] BODY[HEADER] BODY[TEXT])')
    expect(bodyResp).toContain(`BODY[] {${Buffer.byteLength(raw, 'utf8')}}\r\n${raw}`)
    const headerPart = 'From: a@example.com\nSubject: Café 🎉'
    const textPart = 'Body with 日本語 🚀'
    expect(bodyResp).toContain(`BODY[HEADER] {${Buffer.byteLength(headerPart, 'utf8') + 2}}\r\n${headerPart}\r\n`)
    expect(bodyResp).toContain(`BODY[TEXT] {${Buffer.byteLength(textPart, 'utf8')}}\r\n${textPart}`)

    // formatImapDate must format in UTC to match the +0000 offset
    expect(imap.formatImapDate(new Date('2026-06-15T23:30:45Z'))).toBe('15-Jun-2026 23:30:45 +0000')

    // buildEnvelope escapes backslashes, quotes, strips CR/LF, and parses angle-bracket addresses
    const env = imap.buildEnvelope(msg)
    expect(env).toContain('"Path C:\\\\tmp\\\\\\"quoted\\"  injected"')
    expect(env).toContain('((NIL NIL "alice" "example.com"))')
    expect(env).toContain('((NIL NIL "bob" "example.com"))')
    expect(env).not.toContain('\r')
    expect(env).not.toContain('\n')

    // parseSequenceSet boundaries
    expect(imap.parseSequenceSet('1:*', 0)).toEqual([])
    expect(imap.parseSequenceSet('5:2,1,3,3', 4)).toEqual([1, 2, 3, 4])
    expect(imap.parseSequenceSet('10:20,abc,-3:-1,*', 5)).toEqual([5])

    // matchesRecipientAddress avoids partial substring matches
    expect(imap.matchesRecipientAddress('notalice@example.com', 'alice@example.com')).toBe(false)
    expect(imap.matchesRecipientAddress('Alice <ALICE@EXAMPLE.COM>, bob@example.com', 'alice@example.com')).toBe(true)

    // getFolderPrefix sanitizes traversal segments and rejects empty/dot-only folder names
    expect(imap.getFolderPrefix('../../secret/sub', 'Alice@Example.com')).toBe('users/alice%40example.com/folders/secret/sub/')
    expect(() => imap.getFolderPrefix('../../..', 'alice@example.com')).toThrow('Invalid mailbox folder name')
  })
})

describe('smtp-server edge cases', () => {
  it('handles multi-space AUTH PLAIN, rejects 4-part AUTH PLAIN, and prevents DATA overflow command smuggling', async () => {
    const port = 12687
    const server = new SmtpServer({
      port,
      host: '127.0.0.1',
      domain: 'smtp.test',
      users: { alice: { password: 'secret', email: 'alice@smtp.test' } },
      allowInsecureAuth: true,
    })
    // Shrink max message bytes for fast deterministic overflow test
    ;(server as unknown as { MAX_MESSAGE_BYTES: number }).MAX_MESSAGE_BYTES = 32
    await server.start()
    await new Promise(resolve => setTimeout(resolve, 60))

    const openConn = () => new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection({ port, host: '127.0.0.1' }, () => resolve(s))
      s.on('error', reject)
    })

    const nextLine = (socket: net.Socket) => new Promise<string>((resolve) => {
      let buf = ''
      const onData = (chunk: Buffer) => {
        buf += chunk.toString()
        const idx = buf.indexOf('\r\n')
        if (idx !== -1) {
          socket.removeListener('data', onData)
          resolve(buf.slice(0, idx))
        }
      }
      socket.on('data', onData)
    })

    try {
      const sock = await openConn()
      await nextLine(sock) // 220

      // 4-part AUTH PLAIN payload must fail instead of shifting authzid into username
      const bad4Part = Buffer.from('alice\0secret\0extra\0junk').toString('base64')
      sock.write(`AUTH PLAIN ${bad4Part}\r\n`)
      expect(await nextLine(sock)).toStartWith('535')

      // Multiple spaces between AUTH PLAIN and payload must work
      const good = Buffer.from('\0alice\0secret').toString('base64')
      sock.write(`AUTH PLAIN   ${good}\r\n`)
      expect(await nextLine(sock)).toStartWith('235')

      // DATA without RCPT TO rejected
      sock.write('DATA\r\n')
      expect(await nextLine(sock)).toStartWith('503')

      // MAIL FROM + RCPT TO + oversized DATA containing an embedded SMTP command ("NOOP")
      sock.write('MAIL FROM:<alice@smtp.test>\r\n')
      expect(await nextLine(sock)).toStartWith('250')
      sock.write('RCPT TO:<bob@other.test>\r\n')
      expect(await nextLine(sock)).toStartWith('250')
      sock.write('DATA\r\n')
      expect(await nextLine(sock)).toStartWith('354')

      // Exceed 32-byte limit, then send "NOOP" inside body before terminating "."
      // Must NOT execute NOOP as a command; must reply 552 only at "."
      sock.write('1234567890123456789012345678901234567890\r\nNOOP\r\n.\r\n')
      expect(await nextLine(sock)).toStartWith('552')

      // After ".", session is cleanly back in command mode
      sock.write('NOOP\r\n')
      expect(await nextLine(sock)).toStartWith('250')

      sock.destroy()
    }
    finally {
      await server.stop()
    }
  })
})
