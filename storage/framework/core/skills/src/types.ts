export type SkillContext = 'fork'

export type SkillAgent = 'Explore' | 'Plan' | 'general-purpose'

export type SkillEffort = 'low' | 'medium' | 'high' | 'max'

export interface SkillMetadata {
  name: string
  description: string
  license?: string
  compatibility?: string
  metadata?: Record<string, unknown>
  'allowed-tools'?: string
  'disable-model-invocation'?: boolean
  'user-invocable'?: boolean
  context?: SkillContext
  agent?: SkillAgent
  'argument-hint'?: string
  model?: string
  effort?: SkillEffort
}

export interface Skill {
  metadata: SkillMetadata
  instructions: string
  path: string
  scripts?: string[]
  references?: string[]
  assets?: string[]
}

export interface ResolvedSkill extends Skill {
  scripts: string[]
  references: string[]
  assets: string[]
}

export interface SkillManifest {
  skills: Skill[]
  version: string
  framework: string
}

export type SkillValidationResult =
  | {
    readonly valid: true
    readonly errors: readonly []
  }
  | {
    readonly valid: false
    readonly errors: readonly [string, ...string[]]
  }
