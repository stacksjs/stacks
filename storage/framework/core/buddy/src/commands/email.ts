import type { CLI } from '@stacksjs/types'
import { readFileSync, existsSync } from 'node:fs'
import process from 'node:process'
import { ExitCode } from '@stacksjs/types'
import { onUnknownSubcommand } from '@stacksjs/cli'
import { getErrorMessage } from '@stacksjs/utils'
import { reprocessInboundEmails } from '../email-reprocess'

interface InboxEmailSummary {
  messageId?: string
  from?: string
  subject?: string
  date?: string
  path?: string
  read?: boolean
}

async function loadEmailConfig() {
  const { email, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  return email
}

const TIMEOUT_MS = 30000 // 30 second timeout for AWS operations

// Helper to run async operations with timeout
async function withTimeout<T>(promise: Promise<T>, ms: number = TIMEOUT_MS): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`Operation timed out after ${ms}ms`)), ms)
  })

  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    clearTimeout(timeoutId!)
  }
}

// Cache the parsed credentials so subcommands sharing a process don't
// re-read and re-parse `.env.production` on every invocation.
let _awsCredsLoaded = false

/**
 * Validate that an S3 bucket exists and is accessible from the
 * current AWS credentials. Returns a structured result so callers
 * can render an actionable error message instead of letting the
 * underlying S3 error bubble up as an opaque InternalServerError.
 *
 * The previous shape ran `getObject(bucket, key)` directly and let
 * AWS's "NoSuchBucket / AccessDenied / region mismatch" surface as
 * a generic catch-all "Error fetching email" — which sent users on
 * a goose chase. This precheck distinguishes the three common
 * failure modes upfront.
 */
async function validateS3Bucket(bucket: string, region: string): Promise<{ ok: true } | { ok: false, reason: string, hint: string }> {
  try {
    const { S3Client } = await import('@stacksjs/ts-cloud')
    const s3 = new S3Client(region)
    // headBucket is the canonical "does this exist + can I see it" check.
    // The ts-cloud client may not expose it directly; fall back to a
    // listObjects with maxKeys: 1 which is the same API call shape
    // most SDKs use for the existence probe.
    const list = (s3 as { listObjects?: (opts: { bucket: string, prefix?: string, maxKeys?: number }) => Promise<unknown> }).listObjects
    if (typeof list !== 'function') return { ok: true } // can't probe; assume ok

    await withTimeout(list.call(s3, { bucket, maxKeys: 1 }), 5000)
    return { ok: true }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/NoSuchBucket/i.test(message)) {
      return {
        ok: false,
        reason: `Bucket '${bucket}' does not exist in region '${region}'.`,
        hint: 'Run `buddy deploy` to create email infrastructure, or pass --bucket <name> if you know the correct bucket.',
      }
    }

    if (/AccessDenied|Forbidden/i.test(message)) {
      return {
        ok: false,
        reason: `Access denied to bucket '${bucket}'.`,
        hint: 'Check that AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (or your IAM role) have s3:ListBucket permission for this bucket.',
      }
    }

    if (/region/i.test(message) || /PermanentRedirect/i.test(message)) {
      return {
        ok: false,
        reason: `Bucket '${bucket}' is not in region '${region}'.`,
        hint: 'Set AWS_REGION to the bucket\'s actual region, or pass the right bucket for this region.',
      }
    }
    // Connectivity / DNS / unknown — surface the message verbatim so
    // the user can google it.
    return {
      ok: false,
      reason: message,
      hint: 'Check AWS connectivity and credentials.',
    }
  }
}

/**
 * Load AWS credentials from `.env.production`.
 *
 * The previous shape used a hand-rolled `split('=')` parser that
 * silently corrupted any value containing `=` (common in base64
 * tokens, JWTs, Stripe keys, etc.) — and didn't honor quoted values
 * or escape sequences. Routing through `@stacksjs/env`'s parser
 * gets us proper handling of `KEY="value with = sign"`, multiline
 * strings, and `enc:` decryption when the project has set a key.
 */
async function loadAwsCredentials(): Promise<void> {
  if (_awsCredsLoaded) return

  _awsCredsLoaded = true
  const envPath = '.env.production'
  if (!existsSync(envPath)) return

  const { parse } = await import('@stacksjs/env')
  const content = readFileSync(envPath, 'utf-8')
  const { parsed } = parse(content)

  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
}

const descriptions = {
  email: 'Email server management commands',
  verify: 'Check domain verification status',
  test: 'Send a test email',
  list: 'List configured mailboxes',
  logs: 'View email processing logs',
  status: 'Show email server status',
  inbox: 'View inbox emails from S3',
  reprocess: 'Reprocess raw emails from S3 into mailbox structure',
}

export function email(buddy: CLI): void {
  buddy
    .command('email', descriptions.email)
    // NOT aliased to `mail`: a `mail:` namespace already exists (the mail
    // server), and an alias that spells a namespace never resolves - `buddy
    // mail` printed the general help for the life of the alias. It would also
    // be the wrong pointer even if it worked, since `mail:*` and `email:*` are
    // different subsystems.
    .action(async () => {
      console.log('\n📧 Email Server Commands\n')
      console.log('  buddy email:verify      - Check domain verification status')
      console.log('  buddy email:test        - Send a test email')
      console.log('  buddy email:list        - List configured mailboxes')
      console.log('  buddy email:inbox       - View inbox emails from S3')
      console.log('  buddy email:reprocess   - Reprocess raw emails into mailbox structure')
      console.log('  buddy email:logs        - View email processing logs')
      console.log('  buddy email:status      - Show email server status')
      console.log('')
    })

  buddy
    .command('email:verify', descriptions.verify)
    .action(async () => {
      console.log('\n📧 Checking Email Domain Verification...\n')
      await loadAwsCredentials()

      try {
        const [{ SESClient }, emailConfig] = await Promise.all([
          import('@stacksjs/ts-cloud'),
          loadEmailConfig(),
        ])
        const ses = new SESClient(process.env.AWS_REGION || 'us-east-1')

        const emailDomain = (emailConfig?.from?.address?.includes('@') ? emailConfig.from.address.split('@')[1] : undefined) || process.env.MAIL_DOMAIN || process.env.APP_DOMAIN || 'example.com'
        console.log(`Domain: ${emailDomain}`)

        const identity = await withTimeout(ses.getEmailIdentity(emailDomain))

        if (identity) {
          console.log(`\n✅ Domain Status: ${(identity).VerificationStatus || 'Unknown'}`)

          if ((identity).DkimAttributes) {
            console.log(`\nDKIM Status: ${(identity).DkimAttributes.Status || 'Unknown'}`)

            if ((identity).DkimAttributes.Tokens) {
              console.log('\nDKIM Records needed:')

              for (const token of (identity).DkimAttributes.Tokens) {
                console.log(`  CNAME: ${token}._domainkey.${emailDomain}`)
                console.log(`  Value: ${token}.dkim.amazonses.com`)
              }
            }
          }
        }
        else {
          console.log('\n⚠️  Domain not found in SES. Run `buddy deploy` to set up email.')
        }
      }
      catch (error: unknown) {
        console.error('\n❌ Error checking verification:', getErrorMessage(error))
        process.exit(1)
      }

      process.exit(0)
    })

  buddy
    .command('email:test [recipient]', descriptions.test)
    .action(async (recipient?: string) => {
      const { config, email: emailConfig, overridesReady } = await import('@stacksjs/config')
      await overridesReady.catch(() => {})
      const to = recipient || emailConfig?.from?.address || 'test@example.com'

      // Send via the mailer the app is ACTUALLY configured to use
      // (config.email.default ← MAIL_MAILER/MAIL_DRIVER), not a hardcoded
      // provider — so `email:test` exercises the real send path (e.g. the
      // self-hosted SMTP server) instead of always hitting SES.
      // The same order @stacksjs/email resolves its mailer in, so the name
      // printed here is the mailer that sends.
      const driver = (config)?.email?.default || process.env.MAIL_MAILER || 'ses'
      const appName = String((config)?.app?.name || emailConfig?.from?.name || 'Stacks')
      console.log(`\n📧 Sending Test Email to ${to} via the configured mailer ('${driver}')...\n`)

      try {
        const { mail } = await import('@stacksjs/email')
        const from = {
          name: emailConfig?.from?.name || 'Stacks',
          address: emailConfig?.from?.address || `hello@${(emailConfig)?.domain || process.env.MAIL_DOMAIN || process.env.APP_DOMAIN || 'example.com'}`,
        }
        const result = await mail.send({
          to: [to],
          from,
          subject: `Test Email from ${appName}`,
          text: `This is a test email sent from ${appName}. If you received this, your mail setup is working.`,
          html: `<!doctype html><html><body style="font-family: sans-serif; padding: 20px;">
            <h1>Test Email from ${appName}</h1>
            <p>This is a test email sent from ${appName}.</p>
            <p>If you received this, your mail setup is working correctly!</p>
            <hr><p style="color:#666;font-size:12px;">Sent from ${from.address} via the '${driver}' mailer.</p>
          </body></html>`,
        }) as { success?: boolean, message?: string, messageId?: string } | null | undefined

        if (result?.success === false)
          throw new Error(result?.message || 'send returned success=false')

        console.log(`✅ Test email sent via '${driver}'!`)
        if (result?.messageId)
          console.log(`   Message ID: ${result.messageId}`)
        if (driver === 'log' || driver === 'capture')
          console.log(`\n💡 The '${driver}' mailer does not deliver mail - set MAIL_MAILER=smtp (or ses) to send for real.`)
      }
      catch (error: unknown) {
        console.error(`\n❌ Error sending test email via '${driver}':`, getErrorMessage(error))
        if (driver === 'smtp')
          console.log('\n💡 Check MAIL_HOST/MAIL_PORT/MAIL_USERNAME/MAIL_PASSWORD/MAIL_ENCRYPTION in your .env.')
        else if (getErrorMessage(error).includes('not verified'))
          console.log('\n💡 Tip: make sure your domain is verified in SES (`buddy email:verify`).')
        process.exit(1)
      }

      process.exit(0)
    })

  buddy
    .command('email:list', descriptions.list)
    .action(async () => {
      console.log('\n📧 Configured Mailboxes\n')

      const emailConfig = await loadEmailConfig()
      const emailDomain = (emailConfig?.from?.address?.includes('@') ? emailConfig.from.address.split('@')[1] : undefined) || process.env.MAIL_DOMAIN || process.env.APP_DOMAIN || 'example.com'
      const mailboxes = emailConfig?.mailboxes || []

      console.log(`Domain: ${emailDomain}`)
      console.log(`Default From: ${emailConfig?.from?.name} <${emailConfig?.from?.address}>`)
      console.log('')

      if (mailboxes.length === 0) {
        console.log('No mailboxes configured.')
        console.log('\n💡 Add mailboxes in config/email.ts:')
        console.log('   mailboxes: ["user@domain.com", "another@domain.com"]')
      }
      else {
        console.log('Mailboxes:')

        for (const mailbox of mailboxes) {
          console.log(`  📬 ${mailbox}`)
        }
      }

      console.log('')
      process.exit(0)
    })

  buddy
    .command('email:logs', descriptions.logs)
    .option('-n, --lines <count>', 'Number of log lines to show', { default: '20' })
    .action(async (options: { lines?: string }) => {
      console.log('\n📧 Email Processing Logs\n')
      await loadAwsCredentials()

      try {
        const { CloudWatchLogsClient } = await import('@stacksjs/ts-cloud')
        const logs = new CloudWatchLogsClient(process.env.AWS_REGION || 'us-east-1')

        const appName = (process.env.APP_NAME || 'stacks').toLowerCase().replace(/[^a-z0-9-]/g, '-')
        const logGroupName = `/aws/lambda/${appName}-inbound-email`

        console.log(`Log Group: ${logGroupName}`)
        console.log(`Showing last ${options.lines} events...\n`)

        // First get the latest log stream
        const streams = await withTimeout(logs.describeLogStreams({
          logGroupName,
          orderBy: 'LastEventTime',
          descending: true,
          limit: 1,
        }))

        if (!(streams).logStreams || (streams).logStreams.length === 0) {
          console.log('No log streams found.')
          console.log('\n💡 Logs will appear after emails are processed.')
          return
        }

        const logStreamName = streams.logStreams[0]?.logStreamName

        if (!logStreamName) {
          console.log('No log stream name found.')
          return
        }

        const events = await withTimeout(logs.getLogEvents({
          logGroupName,
          logStreamName,
          limit: parseInt(options.lines || '20', 10),
        }))

        if ((events).events && (events).events.length > 0) {
          for (const event of (events).events) {
            const time = new Date(event.timestamp || 0).toISOString()
            console.log(`[${time}] ${event.message}`)
          }
        }
        else {
          console.log('No log events found.')
          console.log('\n💡 Logs will appear after emails are processed.')
        }
      }
      catch (error: unknown) {
        if (getErrorMessage(error).includes('ResourceNotFoundException') || getErrorMessage(error).includes('timed out')) {
          console.log('Log group not found or not accessible. No emails have been processed yet.')
        }
        else {
          console.error('Error fetching logs:', getErrorMessage(error))
          process.exit(1)
        }
      }

      process.exit(0)
    })

  buddy
    .command('email:status', descriptions.status)
    .action(async () => {
      console.log('\n📧 Email Server Status\n')
      await loadAwsCredentials()

      try {
        const { AWSCloudFormationClient } = await import('@stacksjs/ts-cloud')
        // The stack `buddy deploy` creates, not `<APP_NAME>-cloud` in us-east-1.
        const { deployedStackName, stacksCloudRegion } = await import('@stacksjs/cloud')
        const cf = new AWSCloudFormationClient(await stacksCloudRegion())
        const stackName = await withTimeout(deployedStackName(cf))

        const result = await withTimeout(cf.listStackResources(stackName))
        const emailResources = result.StackResourceSummaries?.filter(
          r => r.LogicalResourceId.includes('Email') || r.LogicalResourceId.includes('Inbound') || r.LogicalResourceId.includes('Outbound'),
        ) || []

        if (emailResources.length === 0) {
          console.log('❌ Email server not deployed.')
          console.log('\n💡 Run `buddy deploy` to set up email infrastructure.')
          return
        }

        console.log('✅ Email Server Deployed\n')
        console.log('Resources:')

        for (const resource of emailResources) {
          const status = resource.ResourceStatus === 'CREATE_COMPLETE' || resource.ResourceStatus === 'UPDATE_COMPLETE' ? '✅' : '⏳'
          console.log(`  ${status} ${resource.LogicalResourceId}`)
        }

        // Get outputs
        const stacks = await withTimeout(cf.describeStacks({ stackName }))
        const outputs = stacks.Stacks?.[0]?.Outputs || []
        const emailOutputs = outputs.filter(o => o.OutputKey?.includes('Email'))

        if (emailOutputs.length > 0) {
          console.log('\nConfiguration:')

          for (const output of emailOutputs) {
            console.log(`  ${output.OutputKey}: ${output.OutputValue}`)
          }
        }
      }
      catch (error: unknown) {
        console.error('Error checking status:', getErrorMessage(error))
        process.exit(1)
      }

      process.exit(0)
    })

  buddy
    .command('email:inbox [mailbox]', descriptions.inbox)
    .option('-n, --limit <count>', 'Number of emails to show', { default: '20' })
    .option('--raw <id>', 'Show raw email content for a specific message ID')
    .option('--bucket <name>', 'S3 bucket name override')
    .action(async (mailbox?: string, options?: { limit?: string; raw?: string; bucket?: string }) => {
      await loadAwsCredentials()

      const emailConfig = await loadEmailConfig()
      const region = process.env.AWS_REGION || 'us-east-1'
      const appName = (process.env.APP_NAME || 'stacks').toLowerCase().replace(/[^a-z0-9-]/g, '-')
      const emailDomain = (emailConfig?.from?.address?.includes('@') ? emailConfig.from.address.split('@')[1] : undefined) || process.env.MAIL_DOMAIN || process.env.APP_DOMAIN || 'example.com'
      const bucketName = options?.bucket || `${appName}-production-email`

      // Precheck the bucket so failures surface with actionable hints
      // instead of opaque AWS error chains buried 5 lines into the
      // S3 client. This is the #1 source of "buddy email:inbox doesn't
      // work" reports — usually a misconfigured AWS_REGION or the
      // user hasn't run `buddy deploy` yet.
      const probe = await validateS3Bucket(bucketName, region)

      if (!probe.ok) {
        console.error(`\n❌ ${probe.reason}\n💡 ${probe.hint}\n`)
        process.exit(ExitCode.FatalError)
      }

      // If --raw flag, show raw email content
      if (options?.raw) {
        console.log(`\n📧 Fetching raw email: ${options.raw}\n`)

        try {
          const { S3Client } = await import('@stacksjs/ts-cloud')
          const s3 = new S3Client(region)

          // Try inbox/ prefix first (raw SES storage)
          let rawContent: string | null = null

          try {
            rawContent = await withTimeout(s3.getObject(bucketName, `inbox/${options.raw}`))
          } catch (e) {
            // Try the organized path if a mailbox is specified
            if (mailbox) {
              const [localPart, domain] = mailbox.includes('@') ? mailbox.split('@') : [mailbox, emailDomain]
              // Search in mailboxes path
              const listResult = await withTimeout(s3.listObjects({
                bucket: bucketName,
                prefix: `mailboxes/${domain}/${localPart}/`,
                maxKeys: 1000,
              }))
              // `objects`, not `Contents`. This S3Client returns
              // `{ objects, nextContinuationToken }`; `Contents` is the AWS SDK
              // v2 field name, so this read was always `undefined` and the
              // lookup below always found nothing.
              const matchingKey = listResult.objects?.find(
                obj => obj.Key.includes(options!.raw!) && obj.Key.endsWith('/raw.eml'),
              )

              if (matchingKey) {
                rawContent = await withTimeout(s3.getObject(bucketName, matchingKey.Key))
              }
            }
          }

          if (rawContent) {
            console.log(rawContent)
          } else {
            console.log('Email not found.')
          }
        } catch (error: unknown) {
          console.error('Error fetching email:', getErrorMessage(error))
          process.exit(1)
        }

        process.exit(0)
        return
      }

      const resolvedMailbox = mailbox || emailConfig?.from?.address || process.env.MAIL_FROM_ADDRESS || `admin@${emailDomain}`
      const [localPart, domain] = resolvedMailbox.includes('@')
        ? resolvedMailbox.split('@')
        : [resolvedMailbox, emailDomain]

      console.log(`\n📧 Inbox for ${localPart}@${domain}\n`)
      console.log(`   Bucket: ${bucketName}`)
      console.log('')

      try {
        const { S3Client } = await import('@stacksjs/ts-cloud')
        const s3 = new S3Client(region)
        const limit = parseInt(options?.limit || '20', 10)

        // Strategy 1: Try reading inbox.json (EmailSDK structure)
        const inboxKey = `mailboxes/${domain}/${localPart}/inbox.json`
        let inboxEmails: InboxEmailSummary[] = []
        let source = 'mailboxes'

        try {
          const inboxData = await withTimeout(s3.getObject(bucketName, inboxKey))

          if (inboxData) {
            try {
              inboxEmails = JSON.parse(inboxData) as InboxEmailSummary[]
              source = 'mailboxes'
            }
            catch {
              // Malformed JSON in inbox — start fresh
              inboxEmails = []
            }
          }
        }
        catch {
          // inbox.json doesn't exist yet
        }

        // Strategy 2: Fall back to reading raw emails from inbox/ prefix
        if (inboxEmails.length === 0) {
          console.log('   No processed inbox found. Scanning raw emails from inbox/ ...\n')
          source = 'raw'

          try {
            const listResult = await withTimeout(s3.listObjects({
              bucket: bucketName,
              prefix: 'inbox/',
              maxKeys: limit,
            }))

            // See above: this client answers `objects`, never `Contents`.
            const objects = listResult.objects || []

            if (objects.length === 0) {
              // Also try incoming/ prefix (old format)
              const listResult2 = await withTimeout(s3.listObjects({
                bucket: bucketName,
                prefix: 'incoming/',
                maxKeys: limit,
              }))
              const objects2 = listResult2.objects || []
              objects.push(...objects2)
            }

            for (const obj of objects.slice(0, limit)) {
              try {
                const rawEmail = await withTimeout(s3.getObject(bucketName, obj.Key))
                if (!rawEmail) continue

                const headers = parseRawEmailHeaders(rawEmail)
                inboxEmails.push({
                  messageId: obj.Key.split('/').pop() || obj.Key,
                  from: headers.from || 'unknown',
                  subject: headers.subject || 'No Subject',
                  date: headers.date || obj.LastModified || 'unknown',
                  path: obj.Key,
                })
              } catch {
                inboxEmails.push({
                  messageId: obj.Key.split('/').pop() || obj.Key,
                  from: 'unknown',
                  subject: '(could not parse)',
                  date: obj.LastModified || 'unknown',
                  path: obj.Key,
                })
              }
            }
          } catch (listErr: unknown) {
            console.error('Error listing emails:', getErrorMessage(listErr))
          }
        }

        if (inboxEmails.length === 0) {
          console.log('   No emails found.')
          console.log('\n   Waiting for emails to arrive at inbox/ in the S3 bucket.')
          console.log('   Send an email to an @' + domain + ' address to test.')
          process.exit(0)
          return
        }

        // Display emails
        console.log(`   Source: ${source} (${inboxEmails.length} emails)\n`)
        console.log(`   ${'#'.padEnd(4)}  ${'Date'.padEnd(20)}  ${'From'.padEnd(20)}  Subject`)
        console.log('   ' + '-'.repeat(90))

        for (let i = 0; i < Math.min(inboxEmails.length, limit); i++) {
          const e = inboxEmails[i]
          if (!e) continue

          const date = e.date ? new Date(e.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '?'
          const from = (e.from || '').substring(0, 20).padEnd(20)
          const subject = (e.subject || '').substring(0, 40)
          const readMark = e.read === false ? '*' : ' '
          console.log(`   ${readMark}${String(i + 1).padStart(3)}  ${date.padEnd(20)}  ${from}  ${subject}`)
        }

        console.log('')
        console.log('   * = unread')
        console.log(`\n   View raw email: buddy email:inbox ${resolvedMailbox} --raw <messageId>`)
      } catch (error: unknown) {
        console.error('Error reading inbox:', getErrorMessage(error))
        process.exit(1)
      }

      process.exit(0)
    })

  buddy
    .command('email:reprocess', descriptions.reprocess)
    .option('--bucket <name>', 'S3 bucket name override')
    .option('--prefix <prefix>', 'S3 prefix to scan', { default: 'inbox/' })
    .option('--domain <domain>', 'Email domain (defaults to config/email.ts or MAIL_DOMAIN)')
    .action(async (options?: { bucket?: string; prefix?: string; domain?: string }) => {
      await loadAwsCredentials()

      const emailConfig = await loadEmailConfig()
      const region = process.env.AWS_REGION || 'us-east-1'
      const appName = (process.env.APP_NAME || 'stacks').toLowerCase().replace(/[^a-z0-9-]/g, '-')
      const bucketName = options?.bucket || `${appName}-production-email`
      const prefix = options?.prefix || 'inbox/'
      const domain = options?.domain || process.env.MAIL_DOMAIN || process.env.APP_DOMAIN || (emailConfig?.from?.address?.includes('@') ? emailConfig.from.address.split('@')[1] : undefined) || 'example.com'

      console.log(`\n📧 Reprocessing emails from s3://${bucketName}/${prefix}\n`)

      try {
        const { S3Client } = await import('@stacksjs/ts-cloud')
        const s3 = new S3Client(region)
        const report = await reprocessInboundEmails({
          storage: s3,
          bucket: bucketName,
          prefix,
          domain,
          onProgress(processed, discovered) {
            if (processed % 5 === 0)
              console.log(`   Processed ${processed}/${discovered} emails...`)
          },
        })

        console.log(`   Found ${report.discovered} raw emails to process\n`)
        for (const skipped of report.skipped)
          console.log(`   Skipping ${skipped.key}: ${skipped.error}`)

        for (const mailbox of report.mailboxes) {
          console.log(`   Updated inbox for ${mailbox.mailbox}: ${mailbox.newCount} new, ${mailbox.refreshedCount} refreshed (${mailbox.total} total)`)
        }

        console.log(`\n   Done! Processed ${report.processed} emails.`)
        process.exit(ExitCode.Success)
      } catch (error: unknown) {
        console.error('Error reprocessing:', getErrorMessage(error))
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'email')
}

// Helper: parse headers from raw email string
function parseRawEmailHeaders(rawEmail: string): Record<string, string> {
  const headers: Record<string, string> = {}
  const lines = rawEmail.split(/\r?\n/)
  let currentKey = ''
  let currentValue = ''

  for (const line of lines) {
    if (line === '') break

    if (/^\s/.test(line) && currentKey) {
      currentValue += ' ' + line.trim()
      headers[currentKey] = currentValue
    } else {
      const match = line.match(/^([^:]+):\s*(.*)$/)

      if (match) {
        currentKey = match[1]!.toLowerCase()
        currentValue = match[2] ?? ''
        headers[currentKey] = currentValue
      }
    }
  }

  return headers
}

// Helper: extract email address from "Name <email>" format
function extractEmailAddress(str: string): string {
  if (!str) return ''

  const match = str.match(/<([^>]+)>/)
  return (match?.[1] ?? str).toLowerCase().trim()
}

// Helper: extract display name from "Name <email>" format
function extractEmailName(str: string): string {
  if (!str) return ''

  const match = str.match(/^"?([^"<]+)"?\s*</)
  return match?.[1]?.trim() ?? ''
}
