import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matchesBucketOriginDomain } from '../deploy'
import { resolveSafeStaticFile } from '../dev'

describe('Deploy hardening: static dev traversal guard and exact CloudFront origin matching', () => {
  it('blocks ../ traversal, percent-encoded traversal, null bytes, and escaping symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-deploy-dev-'))
    const dist = join(root, 'dist')
    mkdirSync(dist, { recursive: true })
    writeFileSync(join(root, '.env'), 'SECRET=1')
    writeFileSync(join(dist, 'index.html'), '<h1>ok</h1>')
    symlinkSync(join(root, '.env'), join(dist, 'leak.txt'))

    try {
      expect(resolveSafeStaticFile(dist, '/')).toContain('index.html')
      expect(resolveSafeStaticFile(dist, '/../../.env')).toBeNull()
      expect(resolveSafeStaticFile(dist, '/%2e%2e/.env')).toBeNull()
      expect(resolveSafeStaticFile(dist, '/index.html%00.png')).toBeNull()
      expect(resolveSafeStaticFile(dist, '/leak.txt')).toBeNull()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('matches exact S3 bucket origin hostnames without colliding on prefix-sharing buckets', () => {
    expect(matchesBucketOriginDomain('my-app.s3.us-east-1.amazonaws.com', 'my-app')).toBe(true)
    expect(matchesBucketOriginDomain('my-app.s3.amazonaws.com', 'my-app')).toBe(true)
    expect(matchesBucketOriginDomain('my-app-staging.s3.us-east-1.amazonaws.com', 'my-app')).toBe(false)
    expect(matchesBucketOriginDomain('other-my-app.s3.us-east-1.amazonaws.com', 'my-app')).toBe(false)
  })
})
