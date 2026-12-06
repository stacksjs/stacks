import type { CloudStackConfig } from '../src/helpers'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { cloudflarePurger, purgeCdn, useCdnPurger } from '../src/cdn-purge'
import {
  deleteIamUsers,
  deleteLogGroups,
  deleteParameterStore,
  deleteStacksBuckets,
  deleteStacksFunctions,
  getOrCreateTimestamp,
  matchesStackResourceName,
} from '../src/helpers'
import { sanitizePostgresSocketDir } from '../src/host-backup/recovery'
import { ImapServer } from '../src/imap/imap-server'
import { SmtpServer } from '../src/imap/smtp-server'

const ACME_CLOUD: CloudStackConfig = { project: { name: 'acme', region: 'us-west-2' } }

describe('@stacksjs/cloud Round 5 AWS cleanup scoping & pagination', () => {
  // AWS_REGION outranks the config's region by design (as it does for buddy
  // deploy); a runner that sets it, as CI's pantry services do, would decide
  // the regions these cases assert instead of ACME_CLOUD's us-west-2.
  let awsRegion: string | undefined
  beforeEach(() => {
    awsRegion = process.env.AWS_REGION
    delete process.env.AWS_REGION
  })
  afterEach(() => {
    if (awsRegion === undefined) delete process.env.AWS_REGION
    else process.env.AWS_REGION = awsRegion
  })

  it('matchesStackResourceName strictly matches stack/project prefixes, never unrelated stacks resources', () => {
    expect(matchesStackResourceName('acme-assets', 'acme', 'acme-cloud')).toBe(true)
    expect(matchesStackResourceName('acme-cloud-bucket', 'acme', 'acme-cloud')).toBe(true)
    expect(matchesStackResourceName('stacks-other-app', 'acme', 'acme-cloud')).toBe(false)
    expect(matchesStackResourceName('my-acme-unrelated', 'acme', 'acme-cloud')).toBe(false)
  })

  it('deleteStacksBuckets scopes to target stack, deletes versioned objects with VersionId, and handles empty buckets', async () => {
    const deletedBuckets: string[] = []
    const deletedVersions: Array<{ bucket: string, items: unknown[] }> = []

    const res = await deleteStacksBuckets({
      config: ACME_CLOUD,
      client: (() => ({
        listBuckets: async () => ({
          Buckets: [{ Name: 'acme-assets' }, { Name: 'stacks-other-tenant' }],
        }),
        listObjects: async () => ({ objects: [] }),
        listObjectVersions: async () => ({
          versions: [{ Key: 'file.txt', VersionId: 'v1' }],
          deleteMarkers: [{ Key: 'file.txt', VersionId: 'dm1' }],
        }),
        deleteObjectVersions: async (bucket: string, items: unknown[]) => {
          deletedVersions.push({ bucket, items })
        },
        listMultipartUploads: async () => [],
        deleteBucket: async (name: string) => { deletedBuckets.push(name) },
      })) as never,
    })

    expect(res.isOk).toBe(true)
    expect(deletedBuckets).toEqual(['acme-assets'])
    expect(deletedVersions).toEqual([
      { bucket: 'acme-assets', items: [{ Key: 'file.txt', VersionId: 'v1' }] },
      { bucket: 'acme-assets', items: [{ Key: 'file.txt', VersionId: 'dm1' }] },
    ])

    // Empty matching list returns ok('No stacks buckets found') rather than dead check
    const none = await deleteStacksBuckets({
      config: ACME_CLOUD,
      client: (() => ({
        listBuckets: async () => ({ Buckets: [{ Name: 'stacks-other-tenant' }] }),
      })) as never,
    })
    expect(none.isOk && none.value).toBe('No stacks buckets found')
  })

  it('deleteStacksFunctions paginates listFunctions and scopes strictly to stack prefix', async () => {
    const deleted: string[] = []
    const res = await deleteStacksFunctions({
      config: ACME_CLOUD,
      client: (region: string) => ({
        listFunctions: async (params?: { Marker?: string }) => {
          if (!params?.Marker) {
            return {
              Functions: [{ FunctionName: `acme-api-${region}` }, { FunctionName: 'stacks-unrelated' }],
              NextMarker: 'page2',
            }
          }
          return {
            Functions: [{ FunctionName: `acme-worker-${region}` }],
          }
        },
        deleteFunction: async (name: string) => { deleted.push(name) },
      }) as never,
    })

    expect(res.isOk).toBe(true)
    expect(deleted.sort()).toEqual([
      'acme-api-us-east-1',
      'acme-api-us-west-2',
      'acme-worker-us-east-1',
      'acme-worker-us-west-2',
    ])
  })

  it('deleteLogGroups, deleteParameterStore, and deleteIamUsers paginate and scope strictly', async () => {
    const deletedLogs: string[] = []
    await deleteLogGroups({
      config: ACME_CLOUD,
      regions: ['us-west-2'],
      client: (() => ({
        describeLogGroups: async (params?: { nextToken?: string }) => (
          !params?.nextToken
            ? { logGroups: [{ logGroupName: '/aws/lambda/acme-api' }, { logGroupName: '/aws/lambda/other-acme-unrelated' }], nextToken: 'p2' }
            : { logGroups: [{ logGroupName: '/acme/app' }] }
        ),
      })) as never,
      deleteLogGroup: async (_r, name) => { deletedLogs.push(name) },
    })
    expect(deletedLogs).toEqual(['/aws/lambda/acme-api', '/acme/app'])

    const deletedParams: string[] = []
    await deleteParameterStore({
      config: ACME_CLOUD,
      client: (() => ({
        describeParameters: async (params?: { NextToken?: string }) => (
          !params?.NextToken
            ? { Parameters: [{ Name: '/acme/secret' }, { Name: '/other/my-acme-param' }], NextToken: 'p2' }
            : { Parameters: [{ Name: '/acme-cloud/token' }] }
        ),
        deleteParameter: async ({ Name }: { Name: string }) => { deletedParams.push(Name) },
      })) as never,
    })
    expect(deletedParams).toEqual(['/acme/secret', '/acme-cloud/token'])

    const deletedUsers: string[] = []
    await deleteIamUsers('acme', {
      client: (() => ({
        listUsers: async (params?: { Marker?: string }) => (
          !params?.Marker
            ? { Users: [{ UserName: 'acme-deploy' }, { UserName: 'other-acme-user' }, { UserName: 'acme' }], IsTruncated: true, Marker: 'm2' }
            : { Users: [{ UserName: 'acme_ci' }], IsTruncated: false }
        ),
        listAttachedUserPolicies: async () => ({ AttachedPolicies: [] }),
        detachUserPolicy: async () => ({}),
        listAccessKeys: async () => ({ AccessKeyMetadata: [] }),
        deleteAccessKey: async () => ({}),
        deleteUser: async ({ UserName }: { UserName: string }) => { deletedUsers.push(UserName); return {} },
      })) as never,
    })
    expect(deletedUsers).toEqual(['acme-deploy', 'acme_ci'])
  })

  it('getOrCreateTimestamp only creates parameter on ParameterNotFound, rethrowing auth errors', async () => {
    let putCalls = 0
    await expect(getOrCreateTimestamp({
      config: ACME_CLOUD,
      client: (() => ({
        getParameter: async () => { throw new Error('AccessDeniedException') },
        putParameter: async () => { putCalls++; return {} },
      })) as never,
    })).rejects.toThrow('AccessDeniedException')
    expect(putCalls).toBe(0)
  })
})

describe('@stacksjs/cloud Round 5 IMAP / SMTP / CDN / Recovery hardening', () => {
  it('ImapServer isolates tenant prefixes, parses sparse UID sets without OOM, and matches RFC822 token cleanly', async () => {
    const imap = new ImapServer({
      bucket: 'test-bucket',
      domain: 'example.com',
      users: { alice: { password: 'pw', email: 'alice@example.com' } },
    }) as any

    // Tenant-scoped category prefix
    expect(imap.getCategoryPrefix('alice@example.com', 'social')).toBe('users/alice%40example.com/categories/social/')
    expect(imap.getCategoryPrefix('bob@example.com', 'social')).toBe('users/bob%40example.com/categories/social/')

    // Sparse UID sequence set does not allocate 1..10_000_000
    const start = performance.now()
    const matched = imap.parseSequenceSet('1:*', 10_000_000, [42, 9_999_999, 10_000_000])
    expect(matched).toEqual([42, 9_999_999, 10_000_000])
    expect(performance.now() - start).toBeLessThan(50)

    // RFC822.SIZE must NOT trigger full S3 body download
    let getObjectCalls = 0
    imap.s3 = {
      getObject: async () => { getObjectCalls++; return 'Subject: hi\r\n\r\nbody' },
      list: async () => [],
      putObject: async () => {},
    }
    const fetchResp = await imap.buildFetchResponse(
      { email: 'alice@example.com' },
      { uid: 1, key: 'k', size: 123, date: new Date('2026-01-01T00:00:00Z'), flags: ['\\Seen'] },
      1,
      '(RFC822.SIZE FLAGS)',
    )
    expect(fetchResp).toContain('RFC822.SIZE 123')
    expect(fetchResp).not.toContain('BODY[]')
    expect(getObjectCalls).toBe(0)

    // Bounded messageCache evicts oldest folders beyond MAX_CACHED_FOLDERS (64)
    for (let i = 0; i < 80; i++) {
      imap.setMessagesForFolder(`user${i}@example.com`, 'INBOX', [])
    }
    expect(imap.cacheOrder.size).toBe(64)

    // EXAMINE marks session read-only and rejects STORE; SELECT omits [UNSEEN] when all messages are \Seen
    const sent: string[] = []
    imap.send = (_s: unknown, msg: string) => { sent.push(msg) }
    imap.loadMessages = async () => {}
    imap.setMessagesForFolder('alice@example.com', 'INBOX', [
      { uid: 1, key: 'k1', size: 10, date: new Date(), flags: ['\\Seen'] },
    ])
    const session: any = { id: 's1', state: 'authenticated', email: 'alice@example.com', buffer: '' }
    await imap.handleExamine(session, 'A1', 'INBOX')
    expect(session.readOnly).toBe(true)
    expect(sent.some(line => line.includes('[READ-ONLY] EXAMINE completed'))).toBe(true)
    expect(sent.some(line => line.includes('[UNSEEN'))).toBe(false)

    sent.length = 0
    await imap.handleStore(session, 'A2', '1 +FLAGS (\\Deleted)')
    expect(sent[0]).toContain('NO Mailbox is read-only')
  })

  it('SmtpServer rejects cross-domain auth usernames, invalid recipients, and enforces maxRecipients', async () => {
    const smtp = new SmtpServer({
      domain: 'mail.example.com',
      users: { chris: { password: 'secret', email: 'chris@mail.example.com' } },
      maxRecipients: 2,
    }) as any

    const sent: string[] = []
    smtp.send = (_s: unknown, msg: string) => { sent.push(msg) }

    const session: any = {
      id: 's1',
      authenticated: false,
      state: 'ready',
      rcptTo: [],
      dataBuffer: '',
      dataBytes: 0,
      buffer: '',
    }

    // Wrong domain on username must fail
    await smtp.authenticateUser(session, 'chris@evil.com', 'secret')
    expect(session.authenticated).toBe(false)
    expect(sent.at(-1)).toStartWith('535')

    // Matching domain succeeds
    await smtp.authenticateUser(session, 'chris@mail.example.com', 'secret')
    expect(session.authenticated).toBe(true)
    expect(sent.at(-1)).toStartWith('235')

    session.mailFrom = 'chris@mail.example.com'
    await smtp.handleRcptTo(session, 'TO:<not-an-email>')
    expect(sent.at(-1)).toStartWith('501')

    await smtp.handleRcptTo(session, 'TO:<one@example.com>')
    await smtp.handleRcptTo(session, 'TO:<two@example.com>')
    await smtp.handleRcptTo(session, 'TO:<three@example.com>')
    expect(sent.at(-1)).toStartWith('452')
    expect(session.rcptTo).toHaveLength(2)
  })

  it('cdn-purge synchronously reserves pacer slots and returns ok: false on empty purge requests', async () => {
    const sleeps: number[] = []
    const client = { async purgeCache() { return true } }
    const purger = cloudflarePurger({
      client,
      zone: 'example.com',
      maxCallsPerMinute: 60, // 1000ms interval
      sleep: async (ms) => { sleeps.push(ms) },
    })

    // Concurrent calls must each reserve distinct spaced slots synchronously
    await Promise.all([
      purger.purge({ tags: ['a'] }),
      purger.purge({ tags: ['b'] }),
      purger.purge({ tags: ['c'] }),
    ])
    expect(sleeps).toHaveLength(2)
    expect(sleeps[1]!).toBeGreaterThan(sleeps[0]!)

    // Empty purge request must return ok: false
    useCdnPurger(purger)
    try {
      const emptyResult = await purgeCdn({})
      expect(emptyResult.ok).toBe(false)
      expect(emptyResult.results[0]?.ok).toBe(false)
    }
    finally {
      useCdnPurger(null)
    }
  })

  it('sanitizePostgresSocketDir rejects unsafe shell/option injection characters', () => {
    expect(sanitizePostgresSocketDir('/tmp/pg-drill-abc123')).toBe('/tmp/pg-drill-abc123')
    expect(() => sanitizePostgresSocketDir("/tmp/pg' -c shared_preload_libraries='x")).toThrow()
    expect(() => sanitizePostgresSocketDir('/tmp/pg\nfoo')).toThrow()
  })
})
