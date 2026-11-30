// `file().clean()` and the byte-sniffing `file().mime()` (stacksjs/stacks#3329).

import type { EnhancedRequest } from '@stacksjs/bun-router'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureMalware, EICAR, registerMalwareDriver, resetMalwareConfig } from '@stacksjs/malware'
import { Storage, UploadedFile } from '@stacksjs/storage'
import { file } from '../src/file-validator'

const PNG = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13])
const root = mkdtempSync(join(tmpdir(), 'stacks-file-clean-'))

let scans = 0
registerMalwareDriver('counting-eicar', () => ({
  name: 'counting-eicar',
  async scan(chunks) {
    scans++
    const parts: Uint8Array[] = []
    for await (const chunk of chunks) parts.push(chunk)
    return Buffer.concat(parts).includes(EICAR) ? { verdict: 'infected', signature: 'Eicar-Test-Signature' } : { verdict: 'clean' }
  },
  health: async () => ({ ok: true, driver: 'counting-eicar' }),
}))

function upload(contents: BlobPart, name: string, type: string): UploadedFile {
  return new UploadedFile(new File([contents], name, { type }))
}

beforeEach(() => {
  scans = 0
  configureMalware({ driver: 'counting-eicar' as never, quarantine: { path: join(root, 'quarantine') } })
})
afterEach(() => resetMalwareConfig())

describe('file().clean()', () => {
  test('EICAR fails validation; a clean file passes', async () => {
    const rule = file().required().clean()
    expect(typeof rule.validateAsync).toBe('function')
    expect(await rule.validateAsync!(upload(EICAR, 'cv.pdf', 'application/pdf'))).toEqual({ valid: false, errors: [{ message: 'was rejected by the malware scanner' }] })
    expect((await rule.validateAsync!(upload('hello', 'a.txt', 'text/plain'))).valid).toBe(true)
  })

  test('a scanner that cannot answer refuses the file', async () => {
    configureMalware({ driver: 'clamd', clamd: { socket: '/nonexistent/clamd.sock' } })
    const result = await file().clean().validateAsync!(upload('hello', 'a.txt', 'text/plain'))
    expect(result.valid).toBe(false)
    expect(result.errors?.[0]?.message).toContain('could not be checked')
  })

  test('size runs before the scan: an oversized file is refused unscanned', async () => {
    const result = await file().maxBytes(3).clean().validateAsync!(upload(EICAR, 'x.bin', 'application/octet-stream'))
    expect(result.valid).toBe(false)
    expect(result.errors?.[0]?.message).toContain('too large')
    expect(scans).toBe(0)
  })

  test('a validator with only synchronous rules has no async phase', () => {
    expect(file().image().maxBytes(10).validateAsync).toBeUndefined()
  })

  test('validation and storage scan the file once between them', async () => {
    Storage.reset().init({ default: 'local', disks: { local: { driver: 'local', root: join(root, 'disk') } } })
    const raw = new File(['clean bytes'], 'notes.txt', { type: 'text/plain' })
    // The router builds a new wrapper per `request.file()` call.
    expect((await file().clean().validateAsync!(new UploadedFile(raw))).valid).toBe(true)
    await Storage.put(new UploadedFile(raw), { dir: 'docs' })
    await new UploadedFile(raw).store('docs')
    expect(scans).toBe(1)
    Storage.reset()
  })
})

describe('file().mime() sniffs the bytes', () => {
  test('a file claiming image/png with non-PNG bytes fails', async () => {
    const result = await file().mime(['image/png']).validateAsync!(upload('<?php system($_GET[1]);', 'shell.png', 'image/png'))
    expect(result.valid).toBe(false)
    expect(result.errors?.[0]?.message).toContain('does not look like image/png')
  })

  test('a real PNG passes, and a PNG claiming JPEG fails', async () => {
    expect((await file().mime(['image/png']).validateAsync!(upload(PNG, 'a.png', 'image/png'))).valid).toBe(true)
    const lying = await file().mime(['image/jpeg']).validateAsync!(upload(PNG, 'a.jpg', 'image/jpeg'))
    expect(lying.errors?.[0]?.message).toBe('is image/png, not image/jpeg')
  })

  test('the claimed type must be allowed too, and runs synchronously', () => {
    expect(file().mime(['image/png']).validate(upload(PNG, 'a.gif', 'image/gif')).valid).toBe(false)
  })

  test('types the sniffer cannot place are judged by the claim', async () => {
    expect((await file().mime(['text/csv']).validateAsync!(upload('a,b\n1,2', 'a.csv', 'text/csv'))).valid).toBe(true)
  })

  test('mime runs before clean, so a mislabelled file is not scanned', async () => {
    const result = await file().clean().mime(['image/png']).validateAsync!(upload(EICAR, 'x.png', 'image/png'))
    expect(result.errors?.[0]?.message).toContain('does not look like')
    expect(scans).toBe(0)
  })
})

describe('the router runs the async rules', () => {
  test('an action whose file field is EICAR answers 422 and never runs', async () => {
    const { enhanceRequest, wrapAction } = await import('@stacksjs/router')
    let handled = false
    const wrapped = wrapAction({
      validations: { document: { rule: file().required().clean() as never } },
      handle: () => {
        handled = true
        return { ok: true }
      },
    } as never, 'POST:/_malware/upload')

    const request = new Request('http://localhost/_malware/upload', { method: 'POST', headers: { accept: 'application/json' } }) as EnhancedRequest
    ;(request as unknown as { files: Record<string, File> }).files = { document: new File([EICAR], 'r.pdf', { type: 'application/pdf' }) }
    const answer = await wrapped(enhanceRequest(request) as never) as Response
    expect(answer.status).toBe(422)
    expect(JSON.stringify(await answer.json())).toContain('rejected by the malware scanner')
    expect(handled).toBe(false)

    const clean = new Request('http://localhost/_malware/upload', { method: 'POST', headers: { accept: 'application/json' } }) as EnhancedRequest
    ;(clean as unknown as { files: Record<string, File> }).files = { document: new File(['fine'], 'r.txt', { type: 'text/plain' }) }
    const ok = await wrapped(enhanceRequest(clean) as never) as Response
    expect(ok.status).toBe(200)
    expect(handled).toBe(true)
  })

  test('validate() and customValidate() execute FileValidator async rules', async () => {
    const { validate, customValidate } = await import('../src/validator')
    await expect(
      validate({ document: upload(EICAR, 'bad.pdf', 'application/pdf') }, { document: file().required().clean() }),
    ).rejects.toMatchObject({ status: 422 })

    await expect(
      customValidate({ document: { rule: file().required().clean() as never, message: {} } }, { document: upload(EICAR, 'bad.pdf', 'application/pdf') }),
    ).rejects.toMatchObject({ status: 422 })
  })
})

process.on('exit', () => rmSync(root, { recursive: true, force: true }))
