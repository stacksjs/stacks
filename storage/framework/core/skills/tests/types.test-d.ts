import type {
  ResolvedSkill,
  Skill,
  SkillAgent,
  SkillContext,
  SkillEffort,
  SkillMetadata,
  SkillValidationResult,
} from '../src/index'
import { getSkill, validateSkill } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _ctx: SkillContext = 'fork'
const _agent: SkillAgent = 'Explore'
const _effort: SkillEffort = 'high'
const _meta: SkillMetadata = {
  name: 'demo-skill',
  description: 'Demo skill metadata',
  context: _ctx,
  agent: _agent,
  effort: _effort,
}

const _resolved: ResolvedSkill | null = getSkill('demo-skill')

if (_resolved) {
  const _asSkill: Skill = _resolved
  type _ScriptsRequired = Expect<Equal<typeof _resolved.scripts, string[]>>
  type _RefsRequired = Expect<Equal<typeof _resolved.references, string[]>>
  type _AssetsRequired = Expect<Equal<typeof _resolved.assets, string[]>>
  const _ok: [_ScriptsRequired, _RefsRequired, _AssetsRequired] = [true, true, true]
  void [_asSkill, _ok]
}

const _validation = validateSkill('demo-skill')
type _ValidationReturn = Expect<Equal<typeof _validation, SkillValidationResult>>

export function checkSkillValidationDiscrimination(result: SkillValidationResult): void {
  if (result.valid) {
    type _EmptyErrors = Expect<Equal<typeof result.errors, readonly []>>
    const _ok: _EmptyErrors = true
    void _ok
  }
  else {
    type _NonEmptyErrors = Expect<Equal<typeof result.errors, readonly [string, ...string[]]>>
    const _first: string = result.errors[0]
    const _fail: _NonEmptyErrors = true
    void [_first, _fail]
  }
}

export function checkSkillRejections(): void {
  // @ts-expect-error invalid SkillContext literal
  const _badCtx: SkillContext = 'inline'
  // @ts-expect-error invalid SkillAgent literal
  const _badAgent: SkillAgent = 'Planner'
  // @ts-expect-error invalid SkillEffort literal
  const _badEffort: SkillEffort = 'extreme'
  // @ts-expect-error valid result cannot carry error messages
  const _badValid: SkillValidationResult = { valid: true, errors: ['oops'] }
  // @ts-expect-error invalid result must carry at least one error
  const _badInvalid: SkillValidationResult = { valid: false, errors: [] }
  void [_badCtx, _badAgent, _badEffort, _badValid, _badInvalid]
}

void [_meta]

type _Checks = [_ValidationReturn]
export type { _Checks }
