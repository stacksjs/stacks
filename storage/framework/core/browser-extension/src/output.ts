import { realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

function contains(directory: string, path: string): boolean {
  const child = relative(directory, path)
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)
}

// Output directories and archives need not exist yet. Resolve symlinks in
// their existing ancestors and keep the rest of the requested path intact.
function physicalPath(path: string): string {
  let ancestor = resolve(path)
  const suffix: string[] = []

  while (true) {
    try {
      return join(realpathSync.native(ancestor), ...suffix)
    }
    catch (error) {
      const parent = dirname(ancestor)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor)
        throw error

      suffix.unshift(basename(ancestor))
      ancestor = parent
    }
  }
}

export function containsPath(directory: string, path: string): boolean {
  return contains(directory, path) || contains(physicalPath(directory), physicalPath(path))
}

export async function cleanOutput(outdir: string, cwd: string): Promise<void> {
  if (containsPath(outdir, cwd))
    throw new Error(`[browser-extension] output directory would delete the project root: ${outdir}`)

  await rm(outdir, { recursive: true, force: true })
}
