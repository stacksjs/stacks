import type { ChecksumOptions, FileContents, MimeTypeOptions, PublicUrlOptions, StorageDriver, TemporaryUrlOptions, Visibility } from '@stacksjs/types'
import type { StorageAdapter, Visibility as AdapterVisibility } from '../types'
import { resolve } from 'node:path'
import process from 'node:process'
import { createLocalStorage } from '../adapters/local'

let _adapterPromise: Promise<StorageAdapter> | null = null

async function loadConfig(): Promise<StorageAdapter> {
  try {
    const { filesystems } = await import('@stacksjs/config')
    const rootDirectory = resolve(filesystems.root || process.cwd())
    return createLocalStorage({ root: rootDirectory })
  }
  catch {
    // Config not available, use defaults
    const rootDirectory = resolve(process.cwd())
    return createLocalStorage({ root: rootDirectory })
  }
}

async function getAdapter(): Promise<StorageAdapter> {
  if (!_adapterPromise) {
    _adapterPromise = loadConfig()
  }

  return _adapterPromise
}

export async function getLocalStorage(): Promise<StorageAdapter> {
  return getAdapter()
}

export const local: StorageDriver = {
  async write(path: string, contents: FileContents): Promise<void> {
    const adapter = await getAdapter()
    await adapter.write(path, contents)
  },

  async deleteFile(path: string): Promise<void> {
    const adapter = await getAdapter()
    await adapter.deleteFile(path)
  },

  async createDirectory(path: string): Promise<void> {
    const adapter = await getAdapter()
    await adapter.createDirectory(path)
  },

  async moveFile(from: string, to: string): Promise<void> {
    const adapter = await getAdapter()
    await adapter.moveFile(from, to)
  },

  async copyFile(from: string, to: string): Promise<void> {
    const adapter = await getAdapter()
    await adapter.copyFile(from, to)
  },

  async stat(path: string) {
    const adapter = await getAdapter()
    return await adapter.stat(path)
  },

  list(path: string, options: { deep: boolean } = { deep: false }) {
    return (async function* () {
      const adapter = await getAdapter()
      yield* adapter.list(path, options)
    })()
  },

  async changeVisibility(path: string, visibility: Visibility): Promise<void> {
    const adapter = await getAdapter()
    await adapter.changeVisibility(path, visibility as AdapterVisibility)
  },

  async visibility(path: string) {
    const adapter = await getAdapter()
    return await adapter.visibility(path)
  },

  async fileExists(path: string): Promise<boolean> {
    const adapter = await getAdapter()
    return await adapter.fileExists(path)
  },

  async directoryExists(path: string): Promise<boolean> {
    const adapter = await getAdapter()
    return await adapter.directoryExists(path)
  },

  async publicUrl(path: string, options?: PublicUrlOptions) {
    const adapter = await getAdapter()
    return await adapter.publicUrl(path, options)
  },

  async temporaryUrl(path: string, options: TemporaryUrlOptions) {
    const adapter = await getAdapter()
    return await adapter.temporaryUrl(path, options)
  },

  async checksum(path: string, options?: ChecksumOptions) {
    const adapter = await getAdapter()
    return await adapter.checksum(path, options)
  },

  async mimeType(path: string, options?: MimeTypeOptions) {
    const adapter = await getAdapter()
    return await adapter.mimeType(path, options)
  },

  async lastModified(path: string): Promise<number> {
    const adapter = await getAdapter()
    return await adapter.lastModified(path)
  },

  async fileSize(path: string): Promise<number> {
    const adapter = await getAdapter()
    return await adapter.fileSize(path)
  },

  async read(path: string) {
    const adapter = await getAdapter()
    return await adapter.read(path)
  },

  async readToString(path: string): Promise<string> {
    const adapter = await getAdapter()
    return await adapter.readToString(path)
  },

  async readToBuffer(path: string) {
    const adapter = await getAdapter()
    return await adapter.readToBuffer(path)
  },

  async readToUint8Array(path: string): Promise<Uint8Array> {
    const adapter = await getAdapter()
    return await adapter.readToUint8Array(path)
  },
}
