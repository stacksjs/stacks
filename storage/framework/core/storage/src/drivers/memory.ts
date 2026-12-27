import type { ChecksumOptions, FileContents, MimeTypeOptions, PublicUrlOptions, StorageDriver, TemporaryUrlOptions, Visibility } from '@stacksjs/types'
import type { InMemoryStorageAdapter } from '../adapters/memory'
import type { Visibility as AdapterVisibility } from '../types'
import { createMemoryStorage } from '../adapters/memory'

const adapter = createMemoryStorage()

export const memoryStorage: InMemoryStorageAdapter = adapter

export const memory: StorageDriver = {
  async write(path: string, contents: FileContents): Promise<void> {
    await adapter.write(path, contents)
  },

  async deleteFile(path: string): Promise<void> {
    await adapter.deleteFile(path)
  },

  async createDirectory(path: string): Promise<void> {
    await adapter.createDirectory(path)
  },

  async moveFile(from: string, to: string): Promise<void> {
    await adapter.moveFile(from, to)
  },

  async copyFile(from: string, to: string): Promise<void> {
    await adapter.copyFile(from, to)
  },

  async stat(path: string) {
    return await adapter.stat(path)
  },

  list(path: string, options: { deep: boolean } = { deep: false }) {
    return adapter.list(path, options)
  },

  async changeVisibility(path: string, visibility: Visibility): Promise<void> {
    await adapter.changeVisibility(path, visibility as AdapterVisibility)
  },

  async visibility(path: string) {
    return await adapter.visibility(path)
  },

  async fileExists(path: string): Promise<boolean> {
    return await adapter.fileExists(path)
  },

  async directoryExists(path: string): Promise<boolean> {
    return await adapter.directoryExists(path)
  },

  async publicUrl(path: string, options?: PublicUrlOptions) {
    return await adapter.publicUrl(path, options)
  },

  async temporaryUrl(path: string, options: TemporaryUrlOptions) {
    return await adapter.temporaryUrl(path, options)
  },

  async checksum(path: string, options?: ChecksumOptions) {
    return await adapter.checksum(path, options)
  },

  async mimeType(path: string, options?: MimeTypeOptions) {
    return await adapter.mimeType(path, options)
  },

  async lastModified(path: string): Promise<number> {
    return await adapter.lastModified(path)
  },

  async fileSize(path: string): Promise<number> {
    return await adapter.fileSize(path)
  },

  async read(path: string) {
    return await adapter.read(path)
  },

  async readToString(path: string): Promise<string> {
    return await adapter.readToString(path)
  },

  async readToBuffer(path: string) {
    return await adapter.readToBuffer(path)
  },

  async readToUint8Array(path: string): Promise<Uint8Array> {
    return await adapter.readToUint8Array(path)
  },
}
