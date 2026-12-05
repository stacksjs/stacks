import type { Skill, SkillMetadata } from './types'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { appPath, frameworkPath, isAbsolute, join, resolve, sep } from '@stacksjs/path'

/**
 * Where skills are looked up, in precedence order.
 *
 * The framework ships its skills in `storage/framework/defaults/ai/skills`. A
 * project adds its own - or shadows a bundled one by reusing its directory
 * name - under `app/Skills`, exactly the app-overrides-defaults model the rest
 * of the framework uses.
 *
 * `buddy setup:ai` materializes the merged result into whatever directory the
 * chosen agent reads (`.claude/skills` for Claude Code), one entry per skill,
 * so a project skill wins there too.
 */
function skillSources(): string[] {
  return [
    appPath('Skills'),
    frameworkPath('defaults/ai/skills'),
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

function resolveSkillDir(name: string, sources: readonly string[] = skillSources()): string | null {
  if (!name || name.includes('\0') || isAbsolute(name) || name.includes('/') || name.includes('\\') || name === '.' || name === '..')
    return null

  for (const source of sources) {
    const canonicalSource = resolve(source)
    const dir = resolve(canonicalSource, name)
    if (dir === canonicalSource || !dir.startsWith(`${canonicalSource}${sep}`))
      continue

    if (isSkillFile(join(dir, 'SKILL.md')))
      return dir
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

export function getSkill(name: string, sources: readonly string[] = skillSources()): Skill | null {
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

export function loadSkillMetadata(name: string, sources: readonly string[] = skillSources()): SkillMetadata | null {
  const skill = getSkill(name, sources)
  return skill?.metadata ?? null
}

/**
 * Checks a skill against the agentskills.io frontmatter rules.
 */
export function validateSkill(name: string, sources: readonly string[] = skillSources()): { valid: boolean, errors: string[] } {
  const errors: string[] = []
  const skillDir = resolveSkillDir(name, sources)

  if (!skillDir) {
    errors.push(`Skill not found in any source: ${sources.map(source => join(source, name)).join(', ')}`)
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
export function resolveSkillPath(name: string, sources: readonly string[] = skillSources()): string | null {
  return resolveSkillDir(name, sources)
}
