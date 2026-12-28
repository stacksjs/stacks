import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { publicPath, resourcesPath, storagePath } from '@stacksjs/path'

const isVerbose = process.argv.includes('--verbose') || process.argv.includes('-v')

function debug(...args: unknown[]): void {
  if (isVerbose)
    console.log('🔍', ...args)
}

/** Recursively copy a directory tree. */
function copyDir(src: string, dest: string): void {
  if (!existsSync(dest))
    mkdirSync(dest, { recursive: true })
  for (const item of readdirSync(src)) {
    if (item === '.DS_Store')
      continue
    const srcPath = join(src, item)
    const destPath = join(dest, item)
    if (statSync(srcPath).isDirectory())
      copyDir(srcPath, destPath)
    else
      copyFileSync(srcPath, destPath)
  }
}

export interface BuildFrontendStaticOptions {
  /**
   * Output directory for the static site. Defaults to
   * `storage/framework/frontend-dist` — the `root` the `sites.public`
   * cloud config expects.
   */
  outDir?: string
  /**
   * Override the source STX entry template path. Defaults to
   * `resources/views/index.stx`.
   */
  entryTemplate?: string
}

/**
 * Render an STX template file to static HTML using `@stacksjs/stx`'s real
 * compiler/renderer (supporting `<script server>` TypeScript & imports,
 * layouts, includes, components, `@if`/`@foreach`, and signals).
 */
export async function renderStaticStxTemplate(templatePath: string): Promise<string> {
  const { renderTemplate } = await import('@stacksjs/stx')
  const rendered = await renderTemplate(templatePath, {
    viewsDir: resourcesPath('views'),
    layoutsDir: resourcesPath('views/layouts'),
    componentsDir: resourcesPath('components'),
    partialsDir: resourcesPath('partials'),
  } as Record<string, unknown>)

  return typeof rendered === 'string'
    ? rendered
    : (rendered as { html?: string })?.html ?? String(rendered ?? '')
}

/**
 * Build the marketing / public static site.
 *
 * Pre-renders `resources/views/index.stx` to a static `index.html` using
 * `@stacksjs/stx`, copies `resources/assets` into `<outDir>/assets`, and
 * copies the project `public/` directory into `<outDir>`.
 *
 * @returns The absolute path to the built static-site directory.
 */
export async function buildFrontendStatic(options: BuildFrontendStaticOptions = {}): Promise<string> {
  const buildDir = options.outDir ?? storagePath('framework/frontend-dist')

  // Clean and create build directory
  if (existsSync(buildDir))
    rmSync(buildDir, { recursive: true })
  mkdirSync(buildDir, { recursive: true })
  mkdirSync(join(buildDir, 'assets'), { recursive: true })

  // Build the frontend index.html from the STX template via @stacksjs/stx
  const indexPath = options.entryTemplate ?? resourcesPath('views/index.stx')
  if (existsSync(indexPath)) {
    const html = await renderStaticStxTemplate(indexPath)
    writeFileSync(join(buildDir, 'index.html'), html)
    debug('  Built index.html via @stacksjs/stx renderTemplate')
  }
  else {
    // Fallback to default index
    const defaultIndex = `<!DOCTYPE html>
<html><head><title>Stacks</title></head>
<body><h1>Welcome to Stacks</h1></body></html>`
    writeFileSync(join(buildDir, 'index.html'), defaultIndex)
  }

  // Copy resources/assets directory into <outDir>/assets
  const assetsPath = resourcesPath('assets')
  if (existsSync(assetsPath)) {
    copyDir(assetsPath, join(buildDir, 'assets'))
    debug('  Copied resources/assets directory')
  }

  // Copy project public/ directory into <outDir> (favicons, images, etc.)
  const projectPublic = publicPath()
  if (existsSync(projectPublic)) {
    copyDir(projectPublic, buildDir)
    debug('  Copied public/ directory')
  }

  return buildDir
}

// When invoked directly (e.g. `bun .../build/frontend-static.ts` via
// `runAction(Action.BuildFrontendStatic)`), build into the default dir.
if (import.meta.main) {
  const outDir = await buildFrontendStatic()
  console.log(`✓ Built frontend static site → ${outDir}`)
}
