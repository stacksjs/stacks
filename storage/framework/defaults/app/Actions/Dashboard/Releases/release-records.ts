export interface ReleaseRecord {
  id: number | string
  version: string
  type: string
  status: string
  notes: string
  downloads: number
  author: string
  createdAt: string
}

export interface ReleaseSummary {
  total: number
  published: number
  downloads: number
  latestVersion: string | null
}

function value(record: unknown, key: string): unknown {
  if (!record || typeof record !== 'object')
    return undefined
  if ('get' in record && typeof (record as { get?: unknown }).get === 'function')
    return (record as { get: (k: string) => unknown }).get(key)

  return (record as Record<string, unknown>)[key]
}

function text(input: unknown): string {
  if (input === null || input === undefined)
    return ''

  return String(input)
}

function count(input: unknown): number {
  if (typeof input !== 'number' && !(typeof input === 'string' && /^\d+$/.test(input.trim())))
    return 0

  const parsed = Number(input)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

export function normalizeReleaseRecord(record: unknown): ReleaseRecord {
  return {
    id: text(value(record, 'id') ?? value(record, 'uuid')),
    version: text(value(record, 'version')).trim() || 'Unversioned',
    type: text(value(record, 'type')).trim() || 'unknown',
    status: text(value(record, 'status')).trim().toLowerCase() || 'unknown',
    notes: text(value(record, 'notes')),
    downloads: count(value(record, 'downloads')),
    author: text(value(record, 'author')),
    createdAt: text(value(record, 'created_at') ?? value(record, 'createdAt')),
  }
}

export function summarizeReleases(releases: ReleaseRecord[]): ReleaseSummary {
  return {
    total: releases.length,
    published: releases.filter(release => release.status.toLowerCase() === 'published').length,
    downloads: releases.reduce((total, release) => total + release.downloads, 0),
    latestVersion: releases[0]?.version ?? null,
  }
}
