/**
 * The bucket a deploy uploads its CloudFormation template to.
 *
 * CloudFormation takes a template in the request up to 51,200 bytes; a larger
 * one has to be read from S3. The deploy keeps one bucket for that per project
 * and region. It sits outside the stack, since a stack cannot hold the bucket
 * its own template is read from.
 *
 * The bucket used to be created with nothing set on it. It is a bucket in the
 * account like any other, and a compliance scan tests every one of them, so
 * it refuses requests made without TLS as the stack's own buckets do
 * (stacksjs/stacks#3624). The policy is checked on every deploy that uses the
 * bucket, which is what brings one made by an earlier version into line.
 */
import type { S3Client } from '@stacksjs/ts-cloud'

/** The largest template CloudFormation takes in the request itself, in bytes. */
export const CLOUDFORMATION_INLINE_TEMPLATE_BYTES = 51200

/** The S3 calls it makes, so a test can pass a fake. */
export type TemplateBucketApi = Pick<S3Client, 'headBucket' | 'createBucket' | 'getBucketPolicy' | 'putBucketPolicy'>

/** The name of a project's template bucket in a region. */
export function templateBucketName(projectName: string, region: string): string {
  return `${projectName}-cf-templates-${region}`
}

/**
 * Make sure the template bucket exists and refuses requests made without TLS.
 *
 * @returns whether this call created the bucket or found it there.
 * @throws when the bucket cannot be read (S3 names are global, so the name may
 *   belong to another account), cannot be created, or its policy cannot be
 *   written. A template is not uploaded to a bucket that could not be secured.
 */
export async function ensureTemplateBucket(s3: TemplateBucketApi, bucket: string): Promise<'created' | 'exists'> {
  let status: 'created' | 'exists' = 'exists'

  if (!(await s3.headBucket(bucket)).exists) {
    try {
      await s3.createBucket(bucket)
      status = 'created'
    }
    catch (error) {
      // A deploy running at the same moment made it first. The bucket is
      // there, which is all this asked for.
      if (!isAlreadyOwned(error))
        throw error
    }
  }

  // Loaded here, as the deploy action loads ts-cloud: only when it deploys.
  const { ensureBucketRequiresTls } = await import('@stacksjs/ts-cloud')
  await ensureBucketRequiresTls(s3, bucket)
  return status
}

function isAlreadyOwned(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown, message?: unknown }
  return `${code ?? ''} ${message ?? ''}`.includes('BucketAlreadyOwnedByYou')
}
