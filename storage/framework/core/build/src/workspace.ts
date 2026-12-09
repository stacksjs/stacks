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
  const packages = dirs.map((dir) => {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      name?: string
      scripts?: Record<string, string>
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    if (!manifest.name || !manifest.scripts?.build) throw new Error(`Not a buildable workspace package: ${dir}`)
    // `dependencies` decides the order and must be acyclic. The other two are
    // only preferences: the framework's packages peer on each other exactly
    // where a hard dependency would be a cycle, so they cannot all be honored.
    const orderingHints = Array.from(new Set([
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]))
    return { name: manifest.name, dir, dependencies: Object.keys(manifest.dependencies ?? {}), orderingHints }
  })
  const layers = dependencyLayers(packages)
  const envConcurrency = Number(process.env.STACKS_BUILD_CONCURRENCY)
  const defaultConcurrency = Number.isFinite(envConcurrency) && envConcurrency >= 1
    ? envConcurrency
    : Math.min(6, Math.max(2, availableParallelism()))
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? defaultConcurrency))
  const results: WorkspaceBuildResult[] = []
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

  try {
    for (const layer of layers) {
      if (aborted)
        break
      const layerResults: WorkspaceBuildResult[] = new Array(layer.length)
      let cursor = 0

      const runWorker = async (): Promise<void> => {
        while (!aborted && cursor < layer.length) {
          const idx = cursor++
          const { name, dir, dependencies } = layer[idx]!
          const blockedBy = dependencies.filter(dep => failedNames.has(dep))
          if (blockedBy.length) {
            console.error(`Cannot build ${dir}: dependencies failed: ${blockedBy.join(', ')}`)
            layerResults[idx] = { name, dir, exitCode: null, blockedBy }
            continue
          }
          console.log(`Building ${dir}`)
          const child = Bun.spawn([process.execPath, 'run', 'build'], { cwd: dir, stdout: 'inherit', stderr: 'inherit' })
          activeChildren.add(child)
          try {
            layerResults[idx] = { name, dir, exitCode: await child.exited, blockedBy: [] }
          }
          finally {
            activeChildren.delete(child)
          }
        }
      }

      const workerCount = Math.min(concurrency, layer.length)
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()))

      for (const res of layerResults) {
        if (!res)
          continue
        results.push(res)
        if (res.exitCode !== 0)
          failedNames.add(res.name)
      }
    }
  }
  finally {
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
  return results
}
