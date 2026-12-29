import type { BuiltinDiskName, DiskName, DiskPathRef, FilesystemConfig, SignedUrlOptions } from '../src'
import { Storage } from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

declare module '../src' {
  interface KnownDisks {
    local: true
    public: true
    s3: true
  }
}

type _Builtin = Expect<Equal<BuiltinDiskName, 'local' | 'public' | 's3' | 'quarantine'>>
type _ConfigDefault = Expect<Equal<FilesystemConfig['default'], DiskName>>

const disk: DiskName = 's3'
const quarantineDisk: DiskName = 'quarantine'
const ref: DiskPathRef = 's3:uploads/report.pdf'
const quarantineRef: DiskPathRef = 'quarantine:bad.bin'
const customRef: DiskPathRef = 'archive:2026/backup.tar'
const signedOpts: SignedUrlOptions = { expiresIn: 60, disk: 'public' }

const configured: DiskName[] = Storage.getConfiguredDisks()
const defaultDisk: DiskName = Storage.getDefaultDisk()

void Storage.configure('s3', { driver: 's3', bucket: 'my-bucket' })
void Storage.setDefaultDisk(defaultDisk)
void Storage.getDiskConfig(disk)
void Storage.getDiskConfig(quarantineDisk)
void Storage.copyAcross('local:a.txt', 's3:b.txt')
void Storage.moveAcross(ref, customRef)
void [configured, signedOpts, quarantineRef]

type _All = [_Builtin, _ConfigDefault]
export type { _All }
