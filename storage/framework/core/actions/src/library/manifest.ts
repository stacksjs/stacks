import type { LibraryConfig } from '@stacksjs/types/library'
import type { ResolvedLibraryPackage } from './packages'

export interface LibraryManifest {
  name: string
  type: 'module'
  version: string
  description: string
  author?: string
  contributors?: string[]
  license?: string
  private?: true
  homepage?: string
  repository?: { type: string, url: string }
  bugs?: { url: string }
  keywords?: string[]
  exports: Record<string, unknown>
  module: string
  types: string
  files: string[]
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  publishConfig?: { access: 'public' | 'restricted' }
  stacks: { kind: string, sources: string[], assets?: string[], runtime?: 'standalone' | 'stx' }
}

/**
 * The README a package publishes when its config names none. The manifest
 * always lists README.md in `files`, so without this every package went to
 * the registry with an empty page.
 */
export function generatedReadme(pkg: ResolvedLibraryPackage, config: LibraryConfig | undefined): string {
  const lines = [`# ${pkg.name}`, '', pkg.description, '', '## Install', '', '```sh', `bun add ${pkg.name}`, '```', '']
  const license = pkg.license ?? config?.license

  if (config?.repository)
    lines.push(`Source: https://github.com/${config.repository}`, '')

  if (license)
    lines.push(`License: ${license}`, '')

  return lines.join('\n')
}

/**
 * Build the package.json a library package publishes.
 *
 * `version` is threaded in rather than read here: every package follows the
 * project version by default, so the release bump has to be the one deciding
 * it, and a package that pinned its own `version` in config keeps that.
 */
export function libraryManifest(
  pkg: ResolvedLibraryPackage,
  config: LibraryConfig | undefined,
  version: string,
  sourcesRelativeToProject: string[],
  emittedFiles: readonly string[] = [],
): LibraryManifest {
  const cfg = config ?? {}
  const repository = cfg.repository

  const manifest: LibraryManifest = {
    name: pkg.name,
    type: 'module',
    version: pkg.version ?? version,
    description: pkg.description,
    author: cfg.author,
    contributors: cfg.contributors,
    license: pkg.license ?? cfg.license,
    // The package is generated into a gitignored directory, so its links name the repository itself.
    homepage: repository ? `https://github.com/${repository}#readme` : undefined,
    repository: repository ? { type: 'git', url: `git+https://github.com/${repository}.git` } : undefined,
    bugs: repository ? { url: `https://github.com/${repository}/issues` } : undefined,
    keywords: pkg.keywords.length ? pkg.keywords : undefined,
    // A `web-components` package publishes the single self-registering bundle:
    // its whole point is a script tag that defines the elements. The
    // `components` flavor publishes the tree-shakeable per-component modules.
    exports: {
      '.': {
        types: './dist/index.d.ts',
        import: pkg.kind === 'web-components' ? './dist/bundle.js' : './dist/index.js',
        default: pkg.kind === 'web-components' ? './dist/bundle.js' : './dist/index.js',
      },
      './*': {
        types: './dist/*.d.ts',
        import: './dist/*.js',
        default: './dist/*.js',
      },
    },
    module: pkg.kind === 'web-components' ? 'dist/bundle.js' : 'dist/index.js',
    types: 'dist/index.d.ts',
    files: ['README.md', 'dist'],
    dependencies: Object.keys(pkg.dependencies).length ? pkg.dependencies : undefined,
    peerDependencies: Object.keys(pkg.peerDependencies).length ? pkg.peerDependencies : undefined,
    // Recorded so `buddy libs` can report what a built package contains
    // without re-globbing, and so a stale dist is obvious in review.
    stacks: { kind: pkg.kind, sources: sourcesRelativeToProject },
  }

  if (pkg.private)
    manifest.private = true
  else
    manifest.publishConfig = { access: pkg.access }

  // Component emitters produce individual CSS files and an internal runtime
  // without declarations. A wildcard invented nonexistent runtime types and
  // doubled explicit .js suffixes; advertise only files the build produced.
  if (pkg.kind !== 'functions') {
    delete manifest.exports['./*']
    const files = new Set(emittedFiles)

    for (const file of [...files].sort()) {
      if (file.endsWith('.js') && files.has(`${file.slice(0, -3)}.d.ts`)) {
        const entry = { types: `./dist/${file.slice(0, -3)}.d.ts`, import: `./dist/${file}`, default: `./dist/${file}` }
        manifest.exports[`./${file.slice(0, -3)}`] = entry
        manifest.exports[`./${file}`] = entry
      }
      else if (file.endsWith('.css')) manifest.exports[`./${file}`] = `./dist/${file}`
    }
    // The bundled root uses the declaration barrel but has no bundle.d.ts.
    if (files.has('bundle.js') && files.has('index.d.ts')) {
      const entry = { types: './dist/index.d.ts', import: './dist/bundle.js', default: './dist/bundle.js' }
      manifest.exports['./bundle'] = entry
      manifest.exports['./bundle.js'] = entry
    }

    if (files.has('bundle.css')) manifest.exports['./style.css'] = './dist/bundle.css'
    if (files.has('custom-elements.json')) manifest.exports['./custom-elements.json'] = './dist/custom-elements.json'
  }

  // Assets are data, not modules: `./*` would send `<name>/webkit/manifest.json`
  // to `dist/webkit/manifest.json.js`. A file gets an exact export and a
  // directory a pattern for its contents - never an exact one, which would
  // shadow a module of the same name (`<name>/webkit` → `dist/webkit.js`).
  const assets = pkg.assets ?? []
  const exports = manifest.exports as Record<string, unknown>

  for (const { dest } of assets) {
    if (/\.[^/]+$/.test(dest))
      exports[`./${dest}`] = `./dist/${dest}`
    else
      exports[`./${dest}/*`] = `./dist/${dest}/*`
  }

  if (assets.length)
    manifest.stacks.assets = assets.map(asset => asset.dest)

  return manifest
}

/** Drop `undefined` fields so the written manifest stays diff-clean. */
export function serializeManifest(manifest: LibraryManifest): string {
  return `${JSON.stringify(manifest, (_key, value) => value === undefined ? undefined : value, 2)}\n`
}
