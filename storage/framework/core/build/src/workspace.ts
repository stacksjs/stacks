import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { dependencyLayers } from './dependency-layers'

export interface WorkspaceBuildResult {
  name: string
  dir: string
  exitCode: number | null
  blockedBy: string[]
}

/** Public packages with build scripts, including the workspace's own umbrella. */
export function workspaceBuildTargets(root: string): string[] {
  const candidates = [...readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)), root]
  return candidates.filter((dir) => {
    const path = join(dir, 'package.json')
    if (!existsSync(path)) return false
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as { private?: boolean, scripts?: Record<string, string> }
    return !manifest.private && !!manifest.scripts?.build
  })
}

export interface BuildWorkspaceOptions {
  /** Max concurrent package builds within a topological layer (defaults to min(6, max(2, CPUs))). */
  concurrency?: number
}

/** Build the selected workspace packages and retain every unsuccessful result. */
export async function buildWorkspacePackages(
  dirs: readonly string[],
  options: BuildWorkspaceOptions = {},
): Promise<WorkspaceBuildResult[]> {
  if (options.concurrency !== undefined && !Number.isFinite(options.concurrency))
    throw new RangeError('Workspace build concurrency must be finite')

  const packages = dirs.map((dir) => {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      name?: string
      scripts?: Record<string, string>
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    if (!manifest.name || !manifest.scripts?.build) throw new Error(`Not a buildable workspace package: ${dir}`)
    // `dependencies` decides the order and must be acyclic. The others are
    // only preferences: the framework's packages peer on each other exactly
    // where a hard dependency would be a cycle, so they cannot all be honored.
    const orderingHints = Array.from(new Set([
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]))
    return { name: manifest.name, dir, dependencies: Object.keys(manifest.dependencies ?? {}), orderingHints }
  })
  const layers = dependencyLayers(packages)
  const ordered = layers.flat()
  const indexByName = new Map(ordered.map((pkg, index) => [pkg.name, index] as const))
  const layerByName = new Map(layers.flatMap((layer, layerIndex) => layer.map(pkg => [pkg.name, layerIndex] as const)))

  // Build exact prerequisite edges: every hard workspace dependency plus any
  // optional/dev/peer ordering hint that sits in an earlier topological layer (which is
  // guaranteed acyclic by `dependencyLayers`).
  const prereqsByIndex = ordered.map((pkg) => {
    const pkgLayer = layerByName.get(pkg.name)!
    const prereqs = new Set<number>()
    for (const dep of pkg.dependencies) {
      const idx = indexByName.get(dep)
      if (idx !== undefined && dep !== pkg.name) prereqs.add(idx)
    }
    for (const hint of pkg.orderingHints) {
      const idx = indexByName.get(hint)
      if (idx !== undefined && hint !== pkg.name && layerByName.get(hint)! < pkgLayer)
        prereqs.add(idx)
    }
    return [...prereqs]
  })
  const dependentsByIndex: number[][] = Array.from({ length: ordered.length }, () => [])
  const remainingPrereqs = new Int32Array(ordered.length)
  for (let idx = 0; idx < ordered.length; idx++) {
    const prereqs = prereqsByIndex[idx]!
    remainingPrereqs[idx] = prereqs.length
    for (const prereq of prereqs)
      dependentsByIndex[prereq]!.push(idx)
  }

  // Prioritize packages with the deepest downstream dependency chains so
  // critical-path hubs start as early as possible.
  const criticalHeight = new Int32Array(ordered.length)
  for (let idx = ordered.length - 1; idx >= 0; idx--) {
    let maxChild = 0
    for (const depIdx of dependentsByIndex[idx]!) {
      const h = criticalHeight[depIdx]! + 1
      if (h > maxChild) maxChild = h
    }
    criticalHeight[idx] = maxChild
  }

  const envConcurrency = Number(process.env.STACKS_BUILD_CONCURRENCY)
  const defaultConcurrency = Number.isFinite(envConcurrency) && envConcurrency >= 1
    ? envConcurrency
    : Math.min(6, Math.max(2, availableParallelism()))
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? defaultConcurrency))
  const orderedResults: Array<WorkspaceBuildResult | undefined> = new Array(ordered.length)
  const failedNames = new Set<string>()
  const activeChildren = new Set<ReturnType<typeof Bun.spawn>>()
  let aborted = false

  const terminateActiveChildren = () => {
    aborted = true
    for (const child of activeChildren) {
      try {
        child.kill('SIGTERM')
      }
      catch {}
    }
  }

  process.on('SIGINT', terminateActiveChildren)
  process.on('SIGTERM', terminateActiveChildren)

  const ready: number[] = []
  const enqueueReady = (idx: number) => {
    ready.push(idx)
    ready.sort((a, b) => criticalHeight[b]! - criticalHeight[a]! || a - b)
  }
  for (let idx = 0; idx < ordered.length; idx++) {
    if (remainingPrereqs[idx] === 0) enqueueReady(idx)
  }

  let completed = 0
  const waiters: Array<() => void> = []
  const wakeAll = () => {
    while (waiters.length) waiters.pop()!()
  }

  const nextReady = async (): Promise<number | null> => {
    while (true) {
      if (aborted) return null
      if (ready.length > 0) return ready.shift()!
      // Another worker can claim the last ready package before it spawns.
      // Stay available for any successors it unlocks.
      if (completed === ordered.length) return null
      await new Promise<void>(resolve => waiters.push(resolve))
    }
  }

  const markFinished = (idx: number, result: WorkspaceBuildResult) => {
    orderedResults[idx] = result
    if (result.exitCode !== 0) failedNames.add(result.name)
    completed++
    for (const depIdx of dependentsByIndex[idx]!) {
      remainingPrereqs[depIdx] = remainingPrereqs[depIdx]! - 1
      if (remainingPrereqs[depIdx] === 0) enqueueReady(depIdx)
    }
    wakeAll()
  }

  try {
    const runWorker = async (): Promise<void> => {
      while (true) {
        const idx = await nextReady()
        if (idx === null) return
        const { name, dir, dependencies } = ordered[idx]!
        const blockedBy = dependencies.filter(dep => failedNames.has(dep))
        if (blockedBy.length) {
          console.error(`Cannot build ${dir}: dependencies failed: ${blockedBy.join(', ')}`)
          markFinished(idx, { name, dir, exitCode: null, blockedBy })
          continue
        }
        console.log(`Building ${dir}`)
        const child = Bun.spawn([process.execPath, 'run', 'build'], { cwd: dir, stdout: 'inherit', stderr: 'inherit' })
        activeChildren.add(child)
        let exitCode: number
        try {
          exitCode = await child.exited
        }
        finally {
          activeChildren.delete(child)
        }
        markFinished(idx, { name, dir, exitCode, blockedBy: [] })
      }
    }

    const workerCount = Math.min(concurrency, Math.max(1, ordered.length))
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  }
  finally {
    aborted = true
    wakeAll()
    process.off('SIGINT', terminateActiveChildren)
    process.off('SIGTERM', terminateActiveChildren)
    for (const child of activeChildren) {
      try {
        child.kill('SIGKILL')
      }
      catch {}
    }
    activeChildren.clear()
  }
  return orderedResults.filter((res): res is WorkspaceBuildResult => res !== undefined)
}
