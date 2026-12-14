import type { Skill, SkillMetadata } from './types'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { appPath, frameworkPath, isAbsolute, join, projectPath, resolve, sep } from '@stacksjs/path'

function collectPackageSkillDirs(parentDir: string, seenRealpaths: Set<string>, checkDedupe: boolean): string[] {
  if (!existsSync(parentDir))
    return []

  const dirs: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(parentDir).sort()
  }
  catch {
    return []
  }

  for (const entry of entries) {
    if (entry === 'defaults')
      continue

    const pkgDir = join(parentDir, entry)
    const skillsDir = join(pkgDir, 'skills')
    if (!existsSync(skillsDir))
      continue

    try {
      if (!statSync(skillsDir).isDirectory())
        continue
      if (checkDedupe) {
        const canonical = realpathSync(skillsDir)
        if (seenRealpaths.has(canonical))
          continue
        seenRealpaths.add(canonical)
      }
      else if (seenRealpaths.size > 0 || lstatSync(pkgDir).isSymbolicLink()) {
        seenRealpaths.add(realpathSync(skillsDir))
      }
      dirs.push(skillsDir)
    }
    catch {
      // Ignore broken symlinks or unreadable package directories.
    }
  }

  return dirs
}

/**
 * Discovers `skills/` directories shipped by Stacks core packages, in
 * precedence order:
 *
 * 1. `storage/framework/core/<pkg>/skills` (workspace / vendored checkouts)
 * 2. `node_modules/@stacksjs/<pkg>/skills` (installed package versions)
 *
 * Duplicate canonical targets (for example workspace symlinks under
 * `node_modules/@stacksjs/*` pointing back to `storage/framework/core/*`) are
 * deduplicated so each package skill tree is scanned once.
 */
export function packageSkillPaths(root?: string): string[] {
  const seen = new Set<string>()
  const coreRoot = root ? join(root, 'storage/framework/core') : frameworkPath('core')
  const nodeModulesRoot = root ? join(root, 'node_modules/@stacksjs') : projectPath('node_modules/@stacksjs')

  const coreDirs = collectPackageSkillDirs(coreRoot, seen, false)
  if (coreDirs.length > 0 && existsSync(nodeModulesRoot)) {
    for (const dir of coreDirs) {
      try {
        seen.add(realpathSync(dir))
      }
      catch {
        // Ignore transient entries.
      }
    }
  }

  const installedDirs = collectPackageSkillDirs(nodeModulesRoot, seen, coreDirs.length > 0)
  return [...coreDirs, ...installedDirs]
}

/**
 * Where skills are looked up, in strict precedence order (first match wins):
 *
 * 1. `app/Skills` - project skills and overrides
 * 2. `storage/framework/core/<pkg>/skills` - workspace / vendored core package skills
 * 3. `node_modules/@stacksjs/<pkg>/skills` - installed `@stacksjs/*` package skills
 * 4. `storage/framework/defaults/ai/skills` - framework skills and fallback copies
 *    for optional packages that are not installed in `node_modules`
 *
 * `listSkills()` deduplicates by skill directory name and `buddy setup:ai`
 * materializes one entry per skill from the winning source, so installed
 * packages and `@stacksjs/defaults` never produce duplicate skills.
 */
export function skillSources(root?: string): string[] {
  const projectSkills = root ? join(root, 'app/Skills') : appPath('Skills')
  const bundledSkills = root ? join(root, 'storage/framework/defaults/ai/skills') : frameworkPath('defaults/ai/skills')

  return [
    projectSkills,
    ...packageSkillPaths(root),
    bundledSkills,
  ]
}

/**
 * Resolves a skill directory to the first source that provides it.
 *
 * Rejects path traversal attempts (`../`, absolute paths, path separators,
 * and null bytes) using canonical `resolve()` containment.
 */
function isSkillFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  }
  catch {
    return false
  }
}

function candidatePackageSlugs(name: string): string[] {
  if (name === 'stacks-calendar')
    return ['calendar-api', 'calendar']
  if (name.startsWith('stacks-') && name.length > 'stacks-'.length)
    return [name.slice('stacks-'.length)]
  return []
}

function resolveInSource(source: string, name: string): string | null {
  const canonicalSource = resolve(source)
  const dir = resolve(canonicalSource, name)
  if (dir === canonicalSource || !dir.startsWith(`${canonicalSource}${sep}`))
    return null

  return isSkillFile(join(dir, 'SKILL.md')) ? dir : null
}

function resolveSkillDir(name: string, sources?: readonly string[]): string | null {
  if (!name || name.includes('\0') || isAbsolute(name) || name.includes('/') || name.includes('\\') || name === '.' || name === '..')
    return null

  if (sources) {
    for (const source of sources) {
      const hit = resolveInSource(source, name)
      if (hit)
        return hit
    }
    return null
  }

  // Fast path matching the default precedence without scanning every package directory:
  // 1. app/Skills/<name>
  const appHit = resolveInSource(appPath('Skills'), name)
  if (appHit)
    return appHit

  // 2. Direct package slug match in storage/framework/core/<slug>/skills/<name>
  const coreRoot = frameworkPath('core')
  const slugs = candidatePackageSlugs(name)
  for (const slug of slugs) {
    const coreHit = resolveInSource(join(coreRoot, slug, 'skills'), name)
    if (coreHit)
      return coreHit
  }

  // 3. Direct package slug match in node_modules/@stacksjs/<slug>/skills/<name>
  //    when not in a workspace checkout that might host a cross-named skill.
  if (!existsSync(coreRoot)) {
    const nodeModulesRoot = projectPath('node_modules/@stacksjs')
    for (const slug of slugs) {
      const pkgHit = resolveInSource(join(nodeModulesRoot, slug, 'skills'), name)
      if (pkgHit)
        return pkgHit
    }
  }

  for (const source of skillSources()) {
    const hit = resolveInSource(source, name)
    if (hit)
      return hit
  }

  return null
}

const FORBIDDEN_METADATA_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function parseFrontmatter(content: string): { metadata: SkillMetadata, body: string, yamlError?: string } {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = normalized.match(/^---\n(?:([\s\S]*?)\n)?---(?:\n([\s\S]*)|$)/)

  if (!match) {
    return {
      metadata: { name: '', description: '' },
      body: normalized,
    }
  }

  const [, frontmatterStr, body] = match
  const rawYaml = frontmatterStr ?? ''
  if (rawYaml.trim().length === 0) {
    return {
      metadata: { name: '', description: '' },
      body: body ?? '',
    }
  }

  let yamlError: string | undefined

  try {
    const parsed = Bun.YAML.parse(rawYaml)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { metadata: parsed as unknown as SkillMetadata, body: body ?? '' }
    }
    if (parsed !== null && parsed !== undefined) {
      yamlError = 'Frontmatter must be a YAML mapping'
    }
  }
  catch (err) {
    yamlError = err instanceof Error ? err.message : String(err)
  }

  const metadata: Record<string, unknown> = Object.create(null)

  for (const line of rawYaml.split('\n')) {
    const colonIndex = line.indexOf(':')
    if (colonIndex === -1)
      continue
    const key = line.slice(0, colonIndex).trim()
    if (!key || FORBIDDEN_METADATA_KEYS.has(key))
      continue
    const value = line.slice(colonIndex + 1).trim()
    metadata[key] = value
  }

  return { metadata: metadata as unknown as SkillMetadata, body: body ?? '', yamlError }
}

/**
 * Every available skill name, sorted, with project skills shadowing bundled
 * ones of the same name rather than appearing twice.
 */
export function listSkills(sources: readonly string[] = skillSources()): string[] {
  const names = new Set<string>()

  for (const source of sources) {
    if (!existsSync(source))
      continue

    for (const entry of readdirSync(source)) {
      const entryPath = join(source, entry)
      try {
        if (statSync(entryPath).isDirectory() && isSkillFile(join(entryPath, 'SKILL.md')))
          names.add(entry)
      }
      catch {
        // Ignore broken symlinks or unreadable entries rather than aborting listing.
      }
    }
  }

  return [...names].sort()
}

export function getSkill(name: string, sources?: readonly string[]): Skill | null {
  const skillDir = resolveSkillDir(name, sources)

  if (!skillDir)
    return null

  const skillPath = join(skillDir, 'SKILL.md')
  const content = readFileSync(skillPath, 'utf-8')
  const { metadata, body } = parseFrontmatter(content)

  const listDir = (dir: string): string[] => {
    const target = join(skillDir, dir)
    try {
      return statSync(target).isDirectory() ? readdirSync(target) : []
    }
    catch {
      return []
    }
  }

  return {
    metadata,
    instructions: body,
    path: skillPath,
    scripts: listDir('scripts'),
    references: listDir('references'),
    assets: listDir('assets'),
  }
}

export function loadSkillMetadata(name: string, sources?: readonly string[]): SkillMetadata | null {
  const skill = getSkill(name, sources)
  return skill?.metadata ?? null
}

/**
 * Checks a skill against the agentskills.io frontmatter rules.
 */
export function validateSkill(name: string, sources?: readonly string[]): { valid: boolean, errors: string[] } {
  const errors: string[] = []
  const skillDir = resolveSkillDir(name, sources)

  if (!skillDir) {
    const searched = sources ?? skillSources()
    errors.push(`Skill not found in any source: ${searched.map(source => join(source, name)).join(', ')}`)
    return { valid: false, errors }
  }

  const content = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8')
  const { metadata, yamlError } = parseFrontmatter(content)

  if (yamlError)
    errors.push(`Invalid YAML frontmatter: ${yamlError}`)

  if (typeof metadata.name !== 'string' || !metadata.name.trim()) {
    errors.push('Missing required field: name')
  }
  else {
    if (metadata.name.length > 64)
      errors.push('Name must be 1-64 characters')
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(metadata.name))
      errors.push('Name must be lowercase letters, numbers, and hyphens only')
    if (metadata.name !== name)
      errors.push(`Name "${metadata.name}" must match directory name "${name}"`)
  }

  if (typeof metadata.description !== 'string' || !metadata.description.trim()) {
    errors.push('Missing required field: description')
  }
  else if (metadata.description.length > 1024) {
    errors.push('Description must be 1-1024 characters')
  }

  return { valid: errors.length === 0, errors }
}

/**
 * The directory the framework's own skills ship from. `buddy setup:ai` reads it;
 * nothing should write into it.
 */
export function bundledSkillsPath(): string {
  return frameworkPath('defaults/ai/skills')
}

/**
 * The directory a project puts its own skills in. Searched before
 * {@link bundledSkillsPath}, so a skill here shadows a bundled one of the same
 * name.
 */
export function projectSkillsPath(): string {
  return appPath('Skills')
}

/**
 * Resolves a skill to its directory on disk, or `null` if no source has it.
 * Exposed so `buddy setup:ai` can link/copy the winning directory per skill.
 */
export function resolveSkillPath(name: string, sources?: readonly string[]): string | null {
  return resolveSkillDir(name, sources)
}
