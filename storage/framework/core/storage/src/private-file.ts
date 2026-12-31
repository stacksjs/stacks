import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'

export interface WritePrivateFileOptions {
  /** Refuse to overwrite an existing file (O_EXCL). Default: `true`. */
  exclusive?: boolean
  /** POSIX file permission bits. Default: `0o600`. */
  mode?: number
  /** Call `fsync` on the written file descriptor before closing. Default: `true`. */
  sync?: boolean
  /** Call `fsync` on the parent directory after creating/renaming the file. Default: `true`. */
  syncDir?: boolean
}

const encoder = new TextEncoder()

async function writeAll(handle: Awaited<ReturnType<typeof open>>, bytes: Uint8Array): Promise<void> {
  let offset = 0

  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset)
    if (bytesWritten <= 0)
      throw new Error('Short write while persisting private file')

    offset += bytesWritten
  }
}

async function syncParentDirectory(filePath: string): Promise<void> {
  const dir = dirname(filePath)
  const flags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0)
  const handle = await open(dir, flags)

  try {
    await handle.sync()
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EROFS' && code !== 'EPERM')
      throw error
  }
  finally {
    await handle.close()
  }
}

/**
 * Write a private file (`0o600` by default) without following a final-component
 * symlink, optionally refusing to overwrite an existing target (`exclusive: true`)
 * or replacing it atomically through a private sibling temp file (`exclusive: false`).
 * Cleans up any temporary file if writing, syncing, or renaming fails.
 */
export async function writePrivateFile(
  path: string,
  data: string | Uint8Array,
  options: WritePrivateFileOptions = {},
): Promise<void> {
  if (!constants.O_NOFOLLOW)
    throw new Error('Private file writes require O_NOFOLLOW support')

  const exclusive = options.exclusive ?? true
  const mode = options.mode ?? 0o600
  const sync = options.sync ?? true
  const syncDir = options.syncDir ?? true
  const bytes = typeof data === 'string' ? encoder.encode(data) : data

  if (exclusive) {
    const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW
    const handle = await open(path, flags, mode)
    let succeeded = false

    try {
      await writeAll(handle, bytes)
      if (sync)
        await handle.sync()
      succeeded = true
    }
    finally {
      await handle.close()
      if (!succeeded)
        await unlink(path).catch(() => {})
    }

    if (syncDir)
      await syncParentDirectory(path)
    return
  }

  const tempPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW
  const handle = await open(tempPath, flags, mode)
  let renamed = false

  try {
    await writeAll(handle, bytes)
    if (sync)
      await handle.sync()
    await handle.close()
    await rename(tempPath, path)
    renamed = true
  }
  finally {
    if (!renamed) {
      await handle.close().catch(() => {})
      await unlink(tempPath).catch(() => {})
    }
  }

  if (syncDir)
    await syncParentDirectory(path)
}
