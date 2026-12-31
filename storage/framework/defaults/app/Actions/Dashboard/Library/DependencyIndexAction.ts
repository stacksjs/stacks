import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Action } from '@stacksjs/actions/runtime'
import { dashboardOperationalError } from '../dashboard-response'

interface DependencySnapshot {
  available: boolean
  source: string
  declared: Array<Record<string, unknown>>
  thirdParty: Array<Record<string, unknown>>
  workspace: Array<Record<string, unknown>>
  transitive: Array<Record<string, unknown>>
  stats: Array<{ label: string, value: string }>
  totalCount: number
  transitiveCount: number
  workspaceCount: number
  thirdPartyCount: number
}

let cachedSnapshot: { key: string, value: DependencySnapshot } | null = null

async function dependencySnapshot(): Promise<DependencySnapshot> {
  const projectRoot = process.cwd()
  const lockPath = join(projectRoot, 'bun.lock')

  let lockStat

  try {
    lockStat = await stat(lockPath)
  }
  catch {
    return {
      available: false,
      source: 'bun.lock',
      declared: [],
      thirdParty: [],
      workspace: [],
      transitive: [],
      stats: [],
      totalCount: 0,
      transitiveCount: 0,
      workspaceCount: 0,
      thirdPartyCount: 0,
    }
  }

  const cacheKey = `${lockPath}:${lockStat.mtimeMs}:${lockStat.size}`
  if (cachedSnapshot?.key === cacheKey)
    return cachedSnapshot.value

  const declared: Array<Record<string, unknown>> = []
  const transitive: Array<Record<string, unknown>> = []
  const declaredSet = new Set<string>()
  const lockfile = Bun.JSONC.parse(await readFile(lockPath, 'utf-8')) as {
    workspaces?: Record<string, { name?: string, dependencies?: Record<string, string>, devDependencies?: Record<string, string> }>
    packages?: Record<string, [string, ...unknown[]]>
  }
  const workspaces = lockfile.workspaces || {}
  const workspaceNames = new Set(
    Object.values(workspaces)
      .map(workspace => workspace.name)
      .filter((name): name is string => Boolean(name)),
  )

  for (const wsKey of Object.keys(workspaces)) {
    const ws = workspaces[wsKey]
    if (!ws) continue

    const allDeps = { ...ws.dependencies, ...ws.devDependencies }

    for (const depName of Object.keys(allDeps)) {
      if (declaredSet.has(depName)) continue

      declaredSet.add(depName)
      const version = allDeps[depName]
      const isWorkspace = workspaceNames.has(depName)
      declared.push({ name: depName, version, isWorkspace, isScoped: depName.includes('/') })
    }
  }

  declared.sort((a, b) => String(a.name).localeCompare(String(b.name)))

  const transitiveSet = new Set<string>()

  for (const value of Object.values(lockfile.packages || {})) {
    const resolution = value[0]
    if (resolution.includes('@workspace:')) continue

    const versionSeparator = resolution.startsWith('@')
      ? resolution.indexOf('@', 1)
      : resolution.lastIndexOf('@')
    if (versionSeparator <= 0) continue

    const name = resolution.slice(0, versionSeparator)
    const version = resolution.slice(versionSeparator + 1)
    if (declaredSet.has(name) || transitiveSet.has(name)) continue

    transitiveSet.add(name)
    transitive.push({ name, version, isScoped: name.includes('/') })
  }

  transitive.sort((a, b) => String(a.name).localeCompare(String(b.name)))

  const workspaceCount = declared.filter(p => p.isWorkspace).length
  const thirdPartyCount = declared.length - workspaceCount
  const transitiveCount = transitive.length
  const totalCount = declared.length + transitiveCount

  const thirdParty = declared.filter(p => !p.isWorkspace)
  const workspace = declared.filter(p => p.isWorkspace)

  const stats = [
    { label: 'Declared', value: String(declared.length) },
    { label: 'Third-Party', value: String(thirdPartyCount) },
    { label: 'Workspace', value: String(workspaceCount) },
    { label: 'Transitive', value: String(transitiveCount) },
  ]

  const snapshot: DependencySnapshot = {
    available: true,
    source: 'bun.lock',
    declared,
    thirdParty,
    workspace,
    transitive,
    stats,
    totalCount,
    transitiveCount,
    workspaceCount,
    thirdPartyCount,
  }
  cachedSnapshot = { key: cacheKey, value: snapshot }
  return snapshot
}

export default new Action({
  name: 'DependencyIndexAction',
  description: 'Returns dependency data for the dashboard.',
  method: 'GET',
  apiResponse: true,
  async handle() {
    try {
      return await dependencySnapshot()
    }
    catch (error) {
      return dashboardOperationalError(error, 'Dependency data could not be loaded.', 'DependencyIndexAction')
    }
  },
})
