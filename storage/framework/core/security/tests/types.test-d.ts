import type { CookieCryptoOptions, DecryptOptions, EncryptCookiesMiddlewareOptions } from '../src'
import { decrypt, getPreviousAppKeys, needsReencryption } from '../src'

const keys = ['old-key-1', 'old-key-2'] as const
const decryptOpts: DecryptOptions = { key: 'primary', previousKeys: keys }
const cookieOpts: CookieCryptoOptions = { key: 'primary', previousKeys: keys }
const mwOpts: EncryptCookiesMiddlewareOptions = { except: ['theme', 'locale'] as const, mode: 'encrypt', previousKeys: keys }

void getPreviousAppKeys(keys)
void decrypt('cipher', decryptOpts)
void decrypt('cipher', 'primary', { previousKeys: keys })
void needsReencryption('cipher', { previousKeys: keys })
void [cookieOpts, mwOpts]
