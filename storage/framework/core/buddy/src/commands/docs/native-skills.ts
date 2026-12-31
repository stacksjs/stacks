import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import process from 'node:process'
import { capabilityRegistry } from '@stacksjs/config/capabilities'
import { FEATURE_NAMES } from '@stacksjs/features/names'
import { assertFrameworkRepo } from './framework-repo'

const root = new URL('../../../../../../../', import.meta.url).pathname
const core = 'storage/framework/core'
const destination = 'storage/framework/defaults/ai/skills/stacks-native'

const PACKAGE_SKILLS: Record<string, string> = {
  'calendar-api': 'stacks-calendar',
  defaults: 'stacks-build',
}

interface PackageEntry {
  name: string
  directory: string
  skill: string
  skillPath: string
  entry: string
  exports: string[]
  dependencies: string[]
  tests: string[]
}

function resolveCanonicalSkillPath(projectRoot: string, directory: string, skill: string): string | null {
  const packageSkill = join(directory, 'skills', skill, 'SKILL.md')
  if (existsSync(join(projectRoot, packageSkill)))
    return packageSkill

  const defaultSkill = join('storage/framework/defaults/ai/skills', skill, 'SKILL.md')
  if (existsSync(join(projectRoot, defaultSkill)))
    return defaultSkill

  // Fallback for packages mapped to another core package's skill
  const coreDir = join(projectRoot, core)

  if (existsSync(coreDir)) {
    for (const slug of readdirSync(coreDir).sort()) {
      const candidate = join(core, slug, 'skills', skill, 'SKILL.md')
      if (existsSync(join(projectRoot, candidate)))
        return candidate
    }
  }

  return null
}

function localSource(projectRoot: string, entry: string, specifier: string): string {
  const path = join(dirname(entry), specifier)
  const stem = path.replace(/\.js$/, '')
  const candidates = [path, `${stem}.ts`, `${stem}.tsx`, join(path, 'index.ts')]
  const resolved = candidates.find(candidate => existsSync(join(projectRoot, candidate)) && statSync(join(projectRoot, candidate)).isFile())
  if (!resolved)
    throw new Error(`Native catalog cannot resolve ${specifier} from ${entry}`)

  return resolved
}

export function nativePackageCatalog(projectRoot: string = root): PackageEntry[] {
  const scanner = new Bun.Transpiler({ loader: 'ts' })
  return readdirSync(join(projectRoot, core)).filter(slug => existsSync(join(projectRoot, core, slug, 'package.json')))
    .sort().map((slug) => {
      const directory = join(core, slug)
      const manifest = JSON.parse(readFileSync(join(projectRoot, directory, 'package.json'), 'utf8'))
      const skill = PACKAGE_SKILLS[slug] ?? `stacks-${slug}`
      const skillPath = resolveCanonicalSkillPath(projectRoot, directory, skill)
      if (!skillPath)
        throw new Error(`Native package ${manifest.name} needs a skill or an explicit package-to-skill mapping`)

      const source = join(directory, 'src/index.ts')
      const entry = existsSync(join(projectRoot, source)) ? source : join(directory, 'package.json')
      const scan = entry.endsWith('.ts') ? scanner.scan(readFileSync(join(projectRoot, entry), 'utf8')) : undefined
      const tests = existsSync(join(projectRoot, directory, 'tests'))
        ? [...new Bun.Glob('**/*.{test,spec}.{ts,tsx,js}').scanSync({ cwd: join(projectRoot, directory, 'tests'), onlyFiles: true })].sort()
          .map(file => join(directory, 'tests', file))
        : []

      return {
        name: manifest.name,
        directory,
        skill,
        skillPath,
        entry,
        exports: scan?.exports.sort() ?? [],
        dependencies: [...new Set(scan?.imports.map(item => item.path).filter(path => path.startsWith('.')) ?? [])]
          .map(path => localSource(projectRoot, entry, path)).sort(),
        tests,
      }
    })
}

function sourceLink(path: string, label = path): string {
  return `[${label}](https://github.com/stacksjs/stacks/blob/main/${path})`
}

/** Longest catalog line. A search returns whole lines, so this bounds what one hit costs. */
export const CATALOG_LINE_LIMIT = 160

/**
 * Comma-separated `names` over as many lines as they need, each starting with
 * `label`. Agents search the catalog far more than they read it, and a match
 * on a continuation line still has to say which package it belongs to.
 */
function labelledLines(label: string, names: string[]): string[] {
  const lines: string[] = []
  let line = ''

  for (const identifier of names) {
    // A pair of underscore-prefixed exports would otherwise render as emphasis.
    const name = identifier.startsWith('_') ? `\`${identifier}\`` : identifier
    const next = line ? `${line}, ${name}` : `${label} ${name}`

    if (line && next.length > CATALOG_LINE_LIMIT) {
      lines.push(line)
      line = `${label} ${name}`
    }
    else {
      line = next
    }
  }

  return line ? [...lines, line] : lines
}

/**
 * The package index agents search when they need to know who owns an API.
 *
 * It names what a package exports, not how much of anything it has. Test
 * counts used to sit in every row, so adding any test file anywhere made this
 * file stale: of the 209 commits that touched it in the first three weeks of
 * December 2026, 87 changed nothing but a number no reader used.
 */
export function renderNativeCatalog(projectRoot: string = root): string {
  const packages = nativePackageCatalog(projectRoot)
  return [
    '# Native Stacks package catalog',
    '',
    '<!-- Generated by buddy docs:native-skills. Edit source packages or the mapping, then regenerate. -->',
    '',
    'Search this file, do not read it whole. Every line starts with its package:',
    '',
    '```bash',
    'rg -w <name> CATALOG.md     # which package exports it',
    'rg "^queue " CATALOG.md     # everything about one package',
    '```',
    '',
    '`skill` names the guide to read, `exports` the runtime names its entrypoint',
    'declares, and `modules` the files under `src/` that entrypoint re-exports.',
    'Type-only names and wildcard re-exports are not expanded. An exported name is',
    'not evidence that every driver supports it: see `CAPABILITIES.md`.',
    '',
    'Source is `storage/framework/core/<package>/src/` in the framework repository.',
    'In an app, read the declarations, never the minified `.js` beside them:',
    '',
    '```bash',
    'rg -lw <name> node_modules/@stacksjs/*/dist -g "*.d.ts"     # a name this file does not list',
    '```',
    '',
    ...packages.flatMap((entry) => {
      const label = entry.name.replace('@stacksjs/', '')
      const slug = entry.directory.split('/').pop()
      return [
        `## ${entry.name}`,
        '',
        `${label} skill: \`${entry.skill}\`${slug === label ? '' : `, directory: \`core/${slug}\``}`,
        ...labelledLines(`${label} exports:`, entry.exports),
        ...labelledLines(`${label} modules:`, entry.dependencies.map(path => relative(join(entry.directory, 'src'), path).replace(/\.tsx?$/, ''))),
        '',
      ]
    }),
  ].join('\n')
}

export function renderDriverCapabilities(): string {
  return [
    '# Driver evidence and limitations',
    '',
    '<!-- Generated by buddy docs:native-skills from capabilityRegistry. -->',
    '',
    'The registry distinguishes supported, partial, experimental, and unsupported',
    'drivers. Unknown and unsupported selections fail. Partial and experimental',
    'drivers remain subject to the limitations below. Read prerequisites before',
    'deploying; a configuration type does not establish an implemented transport.',
    '',
    ...capabilityRegistry.flatMap(driver => [
      `## ${driver.category}: ${driver.name}`,
      '',
      `Status: **${driver.status}**. Topology: ${driver.topology}.`,
      '',
      ...(driver.implementation ? [`Implementation: ${sourceLink(driver.implementation)}.`, ''] : []),
      ...(driver.prerequisites.length ? ['Prerequisites:', '', ...driver.prerequisites.map(value => `- ${value}`), ''] : []),
      ...(driver.limitations.length ? ['Limitations:', '', ...driver.limitations.map(value => `- ${value}`), ''] : []),
      ...(driver.testEvidence.length ? ['Retained evidence:', '', ...driver.testEvidence.map(path => `- ${sourceLink(path)}`), ''] : []),
    ]),
    '## Optional application bundles',
    '',
    `Installable bundle names: ${FEATURE_NAMES.map(name => `\`${name}\``).join(', ')}.`,
    '',
    'Read `stacks-features` for installation, config gates, route bundles, and',
    'migration selection. These are distinct from user-targeted feature flags.',
    '',
  ].join('\n').replace(/[\u2014\u2013]/g, '-')
}

export async function run(): Promise<void> {
  assertFrameworkRepo(root, 'docs:native-skills')
  const outputs = [
    { path: join(root, destination, 'CATALOG.md'), body: renderNativeCatalog() },
    { path: join(root, destination, 'CAPABILITIES.md'), body: renderDriverCapabilities() },
  ]
  const stale = outputs.filter(file => !existsSync(file.path) || readFileSync(file.path, 'utf8') !== file.body)

  if (process.argv.includes('--write')) {
    for (const file of stale)
      writeFileSync(file.path, file.body, 'utf8')
    console.log(`Native skill references refreshed: ${stale.length} file(s).`)
  }
  else if (stale.length) {
    console.error(`Native skill references are stale: ${stale.map(file => relative(root, file.path)).join(', ')}. Run ./buddy docs:native-skills.`)
    process.exitCode = 1
  }
  else {
    console.log('Native skill package coverage and driver evidence are current.')
  }
}

if (import.meta.main)
  await run()
