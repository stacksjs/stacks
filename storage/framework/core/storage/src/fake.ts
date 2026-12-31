import type { Buffer } from 'node:buffer'
import { InMemoryStorageAdapter } from './adapters/memory'
import type { PutResult } from './types'

/**
 * Isolated in-memory disk returned by `Storage.fake()` and
 * `Storage.persistentFake()`. Implements the full {@link StorageAdapter}
 * contract plus Laravel-style assertion helpers.
 */
export class FakeStorageDisk extends InMemoryStorageAdapter {
  // Facade-like convenience aliases so tests can call either `disk.put(...)` or `disk.write(...)`
  async put(path: string, contents: string | Uint8Array | Buffer): Promise<PutResult> {
    return this.write(path, contents)
  }

  async get(path: string): Promise<string> {
    return this.readToString(path)
  }

  async exists(path: string): Promise<boolean> {
    return this.fileExists(path)
  }

  async missing(path: string): Promise<boolean> {
    return !(await this.fileExists(path))
  }

  async delete(path: string): Promise<void> {
    return this.deleteFile(path)
  }

  async copy(from: string, to: string): Promise<void> {
    return this.copyFile(from, to)
  }

  async move(from: string, to: string): Promise<void> {
    return this.moveFile(from, to)
  }

  /**
   * Assert that a file (or every file in an array of paths) exists on this disk.
   * When `expectedContent` is provided (for a single path), also asserts exact content equality.
   */
  assertExists(paths: string | string[], expectedContent?: string | Uint8Array): this {
    const list = Array.isArray(paths) ? paths : [paths]

    for (const rawPath of list) {
      const normalized = this.normalizePath(rawPath)
      const entry = this.files.get(normalized)
      if (!entry) {
        throw new Error(`Unable to find a file at path [${rawPath}].`)
      }

      if (expectedContent !== undefined && list.length === 1) {
        const expectedBytes = typeof expectedContent === 'string'
          ? new TextEncoder().encode(expectedContent)
          : expectedContent
        const actual = entry.contents
        const equal = actual.length === expectedBytes.length
          && actual.every((b, idx) => b === expectedBytes[idx])

        if (!equal) {
          throw new Error(`File at path [${rawPath}] did not match expected content.`)
        }
      }
    }

    return this
  }

  /**
   * Assert that a file (or every file in an array of paths) does NOT exist on this disk.
   */
  assertMissing(paths: string | string[]): this {
    const list = Array.isArray(paths) ? paths : [paths]

    for (const rawPath of list) {
      const normalized = this.normalizePath(rawPath)
      if (this.files.has(normalized)) {
        throw new Error(`Found unexpected file at path [${rawPath}].`)
      }
    }

    return this
  }

  /**
   * Assert that a directory contains no files (directly or in nested subdirectories).
   */
  assertDirectoryEmpty(dir = ''): this {
    const normalized = this.normalizePath(dir)
    const prefix = normalized ? `${normalized}/` : ''
    const found: string[] = []

    for (const filePath of this.files.keys()) {
      if (!prefix || filePath.startsWith(prefix)) {
        found.push(filePath)
      }
    }

    if (found.length > 0) {
      throw new Error(
        `Directory [${dir || '/'}] is not empty; found ${found.length} file(s): ${found.join(', ')}.`,
      )
    }

    return this
  }

  /**
   * Assert that `dir` contains exactly `expected` files.
   * Counts immediate children by default; pass `{ deep: true }` to count recursively.
   */
  assertCount(dir: string, expected: number, options?: { deep?: boolean }): this {
    const normalized = this.normalizePath(dir)
    const prefix = normalized ? `${normalized}/` : ''
    const deep = options?.deep ?? false
    const matched: string[] = []

    for (const filePath of this.files.keys()) {
      if (prefix) {
        if (!filePath.startsWith(prefix)) continue

        const relative = filePath.slice(prefix.length)
        if (!deep && relative.includes('/')) continue

        matched.push(filePath)
      }
      else {
        if (!deep && filePath.includes('/')) continue

        matched.push(filePath)
      }
    }

    if (matched.length !== expected) {
      throw new Error(
        `Expected ${expected} file(s) in [${dir || '/'}], but found ${matched.length} (${matched.join(', ') || 'none'}).`,
      )
    }

    return this
  }
}
