import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deleteEmptyFolders } from '../src/delete'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('deleteEmptyFolders', () => {
  test('removes a chain of nested empty folders, not only the innermost', async () => {
    const root = mkdtempSync(join(tmpdir(), 'empty-folders-'))
    roots.push(root)
    mkdirSync(join(root, 'a/b/c'), { recursive: true })
    mkdirSync(join(root, 'keep/deep'), { recursive: true })
    writeFileSync(join(root, 'keep/deep/file.txt'), 'x')

    const result = await deleteEmptyFolders(root)

    expect(result.isOk).toBe(true)
    expect(existsSync(join(root, 'a'))).toBe(false)
    expect(existsSync(join(root, 'keep/deep/file.txt'))).toBe(true)
    expect(existsSync(root)).toBe(true)
  })
})
