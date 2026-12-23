/** `disks` in config/filesystems.ts: more than one bucket, each in its own region (stacksjs/stacks#3743). */
import type { FilesystemsConfig } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { filesystems } from '@stacksjs/config'
import { Storage } from '../src/facade'
import { namedDisks } from '../src/named-disks'
import { hetznerDisk, r2Disk } from '../src/types/filesystem'

const root = '/srv/app'

describe('namedDisks', () => {
  it('keeps each bucket with its own region, endpoint and credentials', () => {
    const disks = namedDisks({
      uploads: { driver: 's3', bucket: 'uploads', region: 'us-west-2' },
      backups: { driver: 's3', bucket: 'backups', credentials: { accessKeyId: 'id', secretAccessKey: 'secret' } },
      minio: { driver: 's3', bucket: 'local', endpoint: 'http://127.0.0.1:9000', usePathStyleEndpoint: true },
    }, { root })
    expect(disks.uploads).toMatchObject({ driver: 's3', bucket: 'uploads', region: 'us-west-2', visibility: 'private' })
    expect(disks.backups).toMatchObject({ region: 'us-east-1', credentials: { key: 'id', secret: 'secret' } })
    expect(disks.minio).toMatchObject({ endpoint: 'http://127.0.0.1:9000', usePathStyleEndpoint: true })
  })

  it('takes what the disk helpers return, their addressing style included', () => {
    const r2 = r2Disk('media', 'account', { credentials: { key: 'k', secret: 's' } })
    const hetzner = hetznerDisk('media', 'fsn1')
    const disks = namedDisks({ r2, hetzner }, { root })
    expect(disks.r2).toEqual(r2)
    expect((disks.r2 as typeof r2).usePathStyleEndpoint).toBeUndefined()
    expect((disks.hetzner as typeof hetzner).usePathStyleEndpoint).toBe(true)
  })

  it('resolves a local root against the configured one, and an absolute one as it is', () => {
    const disks = namedDisks({ exports: { driver: 'local', root: 'storage/exports' }, mount: { driver: 'local', root: '/mnt/data', visibility: 'public' } }, { root })
    expect(disks.exports).toMatchObject({ root: '/srv/app/storage/exports', visibility: 'private' })
    expect(disks.mount).toMatchObject({ root: '/mnt/data', visibility: 'public' })
  })

  it('leaves out an undefined disk, refuses a bucketless one by name, and keeps quarantine to itself', () => {
    expect(namedDisks({ off: undefined }, { root })).toEqual({})
    expect(namedDisks(undefined, { root })).toEqual({})
    expect(() => namedDisks({ backups: { driver: 's3', bucket: '' } }, { root })).toThrow('"backups" disk')
    expect(() => namedDisks({ quarantine: { driver: 'local', root: 'public' } }, { root })).toThrow('quarantine')
  })
})

describe('Storage.disk(name) for a disk the app named', () => {
  const config = filesystems as FilesystemsConfig
  const before = config.disks

  afterEach(() => {
    config.disks = before
    Storage.init({})
  })

  it('reads and writes it, beside the built-in disks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'named-disk-'))
    try {
      config.disks = { exports: { driver: 'local', root: dir } }
      Storage.init({})
      await Storage.disk('exports').write('a.txt', 'hello')
      expect(await Storage.disk('exports').readToString('a.txt')).toBe('hello')
      expect(await Bun.file(join(dir, 'a.txt')).text()).toBe('hello')
      expect(Storage.getConfiguredDisks()).toEqual(expect.arrayContaining(['local', 'public', 'exports']))
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
