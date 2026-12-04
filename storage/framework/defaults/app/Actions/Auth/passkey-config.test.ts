import { afterEach, describe, expect, it } from 'bun:test'
import { config } from '@stacksjs/config'
import { passkeyParty } from './passkey-config'

/** The relying party's origin, from config or from APP_URL, which is often a bare host. */
const saved = { passkeys: config.auth.passkeys, url: config.app.url, name: config.app.name }
afterEach(() => {
  config.auth.passkeys = saved.passkeys
  config.app.url = saved.url
  config.app.name = saved.name
})

describe('passkeyParty', () => {
  it('is null while passkeys are off', () => {
    config.auth.passkeys = { enabled: false }
    expect(passkeyParty()).toBeNull()
  })

  it('takes a bare-host APP_URL as an https origin', () => {
    config.auth.passkeys = { enabled: true }
    config.app.url = 'example.com'
    config.app.name = 'Example'
    expect(passkeyParty()).toEqual({ origin: 'https://example.com', name: 'Example' })
  })

  it('keeps a full APP_URL\'s scheme and port, and drops its path', () => {
    config.auth.passkeys = { enabled: true, name: 'Local' }
    config.app.url = 'http://localhost:3100/app/'
    expect(passkeyParty()).toEqual({ origin: 'http://localhost:3100', name: 'Local' })
  })

  it('prefers an explicit origin', () => {
    config.auth.passkeys = { enabled: true, origin: 'https://id.example.com/' }
    config.app.url = 'example.com'
    expect(passkeyParty()?.origin).toBe('https://id.example.com')
  })
})
