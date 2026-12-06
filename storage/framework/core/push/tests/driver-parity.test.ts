import type { PushResult } from '@stacksjs/types'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { apns, fcm } from '../src'

const ENV_KEYS = [
  'APNS_TEAM_ID',
  'APNS_KEY_ID',
  'APNS_PRIVATE_KEY',
  'APNS_KEY',
  'APNS_KEY_PATH',
  'APNS_TOPIC',
  'APNS_BUNDLE_ID',
  'APNS_SANDBOX',
] as const

const savedEnv = new Map<string, string | undefined>()
let tempDir = ''

function saveAndClearApnsEnv(): void {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key))
      savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
}

afterEach(() => {
  apns.resetConfiguration()
  fcm.resetConfiguration()
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true })
    tempDir = ''
  }
})

describe('push driver parity (APNs & FCM)', () => {
  it('resolves APNs credentials from APNS_PRIVATE_KEY, APNS_KEY, and APNS_KEY_PATH fallbacks', async () => {
    saveAndClearApnsEnv()
    expect(await apns.isConfigured()).toBe(false)

    process.env.APNS_TEAM_ID = 'TEAM123456'
    process.env.APNS_KEY_ID = 'KEY1234567'
    process.env.APNS_TOPIC = 'com.example.app'
    process.env.APNS_PRIVATE_KEY = 'PEM-FROM-PRIVATE-KEY'
    process.env.APNS_SANDBOX = 'true'

    const fromPrimary = await apns.resolveConfig()
    expect(fromPrimary).toEqual({
      teamId: 'TEAM123456',
      keyId: 'KEY1234567',
      privateKey: 'PEM-FROM-PRIVATE-KEY',
      topic: 'com.example.app',
      sandbox: true,
    })
    expect(await apns.isConfigured()).toBe(true)

    delete process.env.APNS_PRIVATE_KEY
    process.env.APNS_KEY = 'PEM-FROM-APNS-KEY'
    expect((await apns.resolveConfig()).privateKey).toBe('PEM-FROM-APNS-KEY')

    delete process.env.APNS_KEY
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-apns-key-'))
    const keyFile = join(tempDir, 'AuthKey.p8')
    writeFileSync(keyFile, 'PEM-FROM-KEY-PATH\n')
    process.env.APNS_KEY_PATH = keyFile
    expect((await apns.resolveConfig()).privateKey).toBe('PEM-FROM-KEY-PATH')
    expect(await apns.isConfigured()).toBe(true)
  })

  it('reports FCM configuration state through fcm.isConfigured()', async () => {
    expect(await fcm.isConfigured()).toBe(false)

    fcm.configure({
      projectId: 'demo-project',
      serviceAccount: {
        clientEmail: 'firebase@demo-project.iam.gserviceaccount.com',
        privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      },
    })
    expect(await fcm.isConfigured()).toBe(true)
  })

  it('supports strongly typed PushResult<TData>', () => {
    const typed: PushResult<{ count: number }> = {
      success: true,
      provider: 'apns',
      message: 'ok',
      data: { count: 2 },
    }
    const count: number = typed.data!.count
    expect(count).toBe(2)
  })
})
