import { createHash, randomUUID } from 'node:crypto'

export interface SbomPackageInput {
  name: string
  version: string
  license?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

export interface CycloneDxComponent {
  type: 'library'
  name: string
  version: string
  purl: string
  scope: 'required' | 'optional'
}

export interface CycloneDxSbom {
  bomFormat: 'CycloneDX'
  specVersion: '1.5'
  serialNumber: string
  version: 1
  metadata: {
    timestamp: string
    component: {
      type: 'application'
      name: string
      version: string
      licenses?: Array<{ license: { id: string } }>
    }
  }
  components: CycloneDxComponent[]
  digestSha256: string
}

function cleanSemver(raw: string): string {
  return raw.trim().replace(/^[\^~>=<=\s]+/, '') || '0.0.0'
}

function toNpmPurl(name: string, version: string): string {
  const encodedName = name.startsWith('@') ? name.replace('@', '%40') : name
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`
}

export function buildCycloneDxSbom(pkg: SbomPackageInput, options: { includeDev?: boolean, nowMs?: number } = {}): CycloneDxSbom {
  const components: CycloneDxComponent[] = []
  const seen = new Set<string>()

  const addDeps = (deps: Record<string, string> | undefined, scope: 'required' | 'optional') => {
    if (!deps) return

    for (const [name, rawVer] of Object.entries(deps).sort(([a], [b]) => a.localeCompare(b))) {
      if (seen.has(name)) continue

      seen.add(name)
      const version = cleanSemver(rawVer)
      components.push({
        type: 'library',
        name,
        version,
        purl: toNpmPurl(name, version),
        scope,
      })
    }
  }

  addDeps(pkg.dependencies, 'required')
  if (options.includeDev) addDeps(pkg.devDependencies, 'optional')

  const base = {
    bomFormat: 'CycloneDX' as const,
    specVersion: '1.5' as const,
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1 as const,
    metadata: {
      timestamp: new Date(options.nowMs ?? Date.now()).toISOString(),
      component: {
        type: 'application' as const,
        name: pkg.name,
        version: pkg.version,
        ...(pkg.license ? { licenses: [{ license: { id: pkg.license } }] } : {}),
      },
    },
    components,
  }

  const digestSha256 = createHash('sha256').update(JSON.stringify(base.components)).digest('hex')
  return { ...base, digestSha256 }
}
