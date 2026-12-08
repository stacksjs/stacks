import type { TemplateBucketApi } from '../src/deploy/template-bucket'
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLOUDFORMATION_INLINE_TEMPLATE_BYTES, ensureTemplateBucket, templateBucketName } from '../src/deploy/template-bucket'

/**
 * The bucket a large CloudFormation template is uploaded to
 * (stacksjs/stacks#3624). It is created outside the stack, so nothing in the
 * template secures it: the deploy does, and these hold it to that against an
 * S3 that is a plain object in memory. Nothing here reaches AWS.
 */
const BUCKET = 'my-app-cf-templates-eu-west-1'

const DENY_PLAIN_HTTP = {
  Sid: 'DenyInsecureTransport',
  Effect: 'Deny',
  Principal: '*',
  Action: 's3:*',
  Resource: [`arn:aws:s3:::${BUCKET}`, `arn:aws:s3:::${BUCKET}/*`],
  Condition: { Bool: { 'aws:SecureTransport': 'false' } },
}

const VENDOR_READ = {
  Sid: 'VendorRead',
  Effect: 'Allow',
  Principal: { AWS: 'arn:aws:iam::111122223333:root' },
  Action: 's3:GetObject',
  Resource: `arn:aws:s3:::${BUCKET}/*`,
}

type Call = keyof TemplateBucketApi

function awsError(statusCode: number, code: string): Error {
  return Object.assign(new Error(`AWS API Error (${statusCode}): <Error><Code>${code}</Code></Error>`), { statusCode, code })
}

/** One bucket of an S3 held in memory, recording the calls made to it. */
function fakeS3(start: { exists: boolean, policy?: object | null }, failing: Partial<Record<Call, Error>> = {}) {
  const state = { exists: start.exists, policy: start.policy ?? null as object | null }
  const calls: Call[] = []

  function called(call: Call, bucket: string): void {
    expect(bucket).toBe(BUCKET)
    calls.push(call)
    const failure = failing[call]
    if (failure) throw failure
  }

  const s3: TemplateBucketApi = {
    async headBucket(bucket) {
      called('headBucket', bucket)
      return { exists: state.exists }
    },
    async createBucket(bucket) {
      called('createBucket', bucket)
      state.exists = true
    },
    async getBucketPolicy(bucket) {
      called('getBucketPolicy', bucket)
      return state.policy
    },
    async putBucketPolicy(bucket, policy) {
      called('putBucketPolicy', bucket)
      state.policy = typeof policy === 'string' ? JSON.parse(policy) : policy
    },
  }

  return { s3, calls, state }
}

describe('ensureTemplateBucket', () => {
  it('creates a missing bucket, then makes it refuse plain HTTP', async () => {
    const { s3, calls, state } = fakeS3({ exists: false })

    expect(await ensureTemplateBucket(s3, BUCKET)).toBe('created')

    expect(calls).toEqual(['headBucket', 'createBucket', 'getBucketPolicy', 'putBucketPolicy'])
    expect(state.policy).toEqual({ Version: '2012-10-17', Statement: [DENY_PLAIN_HTTP] })
  })

  it('brings a bucket an earlier version made into line, keeping the statements it has', async () => {
    const { s3, calls, state } = fakeS3({ exists: true, policy: { Version: '2012-10-17', Statement: [VENDOR_READ] } })

    expect(await ensureTemplateBucket(s3, BUCKET)).toBe('exists')

    expect(calls).toEqual(['headBucket', 'getBucketPolicy', 'putBucketPolicy'])
    expect(state.policy).toEqual({ Version: '2012-10-17', Statement: [VENDOR_READ, DENY_PLAIN_HTTP] })
  })

  it('writes nothing to a bucket that already refuses plain HTTP', async () => {
    const { s3, calls } = fakeS3({ exists: true, policy: { Version: '2012-10-17', Statement: [DENY_PLAIN_HTTP] } })

    expect(await ensureTemplateBucket(s3, BUCKET)).toBe('exists')

    expect(calls).toEqual(['headBucket', 'getBucketPolicy'])
  })

  /**
   * Two deploys of one project starting together both see the bucket missing
   * and both create it. The second create is refused because the first one
   * won, and the bucket it wanted is there.
   */
  it('takes a bucket a deploy running at the same moment made as there', async () => {
    const { s3, calls, state } = fakeS3({ exists: false }, { createBucket: awsError(409, 'BucketAlreadyOwnedByYou') })

    expect(await ensureTemplateBucket(s3, BUCKET)).toBe('exists')

    expect(calls).toEqual(['headBucket', 'createBucket', 'getBucketPolicy', 'putBucketPolicy'])
    expect(state.policy).toEqual({ Version: '2012-10-17', Statement: [DENY_PLAIN_HTTP] })
  })

  it('stops before creating anything when the bucket cannot be read', async () => {
    const { s3, calls } = fakeS3({ exists: true }, { headBucket: awsError(403, 'Forbidden') })

    await expect(ensureTemplateBucket(s3, BUCKET)).rejects.toThrow('403')

    expect(calls).toEqual(['headBucket'])
  })

  it('stops when the bucket cannot be created, and writes no policy', async () => {
    const { s3, calls } = fakeS3({ exists: false }, { createBucket: awsError(403, 'AccessDenied') })

    await expect(ensureTemplateBucket(s3, BUCKET)).rejects.toThrow('AccessDenied')

    expect(calls).toEqual(['headBucket', 'createBucket'])
  })

  it('stops when the policy cannot be written, naming what the credentials need', async () => {
    const { s3 } = fakeS3({ exists: true }, { putBucketPolicy: awsError(403, 'AccessDenied') })

    await expect(ensureTemplateBucket(s3, BUCKET)).rejects.toThrow(
      `Could not make the bucket ${BUCKET} refuse requests made without TLS`,
    )
    await expect(ensureTemplateBucket(s3, BUCKET)).rejects.toThrow('s3:PutBucketPolicy')
  })
})

describe('the template bucket', () => {
  // The name deployed projects already have a bucket under. Another name
  // would leave that bucket behind and create a second one.
  it('keeps the name it has always had', () => {
    expect(templateBucketName('my-app', 'eu-west-1')).toBe(BUCKET)
  })

  it('is used past the size CloudFormation takes in the request', () => {
    expect(CLOUDFORMATION_INLINE_TEMPLATE_BYTES).toBe(51200)
  })
})

describe('the deploy action', () => {
  const source = readFileSync(join(import.meta.dir, '../src/deploy/stack.ts'), 'utf8')

  it('secures the bucket before the template goes into it', () => {
    const secured = source.indexOf('await ensureTemplateBucket(s3, templateBucket)')
    const uploaded = source.indexOf('body: templateBody,')
    expect(secured).toBeGreaterThan(-1)
    expect(uploaded).toBeGreaterThan(secured)
  })

  it('no longer creates the bucket itself, with nothing set on it', () => {
    expect(source).not.toContain('CreateBucketConfiguration')
    expect(source).not.toContain('-cf-templates-')
  })
})
