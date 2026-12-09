/**
 * The core packages' tests, split across CI jobs.
 *
 * Measured durations from CI run 48333926890 showed heavy imbalance across the
 * original 7 shards (`test (buddy)` took 22.5 min while `auth-1..4` took 2-3
 * min of tests each). Rebalancing splits auth 2 ways (~4.5m each), buddy 2 ways
 * (~3.4m each), and the remaining core packages 3 ways (~4.4m each).
 *
 * `core/audio` and `core/docs` are the only core suites that invoke ffmpeg.
 * Pinning both onto `core-3` lets every other shard skip installing ffmpeg
 * (and its ~1.5 GB LLVM/Mesa/X11 dependency closure).
 *
 * What each package runs is unchanged from the single-job loop:
 *
 *  - one `bun test ./storage/framework/core/<pkg>/tests` per package (one
 *    over the whole tree segfaults bun; the leading `./` makes it a path);
 *  - router in two halves (`--shard=1/2`, `2/2`): past ~20 concurrent files
 *    its suite times out on the runner;
 *  - commerce and cms `src/tests`, and the testing package's component-dom
 *    fixture, from their own directory, where their bunfig preload applies.
 *
 * Usage: bun .github/scripts/core-tests.ts <shard>    run one shard
 *        bun .github/scripts/core-tests.ts --list     print the assignment
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

export interface TestUnit {
  /** The group name in the log, `core/<pkg>` as before. */
  label: string
  /** `bun test` arguments. */
  args: string[]
  /** Run from here (repo-relative); the repo root when absent. */
  cwd?: string
  /** For the split, seconds. */
  weight: number
}

/** Measured seconds per unit (CI 48333926890); anything unlisted counts as 2. */
export const WEIGHTS: Record<string, number> = {
  'core/actions': 158, 'core/database': 79, 'core/queue': 79, 'core/testing': 38, 'core/docs': 31,
  'core/scheduler': 31, 'core/newsletter': 29, 'core/forms': 20, 'core/orm': 20, 'core/cache': 19,
  'core/commerce': 16, 'core/router (shard 1/2)': 15, 'core/router (shard 2/2)': 15, 'core/ai': 14,
  'core/api': 14, 'core/server': 14, 'core/utils': 14, 'core/arrays': 11, 'core/composables': 11,
  'core/storage': 11, 'core/security': 10, 'core/cli': 9, 'core/config': 9, 'core/realtime': 8,
  'core/desktop': 7, 'core/audio': 6, 'core/commerce (src/tests)': 6, 'core/chat': 5, 'core/cloud': 4,
  'core/malware': 4, 'core/notifications': 4, 'core/cms': 3,
}

/** auth's test files run across 2 shards (~3.5m each vs ~7.2m on a single runner). */
export const AUTH_SHARDS = 2
/** buddy's test files run in this many jobs. */
export const BUDDY_SHARDS = 2
/** Non-media core packages share this many DB-equipped jobs. */
export const CORE_SHARDS = 3
/**
 * Dedicated ffmpeg/zsh-only shard with zero database services. Keeps the ~1.5 GB
 * ffmpeg closure off every DB shard and cuts core-media's cache in half.
 */
export const FFMPEG_SHARD = 'core-media'
export const FFMPEG_PACKAGES = new Set(['core/audio', 'core/docs'])

const CORE = 'storage/framework/core'

/** Every unit the single-job loop ran, in its order. */
export function coreTestUnits(root: string): TestUnit[] {
  const units: TestUnit[] = []
  const unit = (label: string, args: string[], cwd?: string): TestUnit => ({ label, args, cwd, weight: WEIGHTS[label] ?? 2 })
  for (const pkg of readdirSync(join(root, CORE)).sort()) {
    if (!existsSync(join(root, CORE, pkg, 'tests'))) continue
    const dir = `./${CORE}/${pkg}/tests`
    if (pkg === 'router') {
      for (const shard of ['1/2', '2/2'])
        units.push(unit(`core/${pkg} (shard ${shard})`, [dir, `--shard=${shard}`]))
      continue
    }
    units.push(unit(`core/${pkg}`, [dir]))
  }
  units.push(unit('core/commerce (src/tests)', ['./src/tests'], `${CORE}/commerce`))
  units.push(unit('core/cms (src/tests)', ['./src/tests'], `${CORE}/cms`))
  units.push(unit('core/testing (component-dom fixture)', ['./tests'], `${CORE}/testing/fixtures/component-dom`))
  return units
}

/** The core shard names CI's matrix lists, in order. */
export function shardNames(): string[] {
  return [
    ...Array.from({ length: AUTH_SHARDS }, (_, i) => `auth-${i + 1}`),
    ...Array.from({ length: BUDDY_SHARDS }, (_, i) => `buddy-${i + 1}`),
    ...Array.from({ length: CORE_SHARDS }, (_, i) => `core-${i + 1}`),
    FFMPEG_SHARD,
  ]
}

/**
 * Which units each shard runs. auth and buddy by file across their shards,
 * ffmpeg-using units pinned to `FFMPEG_SHARD` (which installs no DB services),
 * and the rest by weight onto the lightest DB-equipped core shard (heaviest
 * first, ties to the earlier shard, so the split is deterministic on every run).
 */
export function assignShards(units: readonly TestUnit[]): Record<string, TestUnit[]> {
  const shards: Record<string, TestUnit[]> = Object.fromEntries(shardNames().map(name => [name, []]))
  const core = Array.from({ length: CORE_SHARDS }, (_, i) => `core-${i + 1}`)
  const load = Object.fromEntries(core.map(name => [name, 0])) as Record<string, number>
  for (const item of units) {
    if (item.label === 'core/auth') {
      for (let i = 1; i <= AUTH_SHARDS; i++)
        shards[`auth-${i}`]!.push({ ...item, label: `core/auth (shard ${i}/${AUTH_SHARDS})`, args: [...item.args, `--shard=${i}/${AUTH_SHARDS}`] })
    }
    else if (item.label === 'core/buddy') {
      for (let i = 1; i <= BUDDY_SHARDS; i++)
        shards[`buddy-${i}`]!.push({ ...item, label: `core/buddy (shard ${i}/${BUDDY_SHARDS})`, args: [...item.args, `--shard=${i}/${BUDDY_SHARDS}`] })
    }
    else if (FFMPEG_PACKAGES.has(item.label)) {
      shards[FFMPEG_SHARD]!.push(item)
    }
  }
  const rest = units.filter(item => item.label !== 'core/auth' && item.label !== 'core/buddy' && !FFMPEG_PACKAGES.has(item.label))
  for (const item of [...rest].sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label))) {
    const lightest = core.reduce((best, name) => (load[name]! < load[best]! ? name : best), core[0]!)
    shards[lightest]!.push(item)
    load[lightest]! += item.weight
  }
  // In the loop's own order within a shard, so the log reads the same.
  const order = new Map(units.map((item, index) => [item.label, index]))
  for (const name of [...core, FFMPEG_SHARD])
    shards[name]!.sort((a, b) => order.get(a.label)! - order.get(b.label)!)
  return shards
}

async function run(root: string, shard: string): Promise<void> {
  const shards = assignShards(coreTestUnits(root))
  const units = shards[shard]
  if (!units) throw new Error(`Unknown shard ${shard}: expected one of ${Object.keys(shards).join(', ')}`)
  const failed: string[] = []
  for (const item of units) {
    console.log(`::group::${item.label}`)
    const child = Bun.spawn([process.execPath, 'test', ...item.args], { cwd: join(root, item.cwd ?? ''), stdout: 'inherit', stderr: 'inherit', env: process.env })
    if (await child.exited !== 0) failed.push(item.label)
    console.log('::endgroup::')
  }
  if (failed.length) {
    console.log(`Failing core packages: ${failed.join(', ')}`)
    process.exit(1)
  }
}

if (import.meta.main) {
  const root = new URL('../../', import.meta.url).pathname.replace(/\/$/, '')
  const shard = process.argv[2]
  if (!shard || shard === '--list') {
    const shards = assignShards(coreTestUnits(root))
    for (const [name, units] of Object.entries(shards))
      console.log(`${name} (${units.reduce((sum, item) => sum + item.weight, 0)}s): ${units.map(item => item.label).join(', ')}`)
  }
  else {
    await run(root, shard)
  }
}
