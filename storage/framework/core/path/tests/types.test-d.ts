import type {
  CwdRelativePathOptions,
  ExampleKind,
  ForgetProjectTarget,
  ProjectIdentity,
  ProjectMatch,
  RegisteredProject,
  RelativePathOptions,
  UserLibKind,
} from '../src/index'
import {
  appPath,
  examplesPath,
  findProject,
  forgetProject,
  isTransientCheckout,
  projectPath,
  userActionsPath,
  userLibsPath,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _relOpts: RelativePathOptions = { relative: false }
const _cwdOpts: CwdRelativePathOptions = { relative: true, cwd: '/tmp' }
const _p1: string = projectPath('app', _relOpts)
const _p2: string = appPath('Models', _cwdOpts)
const _p3: string = userActionsPath('HealthAction.ts', _relOpts)
const _libKind: UserLibKind = 'components'
const _p4: string = userLibsPath(_libKind)
const _exKind: ExampleKind = 'web-components'
const _p5: string = examplesPath(_exKind)

const _transient: boolean = isTransientCheckout('/tmp/demo', ['/tmp', '/var/folders'] as const)
const _forgetTarget: ForgetProjectTarget = { id: 'demo', path: '/tmp/demo' }
const _forgot: boolean = forgetProject(_forgetTarget)

const _match = findProject('demo')
type _MatchReturn = Expect<Equal<typeof _match, ProjectMatch>>

export function checkProjectMatchDiscrimination(match: ProjectMatch): void {
  if (match.project) {
    type _Proj = Expect<Equal<typeof match.project, ProjectIdentity>>
    type _NoCandidates = Expect<Equal<typeof match.candidates, readonly []>>
    const _ok: [_Proj, _NoCandidates] = [true, true]
    void _ok
  }
  else {
    type _Candidates = Expect<Equal<typeof match.candidates, RegisteredProject[]>>
    const _miss: _Candidates = true
    void _miss
  }
}

export function checkPathRejections(): void {
  // @ts-expect-error invalid UserLibKind literal
  const _badLib: UserLibKind = 'widgets'
  // @ts-expect-error invalid ExampleKind literal
  const _badEx: ExampleKind = 'mobile'
  // @ts-expect-error resolved ProjectMatch cannot carry ambiguous candidates
  const _badMatch: ProjectMatch = { project: { name: 'a', path: '/a' }, candidates: [{ id: 'a', name: 'a', path: '/a', addedAt: '', lastUsedAt: '' }] }
  void [_badLib, _badEx, _badMatch]
}

void [_p1, _p2, _p3, _p4, _p5, _transient, _forgot]

type _Checks = [_MatchReturn]
export type { _Checks }
