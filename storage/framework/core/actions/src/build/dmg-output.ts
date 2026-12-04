import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Replace one finished image without touching other installers or exposing a partial build. */
export async function writeDmgAtomically(dmgPath: string, build: (stagedPath: string) => Promise<void>): Promise<void> {
  const outputDir = dirname(dmgPath)
  mkdirSync(outputDir, { recursive: true })
  const staging = mkdtempSync(join(outputDir, '.stacks-dmg-'))
  const stagedPath = join(staging, basename(dmgPath))
  try {
    await build(stagedPath)
    renameSync(stagedPath, dmgPath)
  }
  finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
