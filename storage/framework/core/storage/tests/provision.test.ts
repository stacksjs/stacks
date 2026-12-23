import { afterAll, describe, expect, it, mock } from 'bun:test'
import { ensureBucket, ensureConfiguredBuckets } from '../src/provision'

// `mock.module` is process-wide and bun runs a directory in one process, so the
// real module goes back afterwards. Left stubbed, a later file such as
// s3-roundtrip.test.ts found no `S3Client` in @stacksjs/ts-cloud.
const realTsCloud = { ...await import('@stacksjs/ts-cloud') }
afterAll(() => mock.module('@stacksjs/ts-cloud', () => realTsCloud))

/**
 * `ensureBucket` talks to a provider, so these stub `@stacksjs/ts-cloud` and
 * assert the decisions the function itself makes: when it creates, when it
 * reports an existing bucket, and which failures are benign.
 */
function stubTsCloud(client: Record<string, any>, provider: 'aws' | 'hetzner' = 'hetzner') {
  mock.module('@stacksjs/ts-cloud', () => ({
    createObjectStorageClient: () => client,
    // The real one: what it writes into a bucket's policy is what is tested.
    ensureBucketRequiresTls: realTsCloud.ensureBucketRequiresTls,
    resolveObjectStorage: () => provider === 'aws'
      ? {
          provider: 'aws',
          region: 'us-east-1',
          endpoint: undefined,
          forcePathStyle: false,
          publicBaseUrl: (b: string) => `https://${b}.s3.us-east-1.amazonaws.com`,
        }
      : {
          provider: 'hetzner',
          region: 'fsn1',
          endpoint: 'fsn1.your-objectstorage.com',
          forcePathStyle: true,
          publicBaseUrl: (b: string) => `https://${b}.fsn1.your-objectstorage.com`,
        },
  }))
}

/** A client whose policy calls fail the test: for buckets whose policy is not ensureBucket's to touch. */
const noPolicyCalls = {
  getBucketPolicy: async () => { throw new Error('the policy should not be read') },
  putBucketPolicy: async () => { throw new Error('the policy should not be written') },
}

describe('ensureBucket', () => {
  it('creates a bucket that does not exist', async () => {
    const created: string[] = []
    stubTsCloud({
      bucketExists: async () => false,
      createBucket: async (b: string) => { created.push(b) },
    })

    const result = await ensureBucket('example-archive')

    expect(result.status).toBe('created')
    expect(created).toEqual(['example-archive'])
    expect(result.publicUrl).toBe('https://example-archive.fsn1.your-objectstorage.com')
  })

  it('reports an existing bucket without creating it', async () => {
    let createCalls = 0
    stubTsCloud({
      bucketExists: async () => true,
      createBucket: async () => { createCalls++ },
    })

    expect((await ensureBucket('example-archive')).status).toBe('exists')
    expect(createCalls).toBe(0)
  })

  /**
   * Two instances booting at once both see "missing" and both create. The
   * loser of that race must not crash: the bucket it wanted now exists, which
   * is the outcome it asked for.
   */
  it('treats a lost creation race as success', async () => {
    stubTsCloud({
      bucketExists: async () => false,
      createBucket: async () => { throw new Error('BucketAlreadyOwnedByYou: already exists') },
    })

    expect((await ensureBucket('example-archive')).status).toBe('exists')
  })

  it('surfaces a real failure with the provider named', async () => {
    stubTsCloud({
      bucketExists: async () => false,
      createBucket: async () => { throw new Error('AccessDenied') },
    })

    expect(ensureBucket('example-archive')).rejects.toThrow(/hetzner.*AccessDenied/)
  })

  it('refuses an empty bucket name rather than asking the provider', async () => {
    stubTsCloud({
      bucketExists: async () => { throw new Error('should not be called') },
      createBucket: async () => {},
    })

    expect(ensureBucket('')).rejects.toThrow(/requires a bucket name/)
  })
})

/**
 * S3 answers plain HTTP unless the bucket's policy refuses it, and a
 * compliance scan of an AWS account tests every bucket for that policy
 * (stacksjs/stacks#3624).
 */
describe('ensureBucket on AWS', () => {
  const denyPlainHttp = {
    Sid: 'DenyInsecureTransport',
    Effect: 'Deny',
    Principal: '*',
    Action: 's3:*',
    Resource: ['arn:aws:s3:::example-archive', 'arn:aws:s3:::example-archive/*'],
    Condition: { Bool: { 'aws:SecureTransport': 'false' } },
  }

  it('makes a bucket it creates refuse requests made without TLS', async () => {
    const calls: string[] = []
    let policy: unknown
    stubTsCloud({
      bucketExists: async () => false,
      createBucket: async () => { calls.push('createBucket') },
      getBucketPolicy: async () => null,
      putBucketPolicy: async (bucket: string, document: unknown) => {
        calls.push(`putBucketPolicy ${bucket}`)
        policy = document
      },
    }, 'aws')

    const result = await ensureBucket('example-archive')

    expect(result.status).toBe('created')
    expect(result.provider).toBe('aws')
    expect(calls).toEqual(['createBucket', 'putBucketPolicy example-archive'])
    expect(policy).toEqual({ Version: '2012-10-17', Statement: [denyPlainHttp] })
  })

  it('leaves the policy of a bucket that was already there to its owner', async () => {
    stubTsCloud({ bucketExists: async () => true, createBucket: async () => {}, ...noPolicyCalls }, 'aws')

    expect((await ensureBucket('example-archive')).status).toBe('exists')
  })

  // The instance that won the race created the bucket, and writes its policy.
  it('leaves the policy to the instance that created the bucket, when two boot at once', async () => {
    stubTsCloud({
      bucketExists: async () => false,
      createBucket: async () => { throw new Error('BucketAlreadyOwnedByYou: already exists') },
      ...noPolicyCalls,
    }, 'aws')

    expect((await ensureBucket('example-archive')).status).toBe('exists')
  })

  it('says the bucket is still open when its policy cannot be written', async () => {
    stubTsCloud({
      bucketExists: async () => false,
      createBucket: async () => {},
      getBucketPolicy: async () => null,
      putBucketPolicy: async () => { throw new Error('AccessDenied') },
    }, 'aws')

    const error = await ensureBucket('example-archive').catch(e => e)

    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain('Could not make the bucket example-archive refuse requests made without TLS: AccessDenied')
    expect(error.message).toContain('s3:PutBucketPolicy')
    expect(error.message).toContain('created and is still open to plain HTTP')
  })
})

describe('ensureBucket on another provider', () => {
  it('leaves a bucket it creates as the provider made it', async () => {
    stubTsCloud({ bucketExists: async () => false, createBucket: async () => {}, ...noPolicyCalls })

    expect((await ensureBucket('example-archive')).status).toBe('created')
  })
})

describe('ensureConfiguredBuckets', () => {
  it('makes each bucket where its own disk looks for it, once', async () => {
    const { filesystems } = await import('@stacksjs/config')
    const config = filesystems as import('@stacksjs/types').FilesystemsConfig
    const before = { s3: config.s3, disks: config.disks }
    const asked: Record<string, unknown>[] = []
    mock.module('@stacksjs/ts-cloud', () => ({
      createObjectStorageClient: (options: Record<string, unknown>) => {
        asked.push(options)
        return { bucketExists: async () => true }
      },
      resolveObjectStorage: (options: { region?: string }) => ({ provider: 'aws', region: options.region ?? 'us-east-1', publicBaseUrl: (b: string) => b }),
    }))
    try {
      config.s3 = { bucket: 'uploads', region: 'us-west-2' }
      config.disks = {
        backups: { driver: 's3', bucket: 'backups', region: 'eu-central-1', credentials: { key: 'k', secret: 's' } },
        again: { driver: 's3', bucket: 'uploads', region: 'us-west-2' },
        minio: { driver: 's3', bucket: 'local', endpoint: 'https://minio.example.com/' },
        exports: { driver: 'local', root: 'exports' },
      }
      const results = await ensureConfiguredBuckets()
      expect(results.map(r => [r.bucket, r.region])).toEqual([['uploads', 'us-west-2'], ['backups', 'eu-central-1'], ['local', 'us-east-1']])
      expect(asked[1]).toEqual({ region: 'eu-central-1', credentials: { accessKeyId: 'k', secretAccessKey: 's' } })
      expect(asked[2]).toEqual({ endpoint: 'minio.example.com' })
    }
    finally {
      Object.assign(config, before)
    }
  })
})
