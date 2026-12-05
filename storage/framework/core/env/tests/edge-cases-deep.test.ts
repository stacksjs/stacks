import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  aesDecrypt,
  aesEncrypt,
  applyWithheldEnv,
  decryptValue,
  encryptValue,
  generateKeypair,
  isEncryptedValue,
  isLegacyEncryptedValue,
  isValidPublicKey,
  loadEnvFiles,
  parse,
  parseEnvFromKey,
  partitionTenantEnv,
  plaintextSecrets,
  publicKeyMatchesPrivateKey,
  requireEnv,
  trackedEnvFiles,
  WITHHELD_ENV,
  withheldEnvKeys,
  withholdEnv,
  writeEnv,
} from '../src/index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-env-deep-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/env deep edge cases', () => {
  test('parse strips leading UTF-8 BOM, handles CRLF, blocks prototype keys, and preserves escaped backslashes', () => {
    const src = '\uFEFFAPP_NAME=Stacks\r\n__proto__=polluted\r\nconstructor=evil\r\nprototype=bad\r\nESCAPED="line1\\nline2\\\\nliteral\\t\\"q\\""\r\nSINGLE=\'${APP_NAME} $(echo hi) $2b$10$hash\'\r\n'
    const res = parse(src, { processEnv: {} })

    expect(res.errors).toEqual([])
    expect(res.parsed.APP_NAME).toBe('Stacks')
    expect(res.parsed.ESCAPED).toBe('line1\nline2\\nliteral\t"q"')
    expect(res.parsed.SINGLE).toBe('${APP_NAME} $(echo hi) $2b$10$hash')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.hasOwn(res.parsed, '__proto__')).toBe(false)
    expect(Object.hasOwn(res.parsed, 'constructor')).toBe(false)
    expect(Object.hasOwn(res.parsed, 'prototype')).toBe(false)
  })

  test('parse supports empty default and alternate POSIX parameter expansions (${VAR:-}, ${VAR-}, ${VAR:+}, ${VAR+})', () => {
    const src = [
      'SET_VAL=hello',
      'EMPTY_VAL=',
      'A=${SET_VAL:-}',
      'B=${EMPTY_VAL:-}',
      'C=${UNSET_VAL:-}',
      'D=${SET_VAL-}',
      'E=${EMPTY_VAL-fallback}',
      'F=${UNSET_VAL-fallback}',
      'G=${SET_VAL:+alt-with-hyphen}',
      'H=${EMPTY_VAL:+alt}',
      'I=${EMPTY_VAL+alt}',
      'J=${SET_VAL:+}',
      'K=${toString}',
    ].join('\n')

    const { parsed } = parse(src, { processEnv: {} })
    expect(parsed.A).toBe('hello')
    expect(parsed.B).toBe('')
    expect(parsed.C).toBe('')
    expect(parsed.D).toBe('hello')
    expect(parsed.E).toBe('')
    expect(parsed.F).toBe('fallback')
    expect(parsed.G).toBe('alt-with-hyphen')
    expect(parsed.H).toBe('')
    expect(parsed.I).toBe('alt')
    expect(parsed.J).toBe('')
    // Prototype properties must never leak through variable expansion
    expect(parsed.K).toBe('')
  })

  test('parse blocks disallowed commands, combined date -f flags, and second-order command injection via variables', () => {
    const origWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }

    try {
      const src = [
        'SAFE=$(echo hello world)',
        'BLOCKED=$(sh -c "echo pwned")',
        'DATE_FILE_1=$(date -f /etc/passwd)',
        'DATE_FILE_2=$(date -uf /etc/passwd)',
        'DATE_FILE_3=$(date --file=/etc/passwd)',
        'UNTERMINATED=$(echo "unclosed)',
        'INJECTOR=\'$(echo injected)\'',
        'SECOND_ORDER=${INJECTOR}',
      ].join('\n')

      const { parsed } = parse(src, { processEnv: {} })
      expect(parsed.SAFE).toBe('hello world')
      expect(parsed.BLOCKED).toBe('')
      expect(parsed.DATE_FILE_1).toBe('')
      expect(parsed.DATE_FILE_2).toBe('')
      expect(parsed.DATE_FILE_3).toBe('')
      expect(parsed.UNTERMINATED).toBe('')
      expect(parsed.SECOND_ORDER).toBe('$(echo injected)')
      expect(warnings.length).toBeGreaterThanOrEqual(4)
    }
    finally {
      console.warn = origWarn
    }
  })

  test('loadEnvFiles handles prototype key names like toString without skipping them and respects overload flag', async () => {
    const dir = makeTempDir()
    const file1 = join(dir, '.env.first')
    const file2 = join(dir, '.env.second')
    writeFileSync(file1, 'toString=first\nKEY=one\n')
    writeFileSync(file2, 'toString=second\nKEY=two\nEXTRA=three\n')

    const noOverload = await loadEnvFiles([file1, file2, join(dir, 'missing.env')], { processEnv: {} })
    expect(noOverload.parsed.toString).toBe('first')
    expect(noOverload.parsed.KEY).toBe('one')
    expect(noOverload.parsed.EXTRA).toBe('three')

    const withOverload = await loadEnvFiles([file1, file2], { processEnv: {}, overload: true })
    expect(withOverload.parsed.toString).toBe('second')
    expect(withOverload.parsed.KEY).toBe('two')
  })

  test('crypto v2 round-trips empty, Unicode, and $-containing secrets and rejects tampering or wrong keys', () => {
    const kp1 = generateKeypair()
    const kp2 = generateKeypair()

    expect(isValidPublicKey(kp1.publicKey)).toBe(true)
    expect(isValidPublicKey('not-a-key')).toBe(false)
    expect(isValidPublicKey(null)).toBe(false)
    expect(publicKeyMatchesPrivateKey(kp1.publicKey, kp1.privateKey)).toBe(true)
    expect(publicKeyMatchesPrivateKey(kp1.publicKey, kp2.privateKey)).toBe(false)

    for (const secret of ['', '$2b$12$abc$(whoami)${HOME}', '🚀 日本語 café\nnewline\0null']) {
      const enc = encryptValue(secret, kp1.publicKey)
      expect(isEncryptedValue(enc)).toBe(true)
      expect(isLegacyEncryptedValue(enc)).toBe(false)
      expect(decryptValue(enc, kp1.privateKey)).toBe(secret)
      expect(() => decryptValue(enc, kp2.privateKey)).toThrow('Environment decryption failed')

      // Flipping a character in the ciphertext envelope fails authentication
      const tampered = `${enc.slice(0, -2)}${enc.endsWith('AA') ? 'BB' : 'AA'}`
      expect(() => decryptValue(tampered, kp1.privateKey)).toThrow('Environment decryption failed')
    }

    // Decrypted secrets containing ${VAR} or $(echo hi) are NOT expanded by parse()
    const encryptedDollar = encryptValue('${OTHER} $(echo no)', kp1.publicKey)
    const parsed = parse(`OTHER=leaked\nSECRET=${encryptedDollar}\n`, { privateKey: kp1.privateKey, processEnv: {} })
    expect(parsed.parsed.SECRET).toBe('${OTHER} $(echo no)')
    expect(parsed.skippedEncrypted).toEqual([])

    // AES helper rejects tampered auth tags
    const aesKey = Buffer.from('short-key')
    const box = aesEncrypt('hello world', aesKey)
    expect(aesDecrypt(box.ciphertext, aesKey, box.iv, box.authTag)).toBe('hello world')
    expect(() => aesDecrypt(box.ciphertext, aesKey, box.iv, '00'.repeat(16))).toThrow('Decryption failed')

    expect(parseEnvFromKey('DOTENV_PRIVATE_KEY_STAGING')).toBe('staging')
    expect(parseEnvFromKey('DOTENV_PRIVATE_KEY')).toBe('')
  })

  test('partitionTenantEnv ignores punctuation-only and prototype-polluting tenant slugs', () => {
    const values = {
      _INTERNAL: '1',
      PROTO_KEY: '2',
      ANALYTICS_TOKEN: '3',
      APP_NAME: 'mine',
    }
    const partition = partitionTenantEnv(values, {
      self: '---',
      tenants: ['---', '...', '__proto__', 'constructor', 'analytics'],
    })

    expect(partition.own._INTERNAL).toBe('1')
    expect(partition.own.PROTO_KEY).toBe('2')
    expect(partition.own.APP_NAME).toBe('mine')
    expect(partition.foreign.analytics).toEqual({ ANALYTICS_TOKEN: '3' })
    expect(Object.keys(partition.foreign)).toEqual(['analytics'])
  })

  test('trackedEnvFiles excludes nested .env.example and .env.keys while including committed env files', () => {
    const files = trackedEnvFiles([
      '.env.example',
      'apps/api/.env.example',
      '.env.production',
      'apps/api/.env.staging',
      '.env.keys',
      'apps/api/.env.keys',
      'README.md',
    ].join('\n'))

    expect(files).toEqual(['.env.production', 'apps/api/.env.staging'])
  })

  test('plaintextSecrets strict mode validates public keys, catches private key material, and honors placeholders', () => {
    const kp = generateKeypair()
    const findings = plaintextSecrets(
      {
        DOTENV_PUBLIC_KEY: 'legacy-bad-key',
        DOTENV_PRIVATE_KEY: kp.privateKey,
        API_SECRET: 'real-secret',
        MAIL_PASSWORD: 'null',
        APP_NAME: 'Stacks',
        REF: '${APP_NAME}',
      },
      {
        placeholders: { MAIL_PASSWORD: 'null' },
        strict: true,
      },
    )

    expect(findings).toEqual([
      { key: 'DOTENV_PUBLIC_KEY', reason: 'invalid-public-key' },
      { key: 'DOTENV_PRIVATE_KEY', reason: 'private-key-material' },
      { key: 'API_SECRET', reason: 'plaintext-secret' },
      { key: 'MAIL_PASSWORD', reason: 'plaintext-value' },
      { key: 'APP_NAME', reason: 'plaintext-value' },
    ])
  })

  test('writeEnv rejects newline/equals/null injection in key names and safely quotes special values', () => {
    const dir = makeTempDir()
    const envFile = join(dir, '.env')
    writeFileSync(envFile, 'EXISTING=old\n')

    expect(() => writeEnv('BAD\nINJECTED' as any, '1', { path: envFile })).toThrow(TypeError)
    expect(() => writeEnv('BAD=KEY' as any, '1', { path: envFile })).toThrow(TypeError)
    expect(() => writeEnv('BAD\0KEY' as any, '1', { path: envFile })).toThrow(TypeError)
    expect(() => writeEnv('' as any, '1', { path: envFile })).toThrow(TypeError)

    writeEnv('EXISTING' as any, 'has "quotes" and\nnewline', { path: envFile })
    const raw = readFileSync(envFile, 'utf8')
    const reparsed = parse(raw, { processEnv: {} })
    expect(reparsed.parsed.EXISTING).toBe('has "quotes" and\nnewline')
  })

  test('requireEnv treats prototype properties like toString as missing and withholdEnv merges cleanly', () => {
    const mockEnv = { PRESENT: 'yes', EMPTY: '' } as any
    expect(() => requireEnv(['PRESENT', 'toString', 'EMPTY'], mockEnv)).toThrow('toString, EMPTY')

    const customEnv: Record<string, string | undefined> = {
      [WITHHELD_ENV]: '  FOO , , BAR ',
      FOO: '1',
      BAR: '2',
      KEEP: '3',
    }
    expect([...withheldEnvKeys(customEnv)]).toEqual(['FOO', 'BAR'])
    expect(applyWithheldEnv(customEnv)).toEqual(['FOO', 'BAR'])
    expect(customEnv.FOO).toBeUndefined()
    expect(customEnv.BAR).toBeUndefined()
    expect(customEnv.KEEP).toBe('3')

    const merged = withholdEnv(['EXTRA_KEY'])
    expect(merged[WITHHELD_ENV]).toContain('EXTRA_KEY')
  })
})
