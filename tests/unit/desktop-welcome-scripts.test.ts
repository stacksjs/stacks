import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

const MAIN_SCRIPTS = [
  'resources/assets/scripts/main.ts',
  'storage/framework/defaults/resources/assets/scripts/main.ts',
] as const

describe('desktop welcome scripts DOM hardening', () => {
  for (const relativePath of MAIN_SCRIPTS) {
    test(`${relativePath} avoids unsafe innerHTML assignments and document.write`, () => {
      const source = readFileSync(resolve(ROOT, relativePath), 'utf8')
      expect(source).not.toMatch(/\.innerHTML\s*=/)
      expect(source).not.toMatch(/\.document\.write\s*\(/)
      expect(source).toContain('printDoc.importNode(welcomeContent, true)')
      expect(source).toContain('taskbarContextMenu.replaceChildren(')
    })
  }
})
