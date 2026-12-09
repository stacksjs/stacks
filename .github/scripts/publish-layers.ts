/**
 * Publish the framework packages a dependency layer at a time, each layer in
 * parallel.
 *
 * `pantry publish 'storage/framework/core/*'` publishes the 85 packages one
 * after another, and each one waits for npm to show the upload publicly before
 * the next starts: 60 to 130 seconds a package, so a release spent two hours
 * or more in this step (v0.75.233: 51 of 85 out after 90 minutes), and every
 * `buddy upgrade` waited on it.
 *
 * Nothing about that wait needs to be serial. A package only has to wait for
 * the packages it depends on (pantry holds back one whose dependency it cannot
 * read yet, and that check stays). So the packages are grouped into layers by
 * their `dependencies` (17 today): everything in a layer depends only on
 * earlier layers, so a layer publishes all at once, and the next starts when
 * every package in it is out. Peer and optional dependencies don't order
 * anything here, for the same reason they don't for pantry: they form cycles
 * (database and orm name each other) and nothing installs them.
 *
 * Each package still goes through publish-npm.sh, so an upload npm accepted
 * but has not shown yet is verified and resumed exactly as before, per
 * package. A package already on the registry is skipped by pantry, so a rerun
 * after a failure continues where it stopped.
 *
 * Each publish gets its own TMPDIR. pantry before 0.11.100 staged every
 * tarball in one fixed $TMPDIR/pantry-staging and deleted it first, so
 * parallel publishes deleted each other's files: v0.75.235 failed five
 * packages and uploaded @stacksjs/arrays without its dist.
 *
 * Usage: bun .github/scripts/publish-layers.ts <pantry publish arguments...>
 *   PUBLISH_CONCURRENCY  packages published at once within a layer (default 8)
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { dependencyLayers } from '../../storage/framework/core/build/src/dependency-layers'
import { assertNpmLatestMayAdvance } from './npm-publication'
import { publishables } from './promote-latest'

export interface LayeredPackage {
  name: string
  dir: string
  dependencies: string[]
  version?: string
}

/**
 * The packages in publish order: layer 0 depends on none of the others, and
 * each later layer only on earlier ones. Throws on a cycle, which a registry
 * could never satisfy in any order.
 */
export const publishLayers = dependencyLayers

/** Estimate packaged size so the largest packages start npm review first. */
function directorySize(dir: string): number {
  let total = 0
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  }
  catch {
    return 0
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'tests') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) total += directorySize(full)
    else if (entry.isFile()) {
      try { total += statSync(full).size }
      catch {}
    }
  }
  return total
}

function publicationTagFromArgs(args: readonly string[]): string {
  const index = args.indexOf('--tag')
  return index >= 0 && args[index + 1] ? args[index + 1]! : 'latest'
}

/** Run `task` over `items`, at most `limit` at a time, in their order. */
export async function inBatches<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const at = next++
      results[at] = await task(items[at]!)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return results
}

export async function publishOne(
  root: string,
  args: string[],
  pkg: LayeredPackage,
  extraEnv: Record<string, string> = {},
): Promise<{ pkg: LayeredPackage, ok: boolean, seconds: number }> {
  const started = performance.now()
  const scratch = mkdtempSync(join(tmpdir(), 'publish-'))
  const child = Bun.spawn([join(root, '.github/scripts/publish-npm.sh'), ...args, pkg.dir], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...extraEnv, TMPDIR: scratch },
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  rmSync(scratch, { recursive: true, force: true })
  const seconds = Math.round((performance.now() - started) / 1000)
  // Printed whole when it finishes, so parallel packages don't interleave.
  console.log(`::group::${pkg.name} (${code === 0 ? 'ok' : `exit ${code}`}, ${seconds}s)`)
  process.stdout.write(stdout)
  if (stderr) process.stdout.write(stderr)
  console.log('::endgroup::')
  return { pkg, ok: code === 0, seconds }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')
  const concurrency = Math.max(1, Number(process.env.PUBLISH_CONCURRENCY) || 16)
  const noReadback = args.includes('--no-readback')
  const tag = publicationTagFromArgs(args)
  const packages: LayeredPackage[] = []
  for (const found of await publishables(root)) {
    const manifest = await Bun.file(join(root, found.dir, 'package.json')).json()
    packages.push({ name: found.name, dir: found.dir, version: found.version, dependencies: Object.keys(manifest.dependencies ?? {}) })
  }
  // Always validate acyclicity up front even when uploading without layer barriers.
  const layers = publishLayers(packages)

  const extraEnv: Record<string, string> = {}
  if (tag === 'latest') {
    const checkStarted = performance.now()
    await inBatches(packages, 16, async (pkg) => {
      if (pkg.version) await assertNpmLatestMayAdvance({ name: pkg.name, version: pkg.version })
    })
    console.log(`Verified latest tag advancement for ${packages.length} packages in ${Math.round((performance.now() - checkStarted) / 1000)}s`)
    extraEnv.STACKS_LATEST_CHECKED = '1'
  }

  const started = performance.now()
  if (noReadback) {
    // With `--no-readback`, uploads return on HTTP 200 and npm's asynchronous
    // automated review finishes out of order across all packages (confirmed
    // afterwards by `promote-latest.ts`). Upload the largest packages first so
    // their longer review windows start at T=0 instead of after 20 serial layers.
    const prioritized = [...packages]
      .map(pkg => ({ pkg, size: directorySize(join(root, pkg.dir)) + (existsSync(join(root, pkg.dir, 'dist')) ? 1 : 0) }))
      .sort((a, b) => b.size - a.size || a.pkg.name.localeCompare(b.pkg.name))
      .map(entry => entry.pkg)
    console.log(`${packages.length} packages (--no-readback, largest-first), up to ${concurrency} at a time`)
    const results = await inBatches(prioritized, concurrency, pkg => publishOne(root, args, pkg, extraEnv))
    const failed = results.filter(result => !result.ok)
    if (failed.length) {
      for (const result of failed) console.log(`::error::${result.pkg.name} was not published`)
      process.exit(1)
    }
    console.log(`All ${packages.length} packages published in ${Math.round((performance.now() - started) / 1000)}s`)
    return
  }

  console.log(`${packages.length} packages in ${layers.length} layers, up to ${concurrency} at a time`)
  for (const [index, layer] of layers.entries()) {
    const layerStarted = performance.now()
    console.log(`Layer ${index + 1}/${layers.length}: ${layer.map(pkg => pkg.name).join(', ')}`)
    const results = await inBatches(layer, concurrency, pkg => publishOne(root, args, pkg, extraEnv))
    const failed = results.filter(result => !result.ok)
    console.log(`Layer ${index + 1} done in ${Math.round((performance.now() - layerStarted) / 1000)}s`)
    // The next layer depends on this one: nothing after a failure can install.
    if (failed.length) {
      for (const result of failed) console.log(`::error::${result.pkg.name} was not published`)
      process.exit(1)
    }
  }
  console.log(`All ${packages.length} packages published in ${Math.round((performance.now() - started) / 1000)}s`)
}

if (import.meta.main)
  await main()
