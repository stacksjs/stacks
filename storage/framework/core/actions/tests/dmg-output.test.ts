import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeDmgAtomically } from '../src/build/dmg-output'

test('a DMG build preserves other installers and keeps the prior image if notarization fails', async () => {
  const output = mkdtempSync(join(tmpdir(), 'stacks-dmg-output-'))
  const target = join(output, 'Tipami-1.0.0.dmg')
  const other = join(output, 'Postline-0.1.0.dmg')
  try {
    writeFileSync(target, 'prior image')
    writeFileSync(other, 'other installer')

    await expect(writeDmgAtomically(target, async (staged) => {
      writeFileSync(staged, 'image not yet notarized')
      expect(readFileSync(target, 'utf8')).toBe('prior image')
      throw new Error('Notarization failed')
    })).rejects.toThrow('Notarization failed')
    expect(readFileSync(target, 'utf8')).toBe('prior image')

    await writeDmgAtomically(target, async (staged) => {
      writeFileSync(staged, 'replacement image')
    })
    expect(readFileSync(target, 'utf8')).toBe('replacement image')
    expect(readFileSync(other, 'utf8')).toBe('other installer')
    expect(readdirSync(output).sort()).toEqual(['Postline-0.1.0.dmg', 'Tipami-1.0.0.dmg'])
  }
  finally {
    rmSync(output, { recursive: true, force: true })
  }
})
