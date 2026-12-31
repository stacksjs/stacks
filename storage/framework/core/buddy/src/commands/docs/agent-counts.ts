/**
 * The counts that agent-facing docs state (stacksjs/stacks#2056).
 *
 * `AGENTS.md` and the skills quote numbers - how many models ship, how many
 * components, how many names are auto-imported. Every agent working in this
 * repo reads them, so a wrong number is a false statement acted on rather than
 * a cosmetic error, and every one of them had drifted:
 *
 *   default actions  80+ -> 621    components  150+/250+ -> 399
 *   built-in models  50+ ->  97    composables      90+  -> 153
 *   migrations       96+ -> 220    skills          100+  -> 115
 *
 * One was wrong rather than merely stale: `AGENTS.md` promised "200+
 * composables" available with no import, where the browser manifest declares
 * 83 names. An agent trusting that reaches for a global that does not exist and
 * reads the failure as a bug in the framework.
 *
 * `N+` is the mechanism. It stays technically true while the real number grows
 * past any use, so nothing ever forces a correction - "50+ commands" was true
 * at 315 and useless. Exact numbers rot visibly, which is the point, and this
 * is what makes rotting cheap to fix: `--write` measures the tree and rewrites
 * the sentences.
 *
 * Not every count belongs here. The buddy command reference is generated from
 * the runtime registry and already checked, so `AGENTS.md` and `stacks-buddy`
 * POINT at it rather than restating it - a restatement is a second source of
 * truth with no owner. Pin what moves rarely; defer to the generated artifact
 * when it moves often.
 *
 * Usage: `bun storage/framework/core/buddy/src/commands/docs/agent-counts.ts [--check|--write]`
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { AGENTS_HISTORY_FILE, extendAgentsHistory } from '../../agents-guidance'
import { assertFrameworkRepo } from './framework-repo'

const root = new URL('../../../../../../../', import.meta.url).pathname

function abs(relative: string): string {
  return join(root, relative)
}

/**
 * Paths git ignores, out of the ones given. Repo-relative, as walked.
 *
 * The walk below reads the working tree, so it counts whatever happens to sit
 * on disk - including generated artifacts git was told to ignore.
 * `buddy migrate:regenerate` drops .sql files into database/migrations, and a
 * personal global `*.sql` rule keeps them untracked forever. The docs then get
 * measured against a tree nobody else has: this machine counted 230 migrations
 * where a clean checkout and CI count 229, so `--check` failed here and
 * `--write` would have committed "230" for CI to reject straight back. One bug,
 * failing in both directions, and the release gate blocked on both.
 *
 * The docs say what SHIPS, and git already knows what that is.
 */
function ignoredPaths(paths: string[]): Set<string> {
  if (!paths.length)
    return new Set()

  try {
    const output = execFileSync('git', ['check-ignore', '--stdin'], {
      cwd: root,
      input: paths.join('\n'),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    return new Set(output.split('\n').map(line => line.trim()).filter(Boolean))
  }
  catch {
    // Exit 1 means "none of these are ignored", which is an answer, not a
    // failure. Anything else - no git, or a vendored copy of the framework
    // inside a consumer app that is not a repo at all - leaves the count as the
    // plain disk walk, exactly as it behaved before this filter existed.
    return new Set()
  }
}

/** Every file with `extension` under `dir`, ignoring barrels. Repo-relative. */
function walkFiles(dir: string, extension: string, recursive = true): string[] {
  let entries: string[]

  try {
    entries = readdirSync(abs(dir))
  }
  catch {
    return []
  }

  return entries.flatMap((entry) => {
    const full = join(abs(dir), entry)
    if (statSync(full).isDirectory())
      return recursive ? walkFiles(join(dir, entry), extension) : []
    if (!entry.endsWith(extension) || entry === 'index.ts')
      return []

    return [join(dir, entry)]
  })
}

/** Every file with `extension` under `dir` that git would carry, ignoring barrels. */
export function countFiles(dir: string, extension: string, options: { recursive?: boolean } = {}): number {
  const files = walkFiles(dir, extension, options.recursive ?? true)
  const ignored = ignoredPaths(files)
  return files.filter(file => !ignored.has(file)).length
}

function countSkills(): number {
  const names = new Set<string>()
  const addFrom = (dir: string): void => {
    if (!existsSync(dir))
      return

    for (const entry of readdirSync(dir)) {
      if (existsSync(join(dir, entry, 'SKILL.md')))
        names.add(entry)
    }
  }

  addFrom(abs(SKILLS))

  for (const pkg of readdirSync(abs(CORE))) {
    if (pkg === 'defaults')
      continue

    addFrom(join(abs(CORE), pkg, 'skills'))
  }

  return names.size
}

const SKILLS = 'storage/framework/defaults/ai/skills'
const CORE = 'storage/framework/core'
const AGENTS = 'AGENTS.md'

/**
 * A claim: what it counts, and every sentence that states it.
 *
 * A count with more than one site is the interesting case. `stacks-dashboard`
 * said 250+ components while `AGENTS.md` said 150+ for the same directory -
 * two documents disagreeing about one number, which is how you can tell
 * nothing was checking either. Listing the sites together makes that
 * impossible to reintroduce.
 */
interface Claim {
  what: string
  measure: () => number
  sites: Array<{ file: string, pattern: RegExp }>
}

const CLAIMS: Claim[] = [
  {
    what: 'built-in models',
    measure: () => countFiles('storage/framework/defaults/app/Models', '.ts'),
    sites: [
      { file: AGENTS, pattern: /(\d+) built-in models you can use or override/ },
      { file: AGENTS, pattern: /All (\d+) models \(`User`/ },
      { file: `${CORE}/orm/skills/stacks-orm/SKILL.md`, pattern: /(\d+) models/ },
      { file: `${SKILLS}/stacks-auto-imports/SKILL.md`, pattern: /\((\d+) models\)/ },
      // Both said `60+` while the sentence between them said 102, which is the
      // exact disagreement this file exists to make impossible.
      { file: AGENTS, pattern: /including the (\d+) built-in `Models\/`/ },
      { file: AGENTS, pattern: /\((\d+) built-ins, grouped into/ },
      // `stacks-models` headed its list "All 62 built-in models by category"
      // while listing 46 of 102. The header now says how many the section
      // covers, which is a different number from how many exist - so the site
      // pinned here is the sentence naming the total.
      { file: `${SKILLS}/stacks-models/SKILL.md`, pattern: /holds (\d+), and that/ },
      { file: `${SKILLS}/stacks-models/SKILL.md`, pattern: /the (\d+) built-in framework models/ },
      { file: `${CORE}/orm/skills/stacks-orm/SKILL.md`, pattern: /(\d+) built-in models/ },
    ],
  },
  {
    what: 'commerce models',
    measure: () => countFiles('storage/framework/defaults/app/Models/commerce', '.ts'),
    sites: [
      { file: `${CORE}/commerce/skills/stacks-commerce/SKILL.md`, pattern: /and (\d+) models/ },
    ],
  },
  {
    what: 'components',
    measure: () => countFiles('storage/framework/defaults/resources/components', '.stx'),
    sites: [
      { file: AGENTS, pattern: /widgets \((\d+) components\)/ },
      { file: `${SKILLS}/stacks-dashboard/SKILL.md`, pattern: /(\d+) built-in dashboard components/ },
      // The description was pinned and the opening paragraph was not, so the
      // file said 400 in one sentence and 399 in the next.
      { file: `${SKILLS}/stacks-dashboard/SKILL.md`, pattern: /route views, (\d+) components,/ },
    ],
  },
  {
    what: 'default actions',
    measure: () => readFileSync(abs('storage/framework/auto-imports/actions.ts'), 'utf-8')
      .split('\n').filter(line => /^\s+'/.test(line)).length,
    sites: [
      { file: AGENTS, pattern: /(\d+) default actions/ },
      { file: `${CORE}/actions/skills/stacks-actions/SKILL.md`, pattern: /(\d+) default framework actions/ },
    ],
  },
  {
    what: 'migrations',
    // The migrations that ship are the ones directly in database/migrations.
    // `buddy migrate` on Postgres generates its own set into
    // database/migrations/postgres/, which is untracked and not ignored, so a
    // recursive count read 307 for 256 on any Postgres checkout: the check was
    // always red there, which hid real mismatches (stacksjs/stacks#3346).
    measure: () => countFiles('database/migrations', '.sql', { recursive: false }),
    sites: [
      { file: AGENTS, pattern: /(\d+) migrations ship for/ },
      { file: `${SKILLS}/stacks-migrations/SKILL.md`, pattern: /(\d+) built-in migration files/ },
      { file: `${SKILLS}/stacks-migrations/SKILL.md`, pattern: /(\d+) migration files exist by default/ },
      { file: `${CORE}/database/skills/stacks-database/SKILL.md`, pattern: /\((\d+) migration files/ },
    ],
  },
  /*
   * `browser auto-imports` used to live here, pinning AGENTS.md's "There are
   * **83** of them" to the manifest's size. Same wrong source as the composables
   * claim below: the manifest governs what `tsc` accepts, not what the browser
   * has, and the two overlap by three names (stacksjs/stacks#2585). AGENTS.md
   * no longer quotes a size, and
   * `core/server/tests/agents-md-auto-imports.test.ts` checks its list against
   * the runtime by name.
   */
  // Composable delivery is checked by names and actual compiler/demand output,
  // not a count of use* tokens in the module barrel. The native package catalog
  // owns source-surface freshness without claiming browser runtime equivalence.
  /*
   * `auto-imported composables` used to live here, measuring the `use*` count
   * in `browser-auto-imports.json`. It measured the wrong thing: nothing reads
   * that manifest at build time, so it says what `tsc` accepts and not what the
   * browser has, and only five of its 27 `use*` are in the stx runtime
   * (stacksjs/stacks#2585).
   *
   * The replacement is not a count. `core/composables/tests/
   * skill-runtime-globals.test.ts` generates the runtime and checks the skill's
   * list against the globals it attaches, both directions, which subsumes any
   * number this could have pinned - and needs an async measure, which this
   * checker has no shape for.
   */
  {
    what: 'config files',
    measure: () => countFiles('config', '.ts'),
    sites: [{ file: AGENTS, pattern: /~(\d+) typed config files/ }],
  },
  {
    what: 'skills',
    measure: () => countSkills(),
    sites: [
      { file: `${SKILLS}/stacks-writing-for-agents/SKILL.md`, pattern: /ships (\d+) skills/ },
      { file: `docs/skills.md`, pattern: /The (\d+) agent skills Stacks ships/ },
      { file: `docs/skills.md`, pattern: /ships \*\*(\d+) agent skills\*\*/ },
    ],
  },
]

interface Drift {
  what: string
  file: string
  stated: number | null
  actual: number
}

function inspect(): { drift: Drift[], checked: number } {
  const drift: Drift[] = []
  let checked = 0

  for (const claim of CLAIMS) {
    const actual = claim.measure()

    for (const site of claim.sites) {
      checked++
      const match = readFileSync(abs(site.file), 'utf-8').match(site.pattern)
      // A missing claim is drift too: someone reworded the sentence, and the
      // number left with it. Silence would be the wrong answer.
      const stated = match ? Number(match[1]) : null
      if (stated !== actual)
        drift.push({ what: claim.what, file: site.file, stated, actual })
    }
  }

  return { drift, checked }
}

function write(): number {
  let rewritten = 0

  for (const claim of CLAIMS) {
    const actual = claim.measure()

    for (const site of claim.sites) {
      const source = readFileSync(abs(site.file), 'utf-8')
      const match = source.match(site.pattern)
      if (!match || Number(match[1]) === actual)
        continue

      // Replace only the digits inside the matched sentence, so surrounding
      // wording survives untouched.
      const updated = match[0].replace(String(match[1]), String(actual))
      writeFileSync(abs(site.file), source.replace(match[0], updated), 'utf-8')
      rewritten++
    }
  }

  return rewritten
}

/**
 * The history file with the current `AGENTS.md` and app starter recorded, or
 * null when it has both. `buddy setup:ai` recognizes an unedited copy in an app
 * by it, so a version that ships without being recorded can never be refreshed.
 */
function pendingAgentsHistory(): string | null {
  return extendAgentsHistory(
    readFileSync(abs(join('storage/framework', AGENTS_HISTORY_FILE)), 'utf-8'),
    [AGENTS, 'storage/framework/defaults/ai/AGENTS.md'].map(file => readFileSync(abs(file), 'utf-8')),
  )
}

export async function run(): Promise<void> {
  // This tool writes into the framework repository. See framework-repo.ts:
  // run from an application it would edit another project's files.
  assertFrameworkRepo(root, 'docs:agent-counts')

  if (process.argv.includes('--write')) {
    const rewritten = write()
    const history = pendingAgentsHistory()

    if (history !== null) {
      writeFileSync(abs(join('storage/framework', AGENTS_HISTORY_FILE)), history, 'utf-8')
      console.log('✓ recorded this version of AGENTS.md in its history')
    }

    console.log(rewritten === 0
      ? '✓ agent-facing counts were already current'
      : `✓ updated ${rewritten} count(s); run \`buddy setup:ai\` to refresh the installed copies`)
    return
  }

  const { drift, checked } = inspect()

  if (pendingAgentsHistory() !== null) {
    console.error(`AGENTS.md or the app starter changed and is not in storage/framework/${AGENTS_HISTORY_FILE}. Run ./buddy docs:agent-counts.`)
    if (process.argv.includes('--check'))
      process.exitCode = 1
    if (drift.length === 0)
      return
  }

  if (drift.length === 0) {
    console.log(`✓ agent-facing counts are current (${checked} checked)`)
    return
  }

  console.error(`✗ ${drift.length} of ${checked} agent-facing count(s) no longer match the tree:`)

  for (const entry of drift) {
    console.error(entry.stated === null
      ? `  ${entry.file}: the ${entry.what} claim is gone - reword the check, or restore the sentence`
      : `  ${entry.file}: says ${entry.stated} ${entry.what}, tree has ${entry.actual}`)
  }

  console.error('\nRun `buddy docs:agent-counts` to rewrite them from the tree.')

  if (process.argv.includes('--check'))
    process.exit(1)
}

if (import.meta.main)
  await run()
