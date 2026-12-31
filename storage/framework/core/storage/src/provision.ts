import type { ObjectStorageProvider } from '@stacksjs/ts-cloud'
import type { FilesystemsS3Disk } from '@stacksjs/types'

/**
 * Bucket provisioning.
 *
 * An app that writes to object storage should not fail on its first upload
 * because nobody created the bucket by hand, and it should not require a
 * separate infrastructure step for something the app already knows the name of.
 * Vapor provisions the bucket as part of deploying; this is the same idea,
 * available both as an explicit call and as an on-demand check before a write.
 *
 * Creation is deliberately *not* implicit on every write. `ensureBucket` is
 * cheap but not free, and silently creating buckets from a typo'd config name
 * is how an account ends up with a dozen near-identical buckets and data
 * spread across them. Apps opt in via `filesystems.autoCreateBuckets`.
 */

export interface ProvisionOptions {
  /** Provider to talk to. Defaults to the resolved object-storage provider. */
  provider?: ObjectStorageProvider
  /** Region / location slug. Provider default when omitted. */
  region?: string
  /** Endpoint host override, no scheme. */
  endpoint?: string
  /** Explicit credentials; otherwise resolved from the provider's env vars. */
  credentials?: { accessKeyId: string, secretAccessKey: string }
  /** Canned ACL for a newly created bucket. Defaults to private. */
  acl?: string
}

export interface ProvisionResult {
  bucket: string
  /** `created` when this call made it, `exists` when it was already there. */
  status: 'created' | 'exists'
  provider: ObjectStorageProvider
  region: string
  endpoint?: string
  publicUrl: string
}

/**
 * Make sure `bucket` exists, creating it if it does not.
 *
 * Idempotent: an existing bucket is reported rather than treated as an error,
 * so this is safe to call on every deploy and on every boot.
 *
 * On AWS a bucket it creates gets a policy that denies requests made without
 * TLS, and the call fails if that policy cannot be written. A bucket that was
 * already there is left as it is: its policy is its owner's.
 */
export async function ensureBucket(bucket: string, options: ProvisionOptions = {}): Promise<ProvisionResult> {
  if (!bucket)
    throw new Error('ensureBucket requires a bucket name.')

  const { createObjectStorageClient, ensureBucketRequiresTls, resolveObjectStorage } = await import('@stacksjs/ts-cloud')

  const resolved = resolveObjectStorage(options)
  const client = createObjectStorageClient(options)

  const base = {
    bucket,
    provider: resolved.provider,
    region: resolved.region,
    endpoint: resolved.endpoint,
    publicUrl: resolved.publicBaseUrl(bucket),
  }

  if (await client.bucketExists(bucket))
    return { ...base, status: 'exists' }

  // A bucket created by this account between the check and the create is a
  // success, not a collision: two app instances booting at once should not
  // make one of them crash. On AWS S3, `BucketAlreadyExists` means a DIFFERENT
  // AWS account owns the globally-namespaced bucket name and MUST fail loudly
  // rather than masking foreign bucket ownership.
  try {
    await client.createBucket(bucket, { acl: options.acl ?? 'private' })
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    if (resolved.provider === 'aws') {
      if (/BucketAlreadyOwnedByYou/i.test(message))
        return { ...base, status: 'exists' }
      if (/BucketAlreadyExists/i.test(message))
        throw new Error(`Could not create bucket "${bucket}" on aws: bucket name is already owned by another account (${message})`)
    }
    else if (/BucketAlreadyOwnedByYou|BucketAlreadyExists|already exists/i.test(message)) {
      return { ...base, status: 'exists' }
    }

    throw new Error(`Could not create bucket "${bucket}" on ${resolved.provider}: ${message}`)
  }

  // S3 answers plain HTTP unless the bucket's policy refuses it, and a
  // compliance scan of an AWS account tests every bucket for that policy
  // (stacksjs/stacks#3624). A bucket on another provider is left as its
  // provider made it.
  if (resolved.provider === 'aws') {
    try {
      await ensureBucketRequiresTls(client, bucket)
    }
    catch (error) {
      // The bucket is there now, and the next call will report it as existing
      // without looking at its policy, so this is the one place to say it.
      throw new Error(`${error instanceof Error ? error.message : String(error)} The bucket was created and is still open to plain HTTP: add the statement to its policy, or delete the bucket and call ensureBucket again.`)
    }
  }

  return { ...base, status: 'created' }
}

type ConfiguredBucket = Pick<FilesystemsS3Disk, 'bucket' | 'region' | 'endpoint' | 'credentials'>

/** How a configured disk's bucket is reached. The provider takes an endpoint as a host, and a disk writes a URL. */
function bucketOptions({ region, endpoint, credentials }: ConfiguredBucket): ProvisionOptions {
  return {
    ...(region ? { region } : {}),
    ...(endpoint ? { endpoint: endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '') } : {}),
    ...(credentials
      ? { credentials: 'key' in credentials ? { accessKeyId: credentials.key, secretAccessKey: credentials.secret } : credentials }
      : {}),
  }
}

/**
 * Ensure every bucket the app's filesystem config names.
 *
 * Reads `filesystems.s3.bucket` plus any bucket named by a configured disk, so
 * a deploy provisions what the app is actually configured to use rather than a
 * list maintained separately.
 */
export async function ensureConfiguredBuckets(options: ProvisionOptions = {}): Promise<ProvisionResult[]> {
  const { filesystems } = await import('@stacksjs/config')

  // By bucket, so one that several disks share is made once. Each is made where
  // its own disk looks for it: a bucket in another region is a redirect, not a
  // bucket (stacksjs/stacks#3743).
  const buckets = new Map<string, ProvisionOptions>()
  const add = (disk: ConfiguredBucket): void => {
    if (disk.bucket && !buckets.has(disk.bucket))
      buckets.set(disk.bucket, { ...bucketOptions(disk), ...options })
  }

  if (filesystems?.s3)
    add(filesystems.s3)

  for (const disk of Object.values(filesystems?.disks ?? {})) {
    if (disk?.driver === 's3')
      add(disk)
  }

  const results: ProvisionResult[] = []
  for (const [bucket, reach] of buckets)
    results.push(await ensureBucket(bucket, reach))

  return results
}
