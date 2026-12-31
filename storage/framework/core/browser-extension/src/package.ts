import type { BuildTarget, ExtensionConfig } from './types'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { buildExtension, resolveOutdir } from './build'
import { containsPath } from './output'

export interface PackageOptions {
  target?: BuildTarget
  version: string
  cwd?: string
  /** Output .zip path. @default `<slug>-<version>[-<target>].zip` */
  outfile?: string
  /** Rebuild before zipping. @default true */
  build?: boolean
}

/** kebab-case slug from the extension name, for the default zip filename. */
function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
}

/**
 * Package a built extension into a store-ready `.zip` (one per target). Builds
 * first unless `build: false`. Uses the system `zip` (available on CI runners
 * and dev machines) so the archive matches what the Chrome/Firefox stores
 * expect (files at the archive root, no wrapping directory).
 */
export async function packageExtension(config: ExtensionConfig, options: PackageOptions): Promise<string> {
  const target = options.target ?? 'chrome'
  const cwd = options.cwd ?? process.cwd()

  const outdir = resolve(cwd, resolveOutdir(config, target))
  const suffix = target === 'chrome' ? '' : `-${target}`
  const outfile = resolve(cwd, options.outfile ?? `${slug(config.name)}-${options.version}${suffix}.zip`)
  if (containsPath(outdir, outfile))
    throw new Error('[browser-extension] the package must be written outside the build directory')

  if (options.build !== false)
    await buildExtension(config, { target, version: options.version, cwd })

  if (!existsSync(outdir))
    throw new Error(`[browser-extension] nothing to package: ${outdir} does not exist`)

  await mkdir(dirname(outfile), { recursive: true })
  // Replace the previous release only once zip has written a fresh archive.
  const staged = resolve(dirname(outfile), `.${Bun.randomUUIDv7()}.zip`)

  try {
    const proc = Bun.spawn(['zip', '-r', '-q', staged, '.'], { cwd: outdir, stdout: 'pipe', stderr: 'pipe' })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    if (code !== 0)
      throw new Error(`[browser-extension] zip failed (${code}): ${stderr || stdout}`)

    await rename(staged, outfile)
    return outfile
  }
  finally {
    await rm(staged, { force: true })
  }
}
