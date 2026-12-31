/**
 * The disks an app names itself, under `disks` in config/filesystems.ts.
 *
 * `filesystems.s3` describes one bucket in one region, so an app with two could
 * not say so (stacksjs/stacks#3743): its uploads in one region and its backups
 * in another meant a `PermanentRedirect` for whichever the region did not fit.
 * A disk listed here carries its own bucket, region, endpoint and credentials,
 * and is `Storage.disk(name)` everywhere a disk name is taken: uploads,
 * `disk://name` backup destinations, `updates.disk` for desktop releases.
 */

import type { FilesystemsDisk } from '@stacksjs/types'
import type { DiskConfig, S3DiskConfig, Visibility } from './types/filesystem'
import { resolve } from 'node:path'

/** Where a refused upload is held. An app that could redefine it could publish what the scanner refused. */
const RESERVED = 'quarantine'

type S3Credentials = NonNullable<S3DiskConfig['credentials']>

/** `filesystems.s3` writes AWS's names for a key pair and the disk helpers write `key`/`secret`. Both are read. */
function s3Credentials(credentials: Extract<FilesystemsDisk, { driver: 's3' }>['credentials']): S3Credentials | undefined {
  if (!credentials) return undefined

  return 'accessKeyId' in credentials
    ? { key: credentials.accessKeyId, secret: credentials.secretAccessKey }
    : credentials
}

/** The facade's configuration for each named disk. A name whose value is absent is left out. */
export function namedDisks(
  disks: Record<string, FilesystemsDisk | undefined> | undefined,
  options: { root: string, visibility?: Visibility },
): Record<string, DiskConfig> {
  const named: Record<string, DiskConfig> = {}

  for (const [name, disk] of Object.entries(disks ?? {})) {
    if (!disk) continue
    if (name === RESERVED)
      throw new Error(`config/filesystems.ts cannot define a disk named "${RESERVED}": the framework keeps refused uploads there.`)

    const visibility = disk.visibility ?? options.visibility ?? 'private'

    if (disk.driver === 'local') {
      named[name] = { ...disk, root: resolve(options.root, disk.root), visibility }
      continue
    }

    if (disk.driver === 's3') {
      // Said here, by name. Without it the first request to S3 fails instead,
      // about a bucket called "".
      if (!disk.bucket)
        throw new Error(`The "${name}" disk in config/filesystems.ts has no bucket.`)
      // `usePathStyleEndpoint` stays as given: `r2Disk()`, `gcsDisk()` and
      // `filebaseDisk()` leave it unset because those services want the bucket
      // in the host, and `hetznerDisk()` sets it.
      named[name] = {
        ...disk,
        region: disk.region || 'us-east-1',
        visibility,
        credentials: s3Credentials(disk.credentials),
      }
      continue
    }

    named[name] = { ...disk, visibility } as DiskConfig
  }

  return named
}
