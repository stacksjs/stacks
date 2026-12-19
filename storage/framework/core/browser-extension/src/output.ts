import { rm } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'

export function containsPath(directory: string, path: string): boolean {
  const child = relative(directory, path)
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)
}

export async function cleanOutput(outdir: string, cwd: string): Promise<void> {
  if (containsPath(outdir, cwd))
    throw new Error(`[browser-extension] output directory would delete the project root: ${outdir}`)
  await rm(outdir, { recursive: true, force: true })
}
