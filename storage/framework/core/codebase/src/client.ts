import type { Dirent } from 'node:fs'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import process from 'node:process'

export interface CodebasePackageInfo {
  name: string
  version?: string
  path: string
  hasBuildScript: boolean
}

export interface CodebaseFileEntry {
  name: string
  path: string
  extension: string
  lines: number
  bytes: number
}

export interface CodebaseExtensionStats {
  files: number
  lines: number
  bytes: number
}

export interface CodebaseSummary {
  rootDir: string
  packages: CodebasePackageInfo[]
  models: CodebaseFileEntry[]
  routes: CodebaseFileEntry[]
  actions: CodebaseFileEntry[]
  jobs: CodebaseFileEntry[]
  events: CodebaseFileEntry[]
  listeners: CodebaseFileEntry[]
  tests: CodebaseFileEntry[]
  totals: {
    files: number
    lines: number
    bytes: number
    byExtension: Record<string, CodebaseExtensionStats>
  }
}

export interface InspectCodebaseOptions {
  /** Directory names to skip when scanning (defaults to common build/vendor dirs). */
  ignoreDirs?: readonly string[]
  /** File extensions included in LOC/file totals. */
  sourceExtensions?: readonly string[]
}

const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.cache',
  '.turbo',
  '.next',
  '.nuxt',
  'coverage',
  'pantry',
  'tmp',
])

const DEFAULT_SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.stx',
  '.vue',
  '.css',
  '.sql',
  '.json',
  '.md',
])

function countFileLines(filePath: string): { lines: number, bytes: number } {
  try {
    const content = readFileSync(filePath)
    let lines = 0

    for (let i = 0; i < content.length; i++) {
      if (content[i] === 10 || (content[i] === 13 && content[i + 1] !== 10))
        lines++
    }

    if (content.length && content.at(-1) !== 10 && content.at(-1) !== 13)
      lines++
    return { lines, bytes: content.length }
  }
  catch {
    return { lines: 0, bytes: 0 }
  }
}

// Check each component of fixed discovery roots too. A linked parent such
// as app/ would otherwise bypass the directory walk's link handling.
function projectDirectory(root: string, path: string, ignoreDirs: Set<string>): boolean {
  let current = root

  try {
    for (const name of path.split('/')) {
      current = join(current, name)
      if (ignoreDirs.has(name) || !lstatSync(current).isDirectory())
        return false
    }

    return true
  }
  catch {
    return false
  }
}

function walkFiles(
  dir: string,
  ignoreDirs: Set<string>,
  predicate: (filePath: string, name: string) => boolean,
): string[] {
  const results: string[] = []
  const stack: string[] = [dir]

  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: Dirent[]

    try {
      entries = readdirSync(current, { withFileTypes: true })
    }
    catch {
      continue
    }

    for (const entry of entries) {
      const name = entry.name
      const full = join(current, name)
      if (entry.isDirectory() && !ignoreDirs.has(name))
        stack.push(full)
      else if (entry.isFile() && predicate(full, name))
        results.push(full)
    }
  }

  return results.sort()
}

function collectCategoryEntries(
  rootDir: string,
  dirs: readonly string[],
  ignoreDirs: Set<string>,
  predicate: (filePath: string, name: string) => boolean = (_p, name) =>
    (name.endsWith('.ts') || name.endsWith('.js')) && !name.startsWith('.') && name !== 'index.ts' && name !== 'index.js',
): CodebaseFileEntry[] {
  const seen = new Set<string>()
  const entries: CodebaseFileEntry[] = []

  for (const relDir of dirs) {
    if (!projectDirectory(rootDir, relDir, ignoreDirs))
      continue

    const absDir = join(rootDir, relDir)

    for (const filePath of walkFiles(absDir, ignoreDirs, predicate)) {
      if (seen.has(filePath))
        continue

      seen.add(filePath)
      const ext = extname(filePath)
      const { lines, bytes } = countFileLines(filePath)
      entries.push({
        name: basename(filePath, ext),
        path: relative(rootDir, filePath),
        extension: ext,
        lines,
        bytes,
      })
    }
  }

  return entries.sort((a, b) => a.path.localeCompare(b.path))
}

function discoverPackages(rootDir: string, ignoreDirs: Set<string>): CodebasePackageInfo[] {
  const packageRoots = [
    'storage/framework/core',
    'packages',
  ]
  const found: CodebasePackageInfo[] = []

  for (const path of packageRoots) {
    if (!projectDirectory(rootDir, path, ignoreDirs))
      continue

    const parent = join(rootDir, path)
    let children: string[]

    try {
      children = readdirSync(parent)
    }
    catch {
      continue
    }

    for (const child of children) {
      const pkgDir = join(parent, child)
      const pkgJsonPath = join(pkgDir, 'package.json')
      if (!projectDirectory(parent, child, ignoreDirs))
        continue

      try {
        if (!lstatSync(pkgJsonPath).isFile())
          continue

        const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
          name?: unknown
          version?: unknown
          scripts?: Record<string, unknown>
        } | null
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          continue

        found.push({
          name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : child,
          ...(typeof parsed.version === 'string' && parsed.version.trim() ? { version: parsed.version.trim() } : {}),
          path: relative(rootDir, pkgDir),
          hasBuildScript: typeof parsed.scripts?.build === 'string' && parsed.scripts.build.trim().length > 0,
        })
      }
      catch {
        // Skip malformed package.json files
      }
    }
  }

  return found.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Inspect a Stacks project (or any TypeScript repository) and return a typed
 * inventory of packages, models, routes, actions, jobs, events, listeners,
 * tests, and file/LOC statistics.
 */
export function inspectCodebase(
  rootDir: string = process.cwd(),
  options: InspectCodebaseOptions = {},
): CodebaseSummary {
  const resolvedRoot = resolve(rootDir)
  const ignoreDirs = options.ignoreDirs
    ? new Set(options.ignoreDirs)
    : DEFAULT_IGNORE_DIRS
  const sourceExtensions = options.sourceExtensions
    ? new Set(options.sourceExtensions)
    : DEFAULT_SOURCE_EXTENSIONS

  const packages = discoverPackages(resolvedRoot, ignoreDirs)
  const models = collectCategoryEntries(resolvedRoot, ['app/Models'], ignoreDirs)
  const routes = collectCategoryEntries(resolvedRoot, ['routes'], ignoreDirs, (_p, name) =>
    (name.endsWith('.ts') || name.endsWith('.js')) && !name.startsWith('.'))
  const actions = collectCategoryEntries(resolvedRoot, ['app/Actions'], ignoreDirs)
  const jobs = collectCategoryEntries(resolvedRoot, ['app/Jobs'], ignoreDirs)
  const events = collectCategoryEntries(resolvedRoot, ['app/Events'], ignoreDirs)
  const listeners = collectCategoryEntries(resolvedRoot, ['app/Listeners'], ignoreDirs)
  const tests = collectCategoryEntries(resolvedRoot, ['tests'], ignoreDirs, (_p, name) =>
    /\.(test|spec)\.(ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(name))

  const allSourceFiles = walkFiles(resolvedRoot, ignoreDirs, (_p, name) => sourceExtensions.has(extname(name)))
  const byExtension: Record<string, CodebaseExtensionStats> = {}
  let totalFiles = 0
  let totalLines = 0
  let totalBytes = 0

  for (const filePath of allSourceFiles) {
    const ext = extname(filePath) || 'other'
    const { lines, bytes } = countFileLines(filePath)
    totalFiles++
    totalLines += lines
    totalBytes += bytes
    const bucket = Object.hasOwn(byExtension, ext) ? byExtension[ext]! : { files: 0, lines: 0, bytes: 0 }
    bucket.files++
    bucket.lines += lines
    bucket.bytes += bytes
    byExtension[ext] = bucket
  }

  return {
    rootDir: resolvedRoot,
    packages,
    models,
    routes,
    actions,
    jobs,
    events,
    listeners,
    tests,
    totals: {
      files: totalFiles,
      lines: totalLines,
      bytes: totalBytes,
      byExtension,
    },
  }
}

/**
 * Typed client for inspecting a Stacks project codebase.
 */
export class CodebaseClient {
  public readonly rootDir: string
  private readonly options: InspectCodebaseOptions

  constructor(rootDir: string = process.cwd(), options: InspectCodebaseOptions = {}) {
    this.rootDir = resolve(rootDir)
    this.options = options
  }

  inspect(): CodebaseSummary {
    return inspectCodebase(this.rootDir, this.options)
  }

  getSummary(): CodebaseSummary {
    return this.inspect()
  }

  listPackages(): CodebasePackageInfo[] {
    return this.inspect().packages
  }

  listModels(): CodebaseFileEntry[] {
    return this.inspect().models
  }

  listRoutes(): CodebaseFileEntry[] {
    return this.inspect().routes
  }

  listActions(): CodebaseFileEntry[] {
    return this.inspect().actions
  }

  listJobs(): CodebaseFileEntry[] {
    return this.inspect().jobs
  }

  listTests(): CodebaseFileEntry[] {
    return this.inspect().tests
  }

  countLines(): { files: number, lines: number, bytes: number, byExtension: Record<string, CodebaseExtensionStats> } {
    return this.inspect().totals
  }
}

export function createCodebaseClient(rootDir?: string, options?: InspectCodebaseOptions): CodebaseClient {
  return new CodebaseClient(rootDir, options)
}

export const client: CodebaseClient = new CodebaseClient()

export default client
