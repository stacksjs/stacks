import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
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
  /** Max concurrent package builds within a topological layer (default: 2). */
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
    const allDeps = Array.from(new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]))
    return { name: manifest.name, dir, dependencies: allDeps }
  })
  const layers = dependencyLayers(packages)
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 2))
  const results: WorkspaceBuildResult[] = []
  const failedNames = new Set<string>()

  for (const layer of layers) {
    const layerResults: WorkspaceBuildResult[] = new Array(layer.length)
    let cursor = 0

    const runWorker = async (): Promise<void> => {
      while (cursor < layer.length) {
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
        layerResults[idx] = { name, dir, exitCode: await child.exited, blockedBy: [] }
      }
    }

    const workerCount = Math.min(concurrency, layer.length)
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))

    for (const res of layerResults) {
      results.push(res)
      if (res.exitCode !== 0)
        failedNames.add(res.name)
    }
  }
  return results
}
