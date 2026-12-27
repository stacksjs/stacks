import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const generationConfigPath = 'config/buddy.json'
export const generationTasks = ['imports', 'migrations', 'types'] as const
export type GenerationTask = typeof generationTasks[number]

export interface ProjectGenerationConfig {
  tasks: GenerationTask[]
  autoCommit: boolean
  commitApproval: boolean
}

export interface GenerationConfigPatch {
  enabled: boolean
  autoCommit?: boolean
  commitApproval?: boolean
  imports?: boolean
  migrations?: boolean
  types?: boolean
}

/** Read project policy without loading its Bun config, environment or code. */
export function readGenerationConfig(root: string): ProjectGenerationConfig | null {
  let content: string

  try {
    content = readFileSync(join(root, generationConfigPath), 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return null

    throw error
  }

  const { generation } = JSON.parse(content) as {
    generation?: { enabled?: boolean, autoCommit?: boolean, commitApproval?: boolean, imports?: boolean, migrations?: boolean, types?: boolean }
  }
  if (generation?.enabled !== true)
    return null

  const tasks = generationTasks.filter(task => generation[task] !== false)
  const commitApproval = generation.commitApproval === true
  return tasks.length ? { tasks, autoCommit: generation.autoCommit === true && !commitApproval, commitApproval } : null
}

/** Update `config/buddy.json`'s `generation` section while preserving any sibling keys. */
export function writeGenerationConfig(root: string, patch: GenerationConfigPatch): string {
  const file = join(root, generationConfigPath)
  let existing: Record<string, unknown> = {}

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      existing = parsed as Record<string, unknown>
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error
  }

  const currentGeneration = existing.generation && typeof existing.generation === 'object' && !Array.isArray(existing.generation)
    ? existing.generation as Record<string, unknown>
    : {}

  const nextGeneration: Record<string, unknown> = { ...currentGeneration, enabled: patch.enabled }

  for (const key of ['autoCommit', 'commitApproval', 'imports', 'migrations', 'types'] as const) {
    if (patch[key] !== undefined)
      nextGeneration[key] = patch[key]
  }

  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ ...existing, generation: nextGeneration }, null, 2)}\n`, 'utf8')
  return file
}
