import type { Collector } from '../collectors'
import type { ViewSection } from '../types'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const resolved = new Map<string, string | undefined>()
let viewsRoot: string | undefined

export function setViewsRoot(root: string): void {
  viewsRoot = root
  resolved.clear()
}

/**
 * The template a path maps to by the file-routing convention.
 *
 * stx does not say which file it rendered, so this looks for the two files a
 * static path can be: `cars.stx` or `cars/index.stx`. A dynamic route
 * (`cars/[id].stx`) is not guessed at, and the section then names no template.
 */
export function conventionalTemplate(path: string): string | undefined {
  if (resolved.has(path))
    return resolved.get(path)

  const root = viewsRoot ?? join(process.cwd(), 'resources/views')
  const clean = path.replace(/\/+$/, '').replace(/^\/+/, '')
  const candidates = clean ? [`${clean}.stx`, `${clean}/index.stx`] : ['index.stx']
  let found: string | undefined

  if (!clean.split('/').includes('..')) {
    for (const candidate of candidates) {
      if (existsSync(join(root, candidate))) {
        found = `resources/views/${candidate}`
        break
      }
    }
  }

  if (resolved.size > 500)
    resolved.clear()
  resolved.set(path, found)
  return found
}

export const viewsCollector: Collector = {
  name: 'views',
  label: 'Views',
  collect(collection, response) {
    if (collection.process !== 'views')
      return undefined

    return {
      template: conventionalTemplate(collection.url.pathname),
      layout: response.headers.get('x-stx-layout') ?? undefined,
      fragment: response.kind === 'fragment',
      renderMs: collection.elapsed(),
    } satisfies ViewSection
  },
}
