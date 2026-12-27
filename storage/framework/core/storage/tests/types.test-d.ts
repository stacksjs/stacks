import type { DiskName, DiskPathRef, SignedUrlOptions } from '../src'
import { Storage } from '../src'

declare module '../src' {
  interface KnownDisks {
    local: true
    public: true
    s3: true
  }
}

const disk: DiskName = 's3'
const ref: DiskPathRef = 's3:uploads/report.pdf'
const customRef: DiskPathRef = 'archive:2026/backup.tar'
const signedOpts: SignedUrlOptions = { expiresIn: 60, disk: 'public' }

const configured: DiskName[] = Storage.getConfiguredDisks()
const defaultDisk: DiskName = Storage.getDefaultDisk()

void Storage.configure('s3', { driver: 's3', bucket: 'my-bucket' })
void Storage.setDefaultDisk(defaultDisk)
void Storage.getDiskConfig(disk)
void Storage.copyAcross('local:a.txt', 's3:b.txt')
void Storage.moveAcross(ref, customRef)
void [configured, signedOpts]
