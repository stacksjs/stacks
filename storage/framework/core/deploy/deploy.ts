/**
 * Frontend Deployment Module
 *
 * Handles deployment of frontend applications to AWS using ts-cloud.
 * Replaces aws-cli and aws-sdk with native TypeScript implementation.
 */

import { S3Client, AWSCloudFrontClient as CloudFrontClient } from '@stacksjs/ts-cloud'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import type { CloudConfig } from '@stacksjs/ts-cloud'

async function loadCloudConfig(projectRoot = process.cwd()): Promise<CloudConfig> {
  // Prefer the project's config/cloud.ts when present, then fall back to @stacksjs/config.
  const localCloudPath = join(projectRoot, 'config', 'cloud.ts')

  if (existsSync(localCloudPath)) {
    const mod = await import(localCloudPath) as { tsCloud?: CloudConfig, default?: CloudConfig }
    if (mod.tsCloud)
      return mod.tsCloud
    if (mod.default)
      return mod.default
  }

  try {
    const cfgMod = await import('@stacksjs/config') as unknown as {
      cloud?: CloudConfig
      config?: { cloud?: CloudConfig }
      overridesReady?: Promise<unknown>
    }
    await cfgMod.overridesReady?.catch(() => {})
    const resolved = cfgMod.cloud ?? cfgMod.config?.cloud
    if (resolved)
      return resolved
  }
  catch {
    // Fall through to error below
  }

  throw new Error(`Unable to load cloud config from ${localCloudPath} or @stacksjs/config`)
}

/**
 * Parse a command string into an argv array, respecting single quotes,
 * double quotes, and backslash escapes.
 */
export function parseCommandArgs(command: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '\'' | '"' | null = null
  let tokenStarted = false

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!

    if (quote === '\'') {
      if (ch === '\'')
        quote = null
      else
        current += ch
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      }
      else if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]!

        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next
          i++
        }
        else {
          current += ch
        }
      }
      else {
        current += ch
      }
      continue
    }

    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current)
        current = ''
        tokenStarted = false
      }
      continue
    }

    if (ch === '\'' || ch === '"') {
      quote = ch
      tokenStarted = true
      continue
    }

    if (ch === '\\' && i + 1 < command.length) {
      current += command[++i]!
      tokenStarted = true
      continue
    }

    current += ch
    tokenStarted = true
  }

  if (quote !== null)
    throw new Error(`Unterminated ${quote === '\'' ? 'single' : 'double'} quote in command: ${command}`)

  if (tokenStarted)
    args.push(current)

  return args
}

export interface DeployOptions {
  environment: string
  region: string
  buildDir?: string
  bucket?: string
  distribution?: string
}

/**
 * Deploy frontend application to S3 and CloudFront
 */
export async function deployFrontend(options: DeployOptions): Promise<void> {
  const {
    environment,
    region,
    buildDir = 'dist',
    bucket,
    distribution,
  } = options

  console.log('📦 Loading configuration...')

  const projectRoot = process.cwd()
  const cloudConfig = await loadCloudConfig(projectRoot)
  const envConfig = cloudConfig.environments?.[environment]

  if (!envConfig) {
    throw new Error(`Environment "${environment}" not found in cloud.config.ts`)
  }

  // Determine build directory
  const buildPath = join(projectRoot, buildDir)

  if (!existsSync(buildPath)) {
    throw new Error(`Build directory not found: ${buildPath}. Please build your frontend first.`)
  }

  console.log(`   Build directory: ${buildPath}`)

  // Initialize AWS clients
  const s3 = new S3Client(region)
  const cloudfront = new CloudFrontClient()

  // Determine bucket name
  const bucketName = bucket || Object.entries(cloudConfig.infrastructure?.storage || {}).find(([_, b]) => b.website)?.[0]
  if (!bucketName) {
    throw new Error('No S3 bucket specified. Either pass --bucket or configure a website bucket in cloud.config.ts')
  }

  const fullBucketName = `${cloudConfig.project.slug}-${environment}-${bucketName}`

  console.log(`\n📤 Uploading to S3...`)
  console.log(`   Bucket: ${fullBucketName}`)

  // Check if bucket exists
  const bucketExists = await s3.bucketExists(fullBucketName)

  if (!bucketExists) {
    console.log(`   ⚠️  Bucket does not exist. You may need to deploy infrastructure first.`)
    throw new Error(`Bucket ${fullBucketName} does not exist`)
  }

  // Sync build directory to S3 (do not mark HTML entrypoints immutable for 1 year).
  // Omit deprecated `public-read` ACL so modern BucketOwnerEnforced S3 buckets
  // with OAC/CloudFront do not fail with AccessControlListNotSupported.
  await s3.sync({
    source: buildPath,
    bucket: fullBucketName,
    cacheControl: 'public, max-age=31536000, immutable',
    exclude: ['*.html'],
    delete: true, // Delete files not in source
  })
  await s3.sync({
    source: buildPath,
    bucket: fullBucketName,
    cacheControl: 'no-cache, must-revalidate',
    include: ['*.html'],
  })

  console.log(`   ✅ Files uploaded successfully`)

  // Invalidate CloudFront cache if distribution is configured
  if (cloudConfig.infrastructure?.cdn && Object.keys(cloudConfig.infrastructure.cdn).length > 0) {
    console.log(`\n🔄 Invalidating CloudFront cache...`)

    try {
      const distributionId = distribution || await findDistribution(cloudfront, fullBucketName)

      if (distributionId) {
        await cloudfront.createInvalidation({
          distributionId,
          paths: ['/*'],
        })
        console.log(`   ✅ Cache invalidated`)
      } else {
        console.log(`   ⚠️  No CloudFront distribution found`)
      }
    } catch (error) {
      console.warn(`   ⚠️  CloudFront invalidation skipped:`, error)
    }
  }

  console.log(`\n🎉 Frontend deployed successfully!`)

  // Show deployment URL
  const cdnConfig = cloudConfig.infrastructure?.cdn ? Object.values(cloudConfig.infrastructure.cdn)[0] : null

  if (cdnConfig) {
    console.log(`   URL: https://${cdnConfig.customDomain || fullBucketName}`)
  } else {
    console.log(`   Bucket: https://${fullBucketName}.s3.${region}.amazonaws.com/index.html`)
  }
}

/**
 * Exact bucket-origin matcher so `my-app` never matches `my-app-staging.s3...`.
 */
export function matchesBucketOriginDomain(domainName: string | undefined, bucketName: string): boolean {
  if (!domainName) return false

  const lower = domainName.toLowerCase()
  const target = bucketName.toLowerCase()
  return lower === `${target}.s3.amazonaws.com`
    || lower.startsWith(`${target}.s3.`)
    || lower.startsWith(`${target}.s3-website.`)
    || lower.startsWith(`${target}.s3-website-`)
}

/**
 * Find CloudFront distribution for a bucket
 */
async function findDistribution(cloudfront: CloudFrontClient, bucketName: string): Promise<string | null> {
  try {
    const distributions = await cloudfront.listDistributions()

    // Find distribution whose S3 origin domain matches the exact bucket hostname
    const distribution = distributions.find((dist: any) => {
      const originItems: Array<{ DomainName?: string }> = dist.Origins?.Items ?? dist.origins ?? []
      return originItems.some(origin => matchesBucketOriginDomain(origin.DomainName, bucketName))
    })

    return distribution?.Id || null
  } catch {
    return null
  }
}

/**
 * Build frontend before deployment
 */
export async function buildFrontend(buildCommand: string = 'bun run build'): Promise<void> {
  console.log('🔨 Building frontend...')
  console.log(`   Command: ${buildCommand}\n`)

  const argv = parseCommandArgs(buildCommand)
  if (argv.length === 0)
    throw new Error('Build command must not be empty')

  const proc = Bun.spawn(argv, {
    stdout: 'inherit',
    stderr: 'inherit',
  })

  const exitCode = await proc.exited

  if (exitCode !== 0) {
    throw new Error(`Build failed with exit code ${exitCode}`)
  }

  console.log('   ✅ Build completed')
}

/**
 * Build and deploy frontend
 */
export async function buildAndDeploy(options: DeployOptions & { buildCommand?: string }): Promise<void> {
  const { buildCommand, ...deployOptions } = options

  await buildFrontend(buildCommand)
  await deployFrontend(deployOptions)
}
