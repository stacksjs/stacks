import { access, readFile, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { frameworkDefaultsRoot } from '@stacksjs/path'

const ACTION_SOURCES_CACHE_TTL_MS = 5_000
const actionSourcesCache = new Map<string, { expiresAt: number, items: SourceInventoryItem[] }>()

export interface SourceInventoryItem {
  name: string
  description: string
  path: string
  origin: 'Application' | 'Framework'
  modifiedAt: string
  method?: string
  aliases?: string[]
  options?: string[]
}
interface SourceRoot {
  directory: string
  origin: SourceInventoryItem['origin']
}

function quotedArgument(source: string, pattern: RegExp, fallback = ''): string {
  return source.match(pattern)?.[1]?.trim() || fallback
}

export function parseActionSource(
  source: string,
  path: string,
  origin: SourceInventoryItem['origin'],
  modifiedAt = '',
): SourceInventoryItem | null {
  const actionStart = source.search(/\bnew\s+Action\s*\(/)
  if (actionStart < 0)
    return null

  const actionSource = source.slice(actionStart)
  const fallbackName = basename(path).replace(/\.[^.]+$/, '')
  return {
    name: quotedArgument(actionSource, /\bname\s*:\s*['"`]([^'"`]+)['"`]/, fallbackName),
    description: quotedArgument(actionSource, /\bdescription\s*:\s*['"`]([^'"`]+)['"`]/, 'No description provided.'),
    method: quotedArgument(actionSource, /\bmethod\s*:\s*['"`]([^'"`]+)['"`]/, 'ANY').toUpperCase(),
    path,
    origin,
    modifiedAt,
  }
}

export function parseCommandSource(
  source: string,
  path: string,
  registeredSignature: string,
  aliases: string[] = [],
  modifiedAt = '',
): SourceInventoryItem {
  const command = source.match(/\.command\(\s*['"`]([^'"`]+)['"`]\s*(?:,\s*['"`]([^'"`]+)['"`])?/)
  const sourceAliases = [...source.matchAll(/\.alias\(\s*['"`]([^'"`]+)['"`]\s*\)/g)]
    .map(match => match[1])
    .filter((alias): alias is string => alias !== undefined)
  const options = [...source.matchAll(/\.option\(\s*['"`]([^'"`]+)['"`]/g)]
    .map(match => match[1])
    .filter((option): option is string => option !== undefined)

  return {
    name: command?.[1] || registeredSignature,
    description: command?.[2] || 'No description provided.',
    aliases: [...new Set([...aliases, ...sourceAliases])],
    options: [...new Set(options)],
    path,
    origin: 'Application',
    modifiedAt,
  }
}

export async function discoverActionSources(projectRoot: string): Promise<SourceInventoryItem[]> {
  const now = Date.now()
  const cached = actionSourcesCache.get(projectRoot)
  if (cached && cached.expiresAt > now)
    return cached.items

  const roots: SourceRoot[] = [
    {
      directory: join(frameworkDefaultsRoot(projectRoot), 'app/Actions'),
      origin: 'Framework',
    },
    {
      directory: join(projectRoot, 'app/Actions'),
      origin: 'Application',
    },
  ]
  const actions = new Map<string, SourceInventoryItem>()

  for (const root of roots) {
    try {
      await access(root.directory)
    }
    catch {
      continue
    }

    const files: string[] = []
    const glob = new Bun.Glob('**/*.ts')

    for await (const file of glob.scan({ cwd: root.directory, absolute: true, onlyFiles: true })) {
      const sourcePath = relative(root.directory, file)
      if (sourcePath.endsWith('.test.ts') || basename(sourcePath).startsWith('_'))
        continue

      files.push(file)
    }

    const batchSize = 24

    for (let i = 0; i < files.length; i += batchSize) {
      const slice = files.slice(i, i + batchSize)
      const parsed = await Promise.all(slice.map(async (file) => {
        try {
          const [source, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
          return {
            sourcePath: relative(root.directory, file),
            item: parseActionSource(source, relative(projectRoot, file), root.origin, info.mtime.toISOString()),
          }
        }
        catch {
          return null
        }
      }))

      for (const entry of parsed) {
        if (entry?.item)
          actions.set(entry.sourcePath, entry.item)
      }
    }
  }

  const items = [...actions.values()].sort((left, right) => {
    if (left.origin !== right.origin)
      return left.origin === 'Application' ? -1 : 1

    return left.name.localeCompare(right.name)
  })

  actionSourcesCache.set(projectRoot, { expiresAt: Date.now() + ACTION_SOURCES_CACHE_TTL_MS, items })
  return items
}
