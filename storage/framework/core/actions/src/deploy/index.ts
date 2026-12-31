import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import process from 'node:process'
import { runCommand, spinner } from '@stacksjs/cli'
import { config } from '@stacksjs/config'
import { path as p } from '@stacksjs/path'
import { storage } from '@stacksjs/storage'
import { ExitCode } from '@stacksjs/types'
import { assertPublicationAllowed } from '../publication-preflight'
import { deployedImage } from './container-image'
import { runAfterDeployHook, runBeforeDeployHook } from './hooks'
import { cloudDeploymentMode, cloudFormationDeployProblem } from './mode'
import { staticCacheControl } from './static-assets'

await assertPublicationAllowed({ cwd: p.projectPath(), channel: 'web' })

// This action deploys a serverless CloudFormation stack and nothing else. A
// server-mode project deploys through `buddy deploy`'s box pipeline; reaching
// here with one is a routing bug, and continuing would provision an instance
// that runs none of the project. Refuse before anything is built or created.
{
  const cloudConfigModule = await import(p.projectPath('config/cloud')).catch(() => undefined)
  const tsCloud = cloudConfigModule?.tsCloud
  const problem = cloudFormationDeployProblem(tsCloud?.cloud?.provider, cloudDeploymentMode(tsCloud))
  if (problem) {
    console.error(`✗ ${problem}`)
    process.exit(ExitCode.FatalError)
  }
}

// Use console.log for clean output
const log = {
  debug: (...args: unknown[]) => {
    if (process.argv.includes('--verbose') || process.argv.includes('-v')) {
      console.log('🔍', ...args)
    }
  },
  success: (...args: unknown[]) => console.log('✓', ...args),
  error: (...args: unknown[]) => console.error('✗', ...args),
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String((err as { message?: unknown } | null | undefined)?.message ?? err)
}

function errStack(err: unknown): string | undefined {
  return err instanceof Error ? err.stack : undefined
}

// Check if verbose mode is enabled via CLI args
const isVerbose = process.argv.includes('--verbose') || process.argv.includes('-v')
const allowPartial = process.argv.includes('--allow-partial')
const deployStepFailures: string[] = []

function cloudFrontCallerReference(prefix = ''): string {
  const suffix = randomUUID().slice(0, 8)
  return prefix ? `${prefix}-${Date.now()}-${suffix}` : `${Date.now()}-${suffix}`
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.otf': 'font/otf',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.xml': 'application/xml',
  '.txt': 'text/plain',
}

function getMimeType(filePath: string): string {
  const dotIndex = filePath.lastIndexOf('.')
  const ext = dotIndex >= 0 ? filePath.slice(dotIndex).toLowerCase() : ''
  return MIME_TYPES[ext] || 'application/octet-stream'
}

async function traverseDirectory(
  dir: string,
  callback: (filePath: string, relativePath: string) => Promise<void>,
  prefix = '',
  skipPatterns = ['.DS_Store'],
): Promise<void> {
  const { readdirSync, statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const items = readdirSync(dir)

  for (const item of items) {
    if (skipPatterns.includes(item)) continue

    const filePath = join(dir, item)
    const key = prefix ? `${prefix}/${item}` : item

    if (statSync(filePath).isDirectory()) {
      await traverseDirectory(filePath, callback, key, skipPatterns)
    } else {
      await callback(filePath, key)
    }
  }
}

/**
 * Get the STX signals client-side runtime script.
 * Dynamically imports from the stx package to get the full signals runtime
 * with state(), derived(), effect(), @model, @show, @text, @class, :bind, @event support.
 */
async function withS3Retry<T>(fn: () => Promise<T>, label = 's3 operation'): Promise<T> {
  const maxRetries = 3

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error: unknown) {
      if (attempt >= maxRetries) throw error

      const delay = Math.min(500 * 2 ** attempt + Math.random() * 200, 5000)
      if (isVerbose) log.debug(`  Retrying ${label} (attempt ${attempt + 2}/${maxRetries + 1}) in ${Math.round(delay)}ms...`)
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }

  throw new Error(`${label} failed after ${maxRetries + 1} attempts`) // unreachable but satisfies TS
}

// A present hook is a gate, including its imports and default-export form.
// Run it before this action builds or changes deployment infrastructure.
const hookEnvironment = process.env.APP_ENV || process.env.NODE_ENV || 'production'
const { stacksCloudRegion: hookRegion } = await import('@stacksjs/cloud')
await runBeforeDeployHook(p.projectPath(), { environment: hookEnvironment, region: await hookRegion(undefined, hookEnvironment) })

// Build framework - show output so user knows it's working
const frameworkBuildSpinner = spinner('Building framework...')
frameworkBuildSpinner.start()
// The spinner used to succeed on whatever the build did, because the result
// was discarded: a framework build that failed still printed "Framework built"
// and the deploy carried on and shipped the previous build's artifacts.
const frameworkBuilt = await runCommand('bun run build', {
  cwd: p.frameworkPath('core'),
  quiet: false, // Always show build output so it doesn't appear stuck
})

if (frameworkBuilt.isErr) {
  frameworkBuildSpinner.fail('Framework build failed - see the output above')
  process.exit(ExitCode.FatalError)
}

frameworkBuildSpinner.succeed('Framework built')

// Build documentation with BunPress
const docsDir = p.projectPath('docs')
const docsBuildDir = p.projectPath('dist/docs/.bunpress')

if (storage.hasFiles(docsDir)) {
  const docsSpinner = spinner('Building documentation with BunPress...')
  docsSpinner.start()

  try {
    const { rm } = await import('node:fs/promises')
    const installedBunpressCli = p.projectPath('node_modules/@stacksjs/bunpress/dist/bin/cli.js')
    const hasInstalledBunpress = await Bun.file(installedBunpressCli).exists()
    const bunpressArgs = hasInstalledBunpress
      ? ['bun', installedBunpressCli, 'build', '--dir', docsDir, '--outdir', p.projectPath('dist/docs')]
      : ['bunx', '@stacksjs/bunpress@0.1.5', 'build', '--dir', './docs', '--outdir', './dist/docs']

    // Always clear the old .bunpress output first so route shape changes cannot
    // leave stale pages behind in production.
    await rm(docsBuildDir, { recursive: true, force: true })
    const docsProc = Bun.spawnSync(bunpressArgs, {
      cwd: p.projectPath(),
      stdout: isVerbose ? 'inherit' : 'pipe',
      stderr: isVerbose ? 'inherit' : 'pipe',
    })

    if (docsProc.exitCode !== 0) {
      const stderrText = new TextDecoder().decode(docsProc.stderr).trim()
      throw new Error(stderrText || `BunPress exited with code ${docsProc.exitCode}`)
    }

    docsSpinner.succeed('Documentation built with BunPress')
  } catch (docsError: unknown) {
    docsSpinner.fail(`Documentation build failed: ${errMsg(docsError)}`)
    deployStepFailures.push(`Documentation build failed: ${errMsg(docsError)}`)
    // The pages it got to before it failed are not the documentation.
    rmSync(docsBuildDir, { recursive: true, force: true })
    if (isVerbose) log.debug('To build docs manually: bunx @stacksjs/bunpress build --dir ./docs --outdir ./dist/docs')
  }
} else {
  if (isVerbose) log.debug('No docs directory found, skipping documentation build')
}

// Views are served via STX at runtime (SSR) — no pre-build step needed.
// Static site generation (SSG) can be added here in the future if required.
if (isVerbose) log.debug('Skipping views build (vite-config not configured)')

// await runCommand('bun run build-edge', {
//   cwd: p.corePath('cloud'),
// })

// Build the server and package it for the container image. Every deploy that
// gets this far is serverless (see the mode guard at the top of this file).
{
  const { cpSync, existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const serverDir = p.frameworkPath('server')
  if (!existsSync(join(serverDir, 'build.ts'))) {
    const packagedServer = join(p.defaultsPackagePath(), 'project/storage/framework/server')
    if (existsSync(join(packagedServer, 'build.ts')))
      cpSync(packagedServer, serverDir, { recursive: true })
  }

  const serverSpinner = spinner('Building server...')
  serverSpinner.start()
  const serverBuilt = await runCommand('bun build.ts', {
    cwd: serverDir,
    quiet: !isVerbose,
  })
  if (serverBuilt.isErr) {
    serverSpinner.fail('Server build failed - rerun with --verbose to see its output')
    process.exit(ExitCode.FatalError)
  }
  serverSpinner.succeed('Server built')

  const packageSpinner = spinner('Packaging for deployment...')
  packageSpinner.start()
  const packaged = await runCommand('bun zip.ts', {
    cwd: p.corePath('cloud'),
    quiet: !isVerbose,
  })
  if (packaged.isErr) {
    packageSpinner.fail('Packaging failed - rerun with --verbose to see its output')
    process.exit(ExitCode.FatalError)
  }
  packageSpinner.succeed('Package ready')
}

// Load AWS credentials from environment-specific .env file if not already set
if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
  const { existsSync, readFileSync } = await import('node:fs')
  const environment = process.env.APP_ENV || process.env.NODE_ENV || 'production'

  // Try environment-specific file first (e.g., .env.staging, .env.production)
  const { decryptEnvValue, environmentFileName } = await import('@stacksjs/env')
  const envFiles = [
    p.projectPath(environmentFileName(environment, p.projectPath())),
    p.projectPath('.env'),
  ]

  for (const envPath of envFiles) {
    if (existsSync(envPath)) {
      const content = readFileSync(envPath, 'utf-8')

      for (const line of content.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.startsWith('#') || !trimmed.includes('=')) continue

        const eqIndex = trimmed.indexOf('=')
        const key = trimmed.slice(0, eqIndex).trim()
        let value = trimmed.slice(eqIndex + 1).trim()
        // Strip surrounding quotes
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1)
        }
        // Decrypt dotenvx-encrypted values or skip if undecryptable (never leak raw `encrypted:` ciphertext into AWS creds)
        if (value.startsWith('encrypted:') || value.startsWith('enc:')) {
          const decrypted = decryptEnvValue(value, { env: environment, cwd: p.projectPath() })

          if (decrypted === undefined) {
            if (isVerbose) log.debug(`Skipping undecryptable encrypted value for ${key} in ${envPath}`)
            continue
          }

          value = decrypted
        }

        if (key === 'AWS_ACCESS_KEY_ID' && value) process.env.AWS_ACCESS_KEY_ID = value
        else if (key === 'AWS_SECRET_ACCESS_KEY' && value) process.env.AWS_SECRET_ACCESS_KEY = value
        else if (key === 'AWS_REGION' && value && !process.env.AWS_REGION) process.env.AWS_REGION = value
        else if (key === 'AWS_ACCOUNT_ID' && value && !process.env.AWS_ACCOUNT_ID) process.env.AWS_ACCOUNT_ID = value
        // Also load MAIL_PASSWORD_* for SMTP proxy deployment
        else if (key.startsWith('MAIL_PASSWORD_') && value && !process.env[key]) process.env[key] = value
      }

      if (isVerbose) log.debug(`Loaded AWS credentials from ${envPath}`)
      break // Stop after loading the first existing file
    }
  }
}

// Use ts-cloud deployment instead of CDK
try {
  const { deployStack, deployFrontend: _deployFrontend } = await import('./stack')

  const environment = process.env.APP_ENV || process.env.NODE_ENV || 'production'
  // AWS_REGION, else the region config/cloud.ts declares - the one ts-cloud
  // puts the stack's subnets in - rather than a literal us-east-1.
  const { deployedStackName, stacksCloudRegion } = await import('@stacksjs/cloud')
  const region = await stacksCloudRegion(undefined, environment)
  // The stack deployStack() creates or updates, for this environment.
  const { CloudFormationClient: StackClient } = await import('@stacksjs/ts-cloud')
  const cloudStackName = await deployedStackName(new StackClient(region), undefined, environment)

  const cloudConfigModule = await import(p.projectPath('config/cloud'))
  const projectName = cloudConfigModule?.tsCloud?.project?.name || cloudConfigModule?.tsCloud?.project?.slug || 'stacks'

  // Build and push the container image before deploying infrastructure.
  let containerImage: string
  {
    console.log('')
    console.log('Serverless deployment mode detected')
    console.log('Building and pushing container image...')
    console.log('')

    // Get AWS account ID for ECR
    const accountId = process.env.AWS_ACCOUNT_ID || await getAwsAccountId(region)

    // Validate account ID before proceeding
    if (!accountId || accountId.length < 10) {
      throw new Error(
        `Invalid AWS Account ID: "${accountId || '(empty)'}"\n` +
        `Set AWS_ACCOUNT_ID in your .env file or ensure valid AWS credentials are configured.`
      )
    }

    // A tag of its own, so the stack names exactly this image and rolls to it.
    const { repository: repoName, uri: imageTag } = deployedImage({ accountId, region, projectName, environment, tag: `${Date.now()}-${randomUUID().slice(0, 8)}` })
    if (!/^[a-z0-9._:/-]+$/i.test(imageTag)) {
      throw new Error(`Invalid Docker image tag: "${imageTag}"`)
    }

    if (isVerbose) log.debug(`Container image: ${imageTag}`)

    // Step 1: Verify ECR credentials (actual login happens before push)
    if (isVerbose) log.debug('ECR credentials will be validated before push...')

    // Step 2: Build Docker image
    const buildSpinner = spinner('Building Docker image...')
    buildSpinner.start()

    try {
      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execFileAsync = promisify(execFile)

      const { stdout, stderr } = await execFileAsync('docker', ['build', '--platform', 'linux/amd64', '-t', imageTag, '-f', 'Dockerfile', '.'], {
        cwd: p.projectPath(),
        env: process.env,
        maxBuffer: 1024 * 1024 * 10, // 10MB buffer for Docker output
        timeout: 15 * 60 * 1000, // 15 minute timeout for Docker build
      })
      if (isVerbose && stdout) log.debug(stdout)
      if (isVerbose && stderr) log.debug(stderr)
      buildSpinner.succeed(`Docker image built: ${imageTag}`)
    } catch (error: unknown) {
      buildSpinner.fail('Docker build failed')
      if (isVerbose) log.debug(`Docker build error: ${errMsg(error)}`)
      throw error
    }

    // Step 3: Ensure ECR repository exists (create if needed)
    const repoSpinner = spinner('Checking ECR repository...')
    repoSpinner.start()

    try {
      const { ECRClient } = await import('@stacksjs/ts-cloud')
      const ecr = new ECRClient(region)

      // Check if repository exists
      try {
        await ecr.describeRepositories({ repositoryNames: [repoName] })
        repoSpinner.succeed(`ECR repository exists: ${repoName}`)
      } catch (err: unknown) {
        // Repository doesn't exist, create it
        const errCode = (err as { code?: unknown } | null | undefined)?.code

        if (errCode === 'RepositoryNotFoundException' || errMsg(err).includes('RepositoryNotFoundException')) {
          repoSpinner.text = `Creating ECR repository: ${repoName}...`
          await ecr.createRepository({
            repositoryName: repoName,
            imageScanningConfiguration: { scanOnPush: true },
            imageTagMutability: 'MUTABLE',
          })
          repoSpinner.succeed(`ECR repository created: ${repoName}`)
        } else {
          throw err
        }
      }
    } catch (error: unknown) {
      repoSpinner.fail('ECR repository check failed')
      if (isVerbose) log.debug(`ECR repository error: ${errMsg(error)}`)
      throw error
    }

    // Step 4: Re-authenticate to ECR immediately before push
    const authSpinner = spinner('Authenticating to ECR...')
    authSpinner.start()

    try {
      const { ECRClient } = await import('@stacksjs/ts-cloud')
      const ecr = new ECRClient(region)

      // Get ECR authorization token
      const authData = await ecr.getAuthorizationToken()
      const token = authData.authorizationData?.[0]

      if (!token?.authorizationToken) {
        throw new Error('No authorization token received from ECR')
      }

      // Decode base64 token (format: AWS:password)
      const decoded = Buffer.from(token.authorizationToken, 'base64').toString('utf-8')
      const colonIndex = decoded.indexOf(':')
      if (colonIndex === -1) {
        throw new Error('ECR authorization token has unexpected format (missing colon separator)')
      }

      const password = decoded.slice(colonIndex + 1)

      // Login to Docker using stdin for password (secure)
      const loginResult = Bun.spawnSync([
        'docker',
        'login',
        '--username',
        'AWS',
        '--password-stdin',
        `${accountId}.dkr.ecr.${region}.amazonaws.com`,
      ], {
        stdin: new TextEncoder().encode(password),
        stdout: 'pipe',
        stderr: 'pipe',
      })

      if (loginResult.exitCode !== 0) {
        const loginError = new TextDecoder().decode(loginResult.stderr)
        throw new Error(`Docker login failed: ${loginError}`)
      }

      authSpinner.succeed('Authenticated to ECR')
    } catch (error: unknown) {
      authSpinner.fail('ECR authentication failed')
      if (isVerbose) log.debug(`ECR auth error: ${errMsg(error)}`)
      throw error
    }

    // Step 5: Push Docker image to ECR
    console.log('')
    const pushSpinner = spinner('Pushing image to ECR...')
    pushSpinner.start()

    try {
      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execFileAsync = promisify(execFile)

      await execFileAsync('docker', ['push', imageTag], {
        env: process.env,
        maxBuffer: 1024 * 1024 * 10,
        timeout: 15 * 60 * 1000,
      })
      pushSpinner.succeed(`Image pushed: ${imageTag}`)
    } catch (error: unknown) {
      pushSpinner.fail('Docker push failed')
      if (isVerbose) log.debug(`Push error: ${errMsg(error)}`)
      throw error
    }

    containerImage = imageTag
    console.log('')
    console.log('Container image ready in ECR. CloudFormation will use this image.')
    console.log('')
  }

  // Helper function to get AWS account ID using ts-cloud SDK
  async function getAwsAccountId(region: string): Promise<string> {
    try {
      const { STSClient } = await import('@stacksjs/ts-cloud')
      const sts = new STSClient(region)
      const identity = await sts.getCallerIdentity()
      const accountId = identity.Account || process.env.AWS_ACCOUNT_ID || ''
      if (isVerbose) log.debug(`Retrieved AWS Account ID: ${accountId || '(empty)'}`)
      return accountId
    } catch (error: unknown) {
      if (isVerbose) log.debug(`Failed to get AWS Account ID: ${errMsg(error)}`)
      // Fallback to environment variable
      return process.env.AWS_ACCOUNT_ID || ''
    }
  }

  // Deploy infrastructure stack
  // Note: For serverless mode, the Docker image is already pushed to ECR above
  // Note: deployStack outputs its own progress table, so we don't use a spinner here
  await deployStack({
    environment,
    region,
    image: containerImage,
    waitForCompletion: true,
    verbose: isVerbose,
  })

  // Run custom deploy script: afterDeploy hook
  try {
    await runAfterDeployHook(p.projectPath(), async () => {
      const { CloudFormationClient } = await import('@stacksjs/ts-cloud')
      return { environment, region, outputs: await new CloudFormationClient(region).getStackOutputs(cloudStackName) }
    })
  } catch (hookError: unknown) {
    console.warn(`⚠ afterDeploy hook failed: ${errMsg(hookError)}`)
    deployStepFailures.push(`afterDeploy hook failed: ${errMsg(hookError)}`)
    if (isVerbose) log.debug(`afterDeploy error stack: ${errStack(hookError)}`)
  }

  // Run database migrations after infrastructure is deployed
  // This ensures the RDS database is available before we try to migrate
  let databaseMigrated = false
  const migrateSpinner = spinner('Running database migrations...')
  migrateSpinner.start()

  try {
    const { generateMigrations, runDatabaseMigration } = await import('@stacksjs/database')

    // Generate migrations from models
    await generateMigrations()

    // Execute migrations against the production database
    await runDatabaseMigration()
    databaseMigrated = true

    migrateSpinner.succeed('Database migrations completed')
  } catch (migrationError: unknown) {
    migrateSpinner.stop()
    console.log(`⚠ Database migrations skipped: ${errMsg(migrationError)}`)
    deployStepFailures.push(`Database migrations failed: ${errMsg(migrationError)}`)
    if (isVerbose) log.debug(`Migration error: ${errStack(migrationError)}`)
  }

  // Framework-table guarantees (stacksjs/stacks#1948) — the auth/oauth,
  // notification, and RBAC tables (and the users.email_verified_at ALTER)
  // ship outside the generated model migrations; `buddy migrate` applies
  // them as a separate step, so deployed databases need the same step or
  // verify-email 500s on a column no model migration creates. Runs in its
  // own try/catch so a model-migration failure above (e.g. a unique-index
  // replay hitting duplicate legacy rows, stacksjs/stacks#1952) doesn't
  // also skip these — they're all idempotent CREATE TABLE IF NOT EXISTS
  // plus defensive ALTERs, independent of the model-migration outcome.
  const frameworkTablesSpinner = spinner('Ensuring framework tables (auth, notifications, RBAC, traits)...')
  frameworkTablesSpinner.start()

  try {
    const { ensureUtcDatetimeColumns, migrateAuditChains, migrateAuthTables, migrateNotificationTables, migrateRbacTables, migrateTraitTables } = await import('@stacksjs/database')

    const failures: string[] = []
    const steps = [
      ['auth', migrateAuthTables],
      ['notification', migrateNotificationTables],
      ['RBAC', migrateRbacTables],
      ['trait', migrateTraitTables],
      ['utc-datetime', ensureUtcDatetimeColumns],
    ] as const

    for (const [name, migrateTables] of steps) {
      const result = await migrateTables({ verbose: isVerbose })
      if (!result.success) failures.push(`${name}: ${result.error}`)
    }

    const { migrateEnabledImpersonationTables } = await import('@stacksjs/auth/impersonation-store')
    await migrateEnabledImpersonationTables()

    // Audit tables are hash chains (stacksjs/stacks#3611), set up once the
    // trait and impersonation tables above hold the rows they chain.
    const chains = await migrateAuditChains({ verbose: isVerbose })
    if (!chains.success) failures.push(`audit chain: ${chains.error}`)

    if (failures.length > 0) {
      frameworkTablesSpinner.stop()
      console.log(`⚠ Some framework tables could not be migrated: ${failures.join('; ')}`)
      deployStepFailures.push(`Framework table migrations failed: ${failures.join('; ')}`)
    } else {
      frameworkTablesSpinner.succeed('Framework tables ensured (auth, notifications, RBAC, traits)')
    }
  } catch (frameworkTablesError: unknown) {
    frameworkTablesSpinner.stop()
    console.log(`⚠ Framework table migrations skipped: ${errMsg(frameworkTablesError)}`)
    deployStepFailures.push(`Framework table migrations failed: ${errMsg(frameworkTablesError)}`)
    if (isVerbose) log.debug(`Framework table migration error: ${errStack(frameworkTablesError)}`)
  }

  // Deploy frontend to S3
  const frontendSpinner = spinner('Deploying frontend to S3...')
  frontendSpinner.start()

  try {
    const { S3Client, CloudFormationClient } = await import('@stacksjs/ts-cloud')
    const { readFileSync } = await import('node:fs')
    const { buildFrontendStatic } = await import('../build/frontend-static')

    const s3 = new S3Client(region)
    const cf = new CloudFormationClient(region)

    // Get bucket name from stack outputs
    const stackName = cloudStackName
    const stackOutputs = await cf.getStackOutputs(stackName)
    const bucketName = stackOutputs.FrontendBucketName

    if (!bucketName) {
      frontendSpinner.stop()
      console.log('⚠ Frontend bucket not found in stack outputs (add storage.public to infrastructure config)')
    } else {
      // Build the prerendered marketing/public static site into
      // storage/framework/frontend-dist. This is the same logic invoked by
      // `buddy build:frontend-static` — extracted to keep both paths DRY.
      const buildDir = await buildFrontendStatic()

      // Upload files to S3
      const uploadDir = async (dir: string, _prefix = '') => {
        await traverseDirectory(dir, async (filePath, key) => {
          const content = readFileSync(filePath)
          const contentType = getMimeType(filePath)
          const cacheControl = staticCacheControl(key)
          await withS3Retry(() => s3.putObject({ bucket: bucketName, key, body: content, contentType, cacheControl }), `upload ${key}`)
          if (isVerbose) log.debug(`  Uploaded: ${key}`)
        })
      }

      await uploadDir(buildDir)

      // Upload bootstrap/install script to frontend bucket
      const bootstrapPath = p.projectPath('bootstrap')

      if (existsSync(bootstrapPath)) {
        const bootstrapContent = readFileSync(bootstrapPath)
        await withS3Retry(() => s3.putObject({
          bucket: bucketName,
          key: 'install',
          body: bootstrapContent,
          contentType: 'text/plain',
          cacheControl: 'no-cache, no-store, must-revalidate',
        }), 'upload bootstrap install script')
        if (isVerbose) log.debug('  Uploaded bootstrap install script')
      }

      // Invalidate CloudFront cache if distribution exists
      const distributionId = stackOutputs.publicCloudFrontDistributionId || stackOutputs.CloudFrontDistributionId

      if (distributionId) {
        if (isVerbose) log.debug('  Invalidating CloudFront cache...')
        const { AWSClient } = await import('@stacksjs/ts-cloud')
        const client = new AWSClient()
        await client.request({
          service: 'cloudfront',
          region: 'us-east-1', // CloudFront is always us-east-1
          method: 'POST',
          path: `/2020-05-31/distribution/${distributionId}/invalidation`,
          headers: {
            'Content-Type': 'application/xml',
          },
          body: `<?xml version="1.0" encoding="UTF-8"?>
<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>${cloudFrontCallerReference()}</CallerReference>
  <Paths>
    <Quantity>1</Quantity>
    <Items>
      <Path>/*</Path>
    </Items>
  </Paths>
</InvalidationBatch>`,
        })
      }

      frontendSpinner.succeed(`Frontend deployed to S3 (${bucketName})`)
    }
  } catch (frontendError: unknown) {
    frontendSpinner.fail(`Frontend deployment failed: ${errMsg(frontendError)}`)
    deployStepFailures.push(`Frontend S3 deployment failed: ${errMsg(frontendError)}`)
    if (isVerbose) log.debug(`Frontend error: ${errStack(frontendError)}`)
  }

  // Deploy documentation to S3
  // Note: BunPress outputs to .bunpress subdirectory within outdir
  const docsDistPath = p.projectPath('dist/docs/.bunpress')
  const { existsSync: docsExists } = await import('node:fs')

  if (docsExists(docsDistPath)) {
    const docsDeploySpinner = spinner('Deploying documentation to S3...')
    docsDeploySpinner.start()

    try {
      const { S3Client, CloudFormationClient } = await import('@stacksjs/ts-cloud')
      const { readFileSync } = await import('node:fs')

      const s3 = new S3Client(region)
      const cf = new CloudFormationClient(region)

      // Get docs bucket name from stack outputs
      const stackName = cloudStackName
      const docsOutputs = await cf.getStackOutputs(stackName)
      const docsBucketName = docsOutputs.DocsBucketName

      if (!docsBucketName) {
        docsDeploySpinner.stop()
        console.log('⚠ Docs bucket not found in stack outputs (infrastructure may not be updated yet)')
      } else {
        // Upload docs files to S3 (files go to root since CloudFront routes /docs/* to this bucket)
        const uploadDocsDir = async (dir: string, _prefix = '') => {
          await traverseDirectory(dir, async (filePath, key) => {
            const content = readFileSync(filePath)
            const contentType = getMimeType(filePath)
            const cacheControl = staticCacheControl(key)
            await withS3Retry(() => s3.putObject({ bucket: docsBucketName, key, body: content, contentType, cacheControl }), `upload docs ${key}`)
            if (isVerbose) log.debug(`  Uploaded docs: ${key}`)
          }, '', ['.DS_Store', '.bunpress'])
        }

        await uploadDocsDir(docsDistPath)

        // Invalidate CloudFront cache for docs
        // Use the dedicated docs distribution if available, otherwise fall back to shared one
        const docsDistributionId = docsOutputs.docsCloudFrontDistributionId || docsOutputs.publicCloudFrontDistributionId || docsOutputs.CloudFrontDistributionId

        if (docsDistributionId) {
          if (isVerbose) log.debug('  Invalidating CloudFront cache for docs...')
          const { AWSClient } = await import('@stacksjs/ts-cloud')
          const client = new AWSClient()
          const docsInvalidationPaths = docsOutputs.docsCloudFrontDistributionId
            ? ['/*']
            : ['/docs', '/docs/*']
          await client.request({
            service: 'cloudfront',
            region: 'us-east-1',
            method: 'POST',
            path: `/2020-05-31/distribution/${docsDistributionId}/invalidation`,
            headers: {
              'Content-Type': 'application/xml',
            },
            body: `<?xml version="1.0" encoding="UTF-8"?>
<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>${cloudFrontCallerReference('docs')}</CallerReference>
  <Paths>
    <Quantity>${docsInvalidationPaths.length}</Quantity>
    <Items>
      ${docsInvalidationPaths.map(path => `<Path>${path}</Path>`).join('\n      ')}
    </Items>
  </Paths>
</InvalidationBatch>`,
          })
        }

        docsDeploySpinner.succeed(`Documentation deployed to S3 (${docsBucketName})`)
      }
    } catch (docsDeployError: unknown) {
      docsDeploySpinner.fail(`Documentation deployment failed: ${errMsg(docsDeployError)}`)
      deployStepFailures.push(`Documentation S3 deployment failed: ${errMsg(docsDeployError)}`)
      if (isVerbose) log.debug(`Docs deploy error: ${errStack(docsDeployError)}`)
    }
  } else {
    if (isVerbose) log.debug('No docs build found at dist/docs, skipping docs deployment')
  }

  // Build the blog, then deploy it. Every time: its pages come from the posts in
  // the database, and an existing build was reused for as long as the builder and
  // config/blog.ts were older than it, so new and edited posts did not appear.
  // After the migrations, since the builder reads those tables and turns a
  // database it cannot read into an empty blog, which must not replace a real one.
  const blogDistPath = p.projectPath('dist/blog')
  let blogIsCurrent = true

  if (existsSync(p.projectPath('config/blog.ts'))) {
    const blogBuildSpinner = spinner('Building blog...')
    blogBuildSpinner.start()

    try {
      if (!databaseMigrated)
        throw new Error('the database was not ready, see the migration failure above')

      const blogConfig = (await import(p.projectPath('config/blog'))).default
      const { buildBlogSite } = await import(p.frameworkPath('core/cms/src/build'))
      rmSync(blogDistPath, { recursive: true, force: true })
      await buildBlogSite({ config: blogConfig, outDir: blogDistPath })
      blogBuildSpinner.succeed('Blog built successfully')
    } catch (blogBuildError: unknown) {
      blogIsCurrent = false
      blogBuildSpinner.fail(`Blog build failed: ${errMsg(blogBuildError)}`)
      deployStepFailures.push(`Blog build failed: ${errMsg(blogBuildError)}`)
      if (isVerbose) log.debug(`Blog build error: ${errStack(blogBuildError)}`)
    }
  }

  // Deploy blog static site to S3
  if (blogIsCurrent && existsSync(blogDistPath)) {
    const blogDeploySpinner = spinner('Deploying blog to S3...')
    blogDeploySpinner.start()

    try {
      const { S3Client: BlogS3Client, CloudFormationClient: BlogCFClient } = await import('@stacksjs/ts-cloud')
      const { readFileSync: readBlogFile } = await import('node:fs')

      const blogS3 = new BlogS3Client(region)
      const blogCf = new BlogCFClient(region)

      const stackName = cloudStackName
      const outputs = await blogCf.getStackOutputs(stackName)
      const blogBucketName = outputs.BlogBucketName

      if (!blogBucketName) {
        blogDeploySpinner.stop()
        console.log('⚠ Blog bucket not found in stack outputs')
      } else {
        await traverseDirectory(blogDistPath, async (filePath, key) => {
          const content = readBlogFile(filePath)
          const contentType = getMimeType(filePath)
          const cacheControl = staticCacheControl(key)
          await withS3Retry(() => blogS3.putObject({ bucket: blogBucketName, key, body: content, contentType, cacheControl }), `upload blog ${key}`)
          if (isVerbose) log.debug(`  Uploaded blog: ${key}`)
        }, '', ['.DS_Store'])

        // Invalidate CloudFront cache for blog
        const blogDistributionId = outputs.blogCloudFrontDistributionId || outputs.publicCloudFrontDistributionId || outputs.CloudFrontDistributionId

        if (blogDistributionId) {
          if (isVerbose) log.debug('  Invalidating CloudFront cache for blog...')
          const { AWSClient: BlogAWSClient } = await import('@stacksjs/ts-cloud')
          const blogClient = new BlogAWSClient()
          const blogInvalidationPaths = outputs.blogCloudFrontDistributionId
            ? ['/*']
            : ['/blog', '/blog/*']
          await blogClient.request({
            service: 'cloudfront',
            region: 'us-east-1',
            method: 'POST',
            path: `/2020-05-31/distribution/${blogDistributionId}/invalidation`,
            headers: {
              'Content-Type': 'application/xml',
            },
            body: `<?xml version="1.0" encoding="UTF-8"?>
<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>${cloudFrontCallerReference('blog')}</CallerReference>
  <Paths>
    <Quantity>${blogInvalidationPaths.length}</Quantity>
    <Items>
      ${blogInvalidationPaths.map(path => `<Path>${path}</Path>`).join('\n      ')}
    </Items>
  </Paths>
</InvalidationBatch>`,
          })
        }

        blogDeploySpinner.succeed(`Blog deployed to S3 (${blogBucketName})`)
      }
    } catch (blogDeployError: unknown) {
      blogDeploySpinner.fail(`Blog deployment failed: ${errMsg(blogDeployError)}`)
      deployStepFailures.push(`Blog S3 deployment failed: ${errMsg(blogDeployError)}`)
      if (isVerbose) log.debug(`Blog deploy error: ${errStack(blogDeployError)}`)
    }
  } else {
    if (isVerbose) log.debug('No current blog build at dist/blog, skipping blog deployment')
  }

  // Deploy 404 page and configure CloudFront error responses
  const errorPageSpinner = spinner('Configuring 404 error page...')
  errorPageSpinner.start()

  try {
    const { S3Client, CloudFormationClient, AWSClient } = await import('@stacksjs/ts-cloud')
    const { existsSync: exists404, readFileSync: read404 } = await import('node:fs')

    const s3 = new S3Client(region)
    const cf = new CloudFormationClient(region)
    const awsClient = new AWSClient()

    // Get bucket names and distribution ID from stack outputs
    const stackName = cloudStackName
    const outputs = await cf.getStackOutputs(stackName)
    const frontendBucket = outputs.FrontendBucketName
    const docsBucket = outputs.DocsBucketName
    const distributionId = outputs.publicCloudFrontDistributionId || outputs.CloudFrontDistributionId

    // Check for 404.html in docs build output
    const docs404Path = p.projectPath('dist/docs/.bunpress/404.html')
    let html404Content: string

    if (exists404(docs404Path)) {
      // Use the 404.html generated by BunPress
      html404Content = read404(docs404Path, 'utf-8')
      if (isVerbose) log.debug('  Using BunPress-generated 404.html')
    } else {
      // Generate the default BunPress 404 page
      html404Content = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 - Page Not Found</title>
  <meta name="robots" content="noindex">
  <style>
    :root {
      --vp-c-bg: #ffffff;
      --vp-c-divider: #e2e2e3;
      --vp-c-text-1: rgba(60, 60, 67);
      --vp-c-text-2: rgba(60, 60, 67, 0.78);
      --vp-c-brand-1: #3451b2;
      --vp-c-brand-2: #3a5ccc;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --vp-c-bg: #1b1b1f;
        --vp-c-divider: #2e2e32;
        --vp-c-text-1: rgba(255, 255, 245, 0.86);
        --vp-c-text-2: rgba(235, 235, 245, 0.6);
        --vp-c-brand-1: #a8b1ff;
        --vp-c-brand-2: #5c73e7;
      }
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { min-height: 100vh; background: var(--vp-c-bg); color: var(--vp-c-text-1); font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    .NotFound { padding: 96px 32px 168px; text-align: center; min-height: 100vh; display: flex; flex-direction: column; justify-content: center; align-items: center; }
    .code { font-size: 64px; font-weight: 600; line-height: 64px; }
    .title { padding-top: 12px; letter-spacing: 2px; font-size: 20px; font-weight: 700; }
    .divider { margin: 24px auto 18px; width: 64px; height: 1px; background: var(--vp-c-divider); }
    .quote { max-width: 256px; font-size: 14px; font-weight: 500; color: var(--vp-c-text-2); }
    .action { padding-top: 20px; }
    .link { display: inline-block; border: 1px solid var(--vp-c-brand-1); border-radius: 16px; padding: 3px 16px; font-size: 14px; font-weight: 500; color: var(--vp-c-brand-1); text-decoration: none; transition: border-color 0.25s, color 0.25s; }
    .link:hover { border-color: var(--vp-c-brand-2); color: var(--vp-c-brand-2); }
  </style>
</head>
<body>
  <div class="NotFound">
    <p class="code">404</p>
    <h1 class="title">PAGE NOT FOUND</h1>
    <div class="divider"></div>
    <blockquote class="quote">But if you don't change your direction, and if you keep looking, you may end up where you are heading.</blockquote>
    <div class="action"><a class="link" href="/docs/">Take me home</a></div>
  </div>
</body>
</html>`
      if (isVerbose) log.debug('  Using default 404.html template')
    }

    // Upload 404.html to frontend bucket
    if (frontendBucket) {
      await withS3Retry(() => s3.putObject({
        bucket: frontendBucket,
        key: '404.html',
        body: html404Content,
        contentType: 'text/html',
        cacheControl: 'no-cache, no-store, must-revalidate',
      }), 'upload 404.html to frontend bucket')
      if (isVerbose) log.debug(`  Uploaded 404.html to frontend bucket: ${frontendBucket}`)
    }

    // Upload 404.html to docs bucket
    if (docsBucket) {
      await withS3Retry(() => s3.putObject({
        bucket: docsBucket,
        key: '404.html',
        body: html404Content,
        contentType: 'text/html',
        cacheControl: 'no-cache, no-store, must-revalidate',
      }), 'upload 404.html to docs bucket')
      if (isVerbose) log.debug(`  Uploaded 404.html to docs bucket: ${docsBucket}`)
    }

    // Configure CloudFront custom error responses
    if (distributionId) {
      if (isVerbose) log.debug('  Configuring CloudFront custom error responses...')

      // Get current distribution config
      const getResult = await awsClient.request({
        service: 'cloudfront',
        region: 'us-east-1',
        method: 'GET',
        path: `/2020-05-31/distribution/${distributionId}/config`,
        returnHeaders: true,
      })

      const etag = getResult.headers?.etag || getResult.headers?.ETag || ''
      const currentConfig = getResult.body?.DistributionConfig || getResult.DistributionConfig

      if (currentConfig && etag) {
        // Check if custom error responses are already configured
        const existingErrors = currentConfig.CustomErrorResponses?.Quantity || 0
        const has404Config = existingErrors > 0 &&
          currentConfig.CustomErrorResponses?.Items?.CustomErrorResponse?.some?.(
            (err: { ErrorCode?: unknown, ResponsePagePath?: unknown }) => err.ErrorCode === 404 && err.ResponsePagePath === '/404.html'
          )

        if (!has404Config) {
          // Update custom error responses
          currentConfig.CustomErrorResponses = {
            Quantity: 2,
            Items: {
              CustomErrorResponse: [
                {
                  ErrorCode: 403,
                  ResponsePagePath: '/404.html',
                  ResponseCode: 404,
                  ErrorCachingMinTTL: 10,
                },
                {
                  ErrorCode: 404,
                  ResponsePagePath: '/404.html',
                  ResponseCode: 404,
                  ErrorCachingMinTTL: 10,
                },
              ],
            },
          }

          // Build XML for update
          const buildXmlElement = (name: string, value: unknown, indent: string = ''): string => {
            if (value === null || value === undefined) return ''
            if (typeof value === 'boolean') return `${indent}<${name}>${value}</${name}>\n`
            if (typeof value === 'number' || typeof value === 'string') return `${indent}<${name}>${value}</${name}>\n`
            if (Array.isArray(value)) return value.map(item => buildXmlElement(name, item, indent)).join('')

            if (typeof value === 'object') {
              if (name.startsWith('@_') || name === '?xml') return ''

              const record = value as Record<string, unknown>
              let children = ''

              for (const [key, val] of Object.entries(record)) {
                if (!key.startsWith('@_') && key !== '#text') {
                  children += buildXmlElement(key, val, `${indent}  `)
                }
              }

              if (record['#text'] !== undefined) return `${indent}<${name}>${String(record['#text'])}</${name}>\n`

              return `${indent}<${name}>\n${children}${indent}</${name}>\n`
            }

            return ''
          }

          const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<DistributionConfig xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">\n${Object.entries(currentConfig)
            .filter(([key]) => !key.startsWith('@_'))
            .map(([key, val]) => buildXmlElement(key, val, '  '))
            .join('')}</DistributionConfig>\n`

          // Update the distribution
          await awsClient.request({
            service: 'cloudfront',
            region: 'us-east-1',
            method: 'PUT',
            path: `/2020-05-31/distribution/${distributionId}/config`,
            body: xml,
            headers: {
              'Content-Type': 'application/xml',
              'If-Match': etag,
            },
          })
          if (isVerbose) log.debug('  CloudFront custom error responses configured')
        } else {
          if (isVerbose) log.debug('  CloudFront custom error responses already configured')
        }
      }
    }

    errorPageSpinner.succeed('404 error page configured')
  } catch (errorPageError: unknown) {
    errorPageSpinner.fail(`404 page configuration failed: ${errMsg(errorPageError)}`)
    deployStepFailures.push(`404 page configuration failed: ${errMsg(errorPageError)}`)
    if (isVerbose) log.debug(`Error page config error: ${errStack(errorPageError)}`)
  }
  // ============================================
  // Tunnel server deployment (custom domains only)
  // ============================================
  {
    const tunnelConfig = cloudConfigModule?.tsCloud?.infrastructure?.tunnel

    if (tunnelConfig?.enabled) {
      const tunnelDomain = tunnelConfig.domain || ''

      if (!tunnelDomain || tunnelDomain === 'localtunnel.dev' || tunnelDomain === 'api.localtunnel.dev') {
        console.log('ℹ Tunnel: Using shared localtunnel.dev (no custom tunnel deployment needed)')
      }
      else {
        const tunnelSpinner = spinner(`Deploying tunnel server to ${tunnelDomain}...`)
        tunnelSpinner.start()

        try {
          const { deployTunnelServer } = await import('@stacksjs/tunnel')
          await deployTunnelServer({
            domain: tunnelDomain,
            region: tunnelConfig.region || cloudConfigModule?.tsCloud?.project?.region || 'us-east-1',
            instanceType: tunnelConfig.instanceType,
            prefix: tunnelConfig.prefix,
            enableSsl: tunnelConfig.ssl?.enabled,
            porkbunApiKey: tunnelConfig.ssl?.porkbunApiKey,
            porkbunSecretKey: tunnelConfig.ssl?.porkbunSecretKey,
            verbose: isVerbose,
          })
          tunnelSpinner.succeed(`Tunnel server deployed to ${tunnelDomain}`)
        }
        catch (tunnelError: unknown) {
          tunnelSpinner.fail(`Tunnel deployment failed: ${errMsg(tunnelError)}`)
          deployStepFailures.push(`Tunnel deployment failed: ${errMsg(tunnelError)}`)
          if (isVerbose) log.debug(`Tunnel deploy error: ${errStack(tunnelError)}`)
        }
      }
    }
  }

  // ============================================
  // DNS record reconciliation
  // Ensures Route53 A/AAAA records point to CloudFront distributions
  // This fixes drift where CloudFormation thinks records exist but they were deleted
  // ============================================
  const dnsSpinner = spinner('Reconciling DNS records...')
  dnsSpinner.start()

  try {
    const { Route53Client, CloudFormationClient: DnsCfClient } = await import('@stacksjs/ts-cloud')

    const dnsCf = new DnsCfClient(region)
    const dnsStackName = cloudStackName
    const dnsOutputs = await dnsCf.getStackOutputs(dnsStackName)

    // Load cloud config for DNS settings
    const dnsCloudConfig = await import(p.projectPath('config/cloud'))
    const hostedZoneId = dnsCloudConfig?.tsCloud?.infrastructure?.dns?.hostedZoneId
    const siteDomain = dnsCloudConfig?.tsCloud?.infrastructure?.dns?.domain

    if (hostedZoneId && !siteDomain) {
      dnsSpinner.stop()
      console.log('⚠ DNS reconciliation skipped: set infrastructure.dns.domain in config/cloud.ts to the domain of the hosted zone')
    } else if (hostedZoneId) {
      const route53 = new Route53Client(region)

      // CloudFront hosted zone ID (always Z2FDTNDATAQYW2 for all CloudFront distributions)
      const cfHostedZoneId = 'Z2FDTNDATAQYW2'

      // Map domains to their CloudFront distributions
      const domainMappings: Array<{ domain: string, cfDomain: string | undefined }> = [
        { domain: siteDomain, cfDomain: dnsOutputs.publicCloudFrontDomain },
        { domain: `www.${siteDomain}`, cfDomain: dnsOutputs.publicCloudFrontDomain },
        { domain: `docs.${siteDomain}`, cfDomain: dnsOutputs.docsCloudFrontDomain },
        { domain: `blog.${siteDomain}`, cfDomain: dnsOutputs.blogCloudFrontDomain },
      ]

      let recordsCreated = 0
      const dnsFailures: string[] = []

      for (const { domain, cfDomain } of domainMappings) {
        if (!cfDomain) continue

        // Check if A record exists
        try {
          const existing = await route53.listResourceRecordSets({
            HostedZoneId: hostedZoneId,
            StartRecordName: domain,
            StartRecordType: 'A',
            MaxItems: '1',
          })

          const records = existing?.ResourceRecordSets || []
          const hasARecord = records.some((r: { Name?: unknown, Type?: unknown }) =>
            r.Name === `${domain}.` && r.Type === 'A'
          )

          if (!hasARecord) {
            // Create A record (alias to CloudFront)
            await route53.changeResourceRecordSets({
              HostedZoneId: hostedZoneId,
              ChangeBatch: {
                Changes: [
                  {
                    Action: 'UPSERT',
                    ResourceRecordSet: {
                      Name: domain,
                      Type: 'A',
                      AliasTarget: {
                        HostedZoneId: cfHostedZoneId,
                        DNSName: cfDomain,
                        EvaluateTargetHealth: false,
                      },
                    },
                  },
                  {
                    Action: 'UPSERT',
                    ResourceRecordSet: {
                      Name: domain,
                      Type: 'AAAA',
                      AliasTarget: {
                        HostedZoneId: cfHostedZoneId,
                        DNSName: cfDomain,
                        EvaluateTargetHealth: false,
                      },
                    },
                  },
                ],
              },
            })
            recordsCreated++
            if (isVerbose) log.debug(`  Created DNS records: ${domain} -> ${cfDomain}`)
          } else {
            if (isVerbose) log.debug(`  DNS record exists: ${domain}`)
          }
        } catch (dnsErr: unknown) {
          dnsFailures.push(`${domain}: ${errMsg(dnsErr)}`)
        }
      }

      if (dnsFailures.length > 0)
        throw new Error(dnsFailures.join('; '))

      if (recordsCreated > 0) {
        dnsSpinner.succeed(`DNS records reconciled (${recordsCreated} created)`)
      } else {
        dnsSpinner.succeed('DNS records verified')
      }
    } else {
      dnsSpinner.stop()
      if (isVerbose) log.debug('No hosted zone ID configured, skipping DNS reconciliation')
    }
  } catch (dnsError: unknown) {
    dnsSpinner.fail(`DNS reconciliation failed: ${errMsg(dnsError)}`)
    deployStepFailures.push(`DNS reconciliation failed: ${errMsg(dnsError)}`)
    if (isVerbose) log.debug(`DNS error: ${errStack(dnsError)}`)
  }

  if (deployStepFailures.length > 0 && !allowPartial) {
    console.log('')
    log.error(`Deployment finished with ${deployStepFailures.length} failure(s) (pass --allow-partial to ignore):`)

    for (const failure of deployStepFailures) {
      log.error(`  • ${failure}`)
    }

    process.exit(ExitCode.FatalError)
  }

  console.log('')
  log.success('Deployment completed successfully!')
} catch (error) {
  log.error('Deployment failed:', error)
  process.exit(ExitCode.FatalError)
}

// Legacy CDK deployment (commented out for reference)
// const profile = process.env.AWS_PROFILE ?? 'stacks'
// const result = await runCommand(`bunx --bun cdk deploy --require-approval never --profile="${profile}"`, {
//   cwd: p.frameworkCloudPath(),
// })
// if (result.isErr) {
//   log.error(result.error)
//   process.exit(ExitCode.FatalError)
// }
// const t = result.value as Subprocess
// await t.exited
