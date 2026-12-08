export interface DependencyPackage {
  name: string
  dependencies: readonly string[]
  /**
   * Packages this one would like to come after, when that is possible.
   *
   * `dependencies` is the contract: a cycle in it is an error, because no order
   * can satisfy it. A hint is honored only while it does not close a cycle, and
   * is dropped otherwise. That is what a workspace's `devDependencies` and
   * `peerDependencies` need: they are how two packages that use each other
   * avoid a hard cycle in the first place (`@stacksjs/events` peers on
   * `@stacksjs/database`, which depends on `@stacksjs/config`, which depends on
   * `@stacksjs/events`), so read as hard edges they make the whole framework
   * unbuildable.
   */
  orderingHints?: readonly string[]
}

/** Stable layers of selected packages, each after its declared dependencies. */
export function dependencyLayers<T extends DependencyPackage>(packages: readonly T[]): T[][] {
  const byName = new Map<string, T>()
  for (const pkg of packages) {
    if (byName.has(pkg.name)) throw new Error(`duplicate package name: ${pkg.name}`)
    byName.set(pkg.name, pkg)
  }
  const sorted = [...packages].sort((a, b) => a.name.localeCompare(b.name))
  const internal = (name: string, deps: readonly string[]): string[] =>
    [...new Set(deps)].filter(dep => dep !== name && byName.has(dep))
  const edges = new Map<string, Set<string>>()
  for (const pkg of packages) edges.set(pkg.name, new Set(internal(pkg.name, pkg.dependencies)))

  // Hard edges are checked on their own first, so a hint can never be what
  // turns a buildable graph into a reported cycle.
  const layered = (): Map<string, number> => {
    const depth = new Map<string, number>()
    const visiting = new Set<string>()
    const depthOf = (name: string, trail: string[]): number => {
      const known = depth.get(name)
      if (known !== undefined) return known
      if (visiting.has(name)) throw new Error(`dependency cycle: ${[...trail, name].join(' -> ')}`)
      visiting.add(name)
      const deps = [...edges.get(name)!]
      const value = deps.length ? 1 + Math.max(...deps.map(dep => depthOf(dep, [...trail, name]))) : 0
      visiting.delete(name)
      depth.set(name, value)
      return value
    }
    for (const pkg of sorted) depthOf(pkg.name, [])
    return depth
  }
  layered()

  const reaches = (from: string, target: string): boolean => {
    const seen = new Set<string>()
    const stack = [from]
    while (stack.length) {
      const name = stack.pop()!
      if (name === target) return true
      if (seen.has(name)) continue
      seen.add(name)
      stack.push(...edges.get(name)!)
    }
    return false
  }
  // In name order, so which of two mutually exclusive hints wins is stable.
  for (const pkg of sorted) {
    for (const hint of internal(pkg.name, pkg.orderingHints ?? []).sort((a, b) => a.localeCompare(b))) {
      if (!reaches(hint, pkg.name)) edges.get(pkg.name)!.add(hint)
    }
  }

  const depth = layered()
  const layers: T[][] = []
  for (const pkg of sorted) (layers[depth.get(pkg.name)!] ||= []).push(pkg)
  return layers.filter(Boolean)
}
