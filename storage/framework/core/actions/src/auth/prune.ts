import process from 'node:process'
import {
  deleteExpiredTokens,
  deleteRevokedTokens,
  pruneExpiredAuthArtifacts,
  pruneOAuthAuthorizationArtifacts,
} from '@stacksjs/auth'
import { log } from '@stacksjs/logging'

// Parse arguments from process.argv
const args = process.argv.slice(2)
const hasFlag = (name: string): boolean => {
  return args.includes(`--${name}`)
}
const getArg = (name: string): string | undefined => {
  const idx = args.findIndex(a => a.startsWith(`--${name}=`) || a.startsWith(`-${name.charAt(0)}=`))

  if (idx !== -1) {
    const arg = args[idx]
    if (!arg) return undefined

    const eqIdx = arg.indexOf('=')
    return eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined
  }

  const flagIdx = args.findIndex(a => a === `--${name}` || a === `-${name.charAt(0)}`)
  const value = flagIdx !== -1 ? args[flagIdx + 1] : undefined
  if (value && !value.startsWith('-')) {
    return value
  }

  return undefined
}

const pruneExpired = !hasFlag('no-expired')
const pruneRevoked = !hasFlag('no-revoked')
const daysOld = Number(getArg('days')) || 7

log.info('Pruning authentication tokens...')

let expiredCount = 0
let revokedCount = 0
let oauthCount = 0
let artifactCount = 0

// Prune expired tokens and auxiliary auth state (resets, 2FA challenges,
// remember tokens, email verifications, magic links, impersonations, connect codes)
if (pruneExpired) {
  log.info('Removing expired tokens...')

  expiredCount = await deleteExpiredTokens()

  log.success(`Removed ${expiredCount} expired token(s)`)

  const oauth = await pruneOAuthAuthorizationArtifacts({
    consumedRetentionMs: daysOld * 24 * 60 * 60 * 1000,
  })
  oauthCount = oauth.authorizationRequests + oauth.authorizationCodes
  log.success(`Removed ${oauth.authorizationRequests} OAuth authorization request(s)`)
  log.success(`Removed ${oauth.authorizationCodes} OAuth authorization code(s)`)

  const artifacts = await pruneExpiredAuthArtifacts({
    consumedRetentionMs: daysOld * 24 * 60 * 60 * 1000,
  })
  artifactCount = artifacts.total
  log.success(`Removed ${artifactCount} expired auth artifact(s)`)
}

// Prune revoked tokens older than specified days
if (pruneRevoked) {
  log.info(`Removing tokens revoked more than ${daysOld} day(s) ago...`)

  revokedCount = await deleteRevokedTokens(daysOld)

  log.success(`Removed ${revokedCount} revoked token(s)`)
}

log.success(`Token pruning complete. Total removed: ${expiredCount + revokedCount + oauthCount + artifactCount}`)

await log.flush()
process.exit(0)
