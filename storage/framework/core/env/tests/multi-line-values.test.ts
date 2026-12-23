import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decryptEnv, encryptEnv, setEnv } from '../src/cli'
import { splitEnvLines } from '../src/env-lines'
import { parse } from '../src/parser'

const pem = '-----BEGIN PRIVATE KEY-----\nMIIBVQ==\nabc=def#ghi\n-----END PRIVATE KEY-----'
const file = `APP_NAME=Shop\nKEY="${pem}"\n# a note\nAFTER='one\ntwo' # why\nLAST=1\n`

describe('a quoted value over several lines', () => {
  test('is read whole, and so is what follows it', () => {
    const { parsed } = parse(file)
    expect(parsed).toEqual({ APP_NAME: 'Shop', KEY: pem, AFTER: 'one\ntwo', LAST: '1' })
    expect(parse(file.replaceAll('\n', '\r\n')).parsed).toEqual(parsed)
  })

  test('is one entry, and the entries join back into the file', () => {
    expect(splitEnvLines(file)).toHaveLength(6)
    expect(splitEnvLines(file).join('\n')).toBe(file)
  })

  test('is not started by a quote somebody forgot to close', () => {
    expect(parse('A="open\nB="x"\nC=3\n').parsed).toEqual({ A: '"open', B: 'x', C: '3' })
    expect(parse(`A='open\nC=3\n`).parsed.C).toBe('3')
  })

  describe('in a file on disk', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'stacks-env-lines-'))
      writeFileSync(join(dir, '.env'), file)
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))
    const read = () => readFileSync(join(dir, '.env'), 'utf8')

    test('is encrypted whole: none of the key is left in plain text', () => {
      expect(encryptEnv({ cwd: dir }).success).toBe(true)
      expect(read()).not.toContain('MIIBVQ')
      expect(read()).not.toContain('END PRIVATE KEY')
      const { parsed: keys } = parse(readFileSync(join(dir, '.env.keys'), 'utf8'))
      expect(parse(read(), { privateKey: keys.DOTENV_PRIVATE_KEY }).parsed.KEY).toBe(pem)

      expect(decryptEnv({ cwd: dir }).success).toBe(true)
      expect(parse(read()).parsed).toMatchObject({ KEY: pem, AFTER: 'one\ntwo', LAST: '1' })
    })

    test('is replaced whole by env:set', () => {
      expect(setEnv('KEY', 'short', { cwd: dir, plain: true }).success).toBe(true)
      expect(parse(read()).parsed).toEqual({ APP_NAME: 'Shop', KEY: 'short', AFTER: 'one\ntwo', LAST: '1' })
      expect(read()).not.toContain('MIIBVQ')
    })

    test('decrypting leaves a plain value exactly as it was written', () => {
      writeFileSync(join(dir, '.env'), 'PLAIN="a\\nb \\$x"\nSECRET=s\n')
      expect(encryptEnv({ cwd: dir, key: 'SECRET' }).success).toBe(true)
      const before = parse(read()).parsed.PLAIN
      expect(decryptEnv({ cwd: dir }).success).toBe(true)
      expect(parse(read()).parsed.PLAIN).toBe(before!)
      expect(before).toBe('a\nb $x')
    })
  })
})
