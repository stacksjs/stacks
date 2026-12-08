/**
 * Runs the real `buddy cloud:harden` through the real flag parser, against
 * the fake account in cloud-harden-account.ts. When the process ends it
 * prints, after a marker, every call the account received and the access key
 * ID and session token that were in the process when the client was made.
 * For cloud-harden.test.ts.
 */
import { writeSync } from 'node:fs'
import process from 'node:process'
import { ACCOUNT_MARKER, fakeAws, freshAccount, hardenedAccount } from './cloud-harden-account'

// Nothing in this process may reach AWS. The fake stands in for the account,
// and a request that left anyway would be a bug in this fixture.
globalThis.fetch = (() => {
  throw new Error('cloud-harden fixture: a request left the process')
}) as unknown as typeof fetch

const accounts = {
  'fresh': freshAccount,
  'hardened': hardenedAccount,
  'no-trail': () => freshAccount({ trail: false }),
}
const aws = fakeAws(accounts[(process.env.CLOUD_HARDEN_ACCOUNT ?? 'fresh') as keyof typeof accounts]())

// The real client takes its credentials from the process when it is made.
let keyId: string | null = null
let sessionToken: string | null = null
const tsCloud = await import('@stacksjs/ts-cloud')
Bun.plugin({
  setup(build) {
    build.module('@stacksjs/ts-cloud', () => ({
      exports: {
        ...tsCloud,
        awsAccountHardeningApi: () => {
          keyId = process.env.AWS_ACCESS_KEY_ID ?? null
          sessionToken = process.env.AWS_SESSION_TOKEN ?? null
          return aws.api
        },
      },
      loader: 'object',
    }))
  },
})

// Written at exit, so a run the command ends itself (a shell that cannot answer) is recorded too.
process.on('exit', () => {
  writeSync(1, `\n${ACCOUNT_MARKER}${JSON.stringify({ calls: aws.calls, writes: aws.writes, keyId, sessionToken })}\n`)
})

// buddy has read the project's config by the time a command runs, so the
// command reads it again for the environment it was pointed at.
const { path } = await import('@stacksjs/path')
await import(path.projectPath('config/cloud.ts'))

const { cli } = await import('@stacksjs/cli')
const { cloud } = await import('../../src/commands/cloud')

const buddy = cli('buddy')
cloud(buddy)
await buddy.parse(['node', 'buddy', ...process.argv.slice(2)])
