import type {
  ClassifiedRunConclusion,
  FetchRunsOptions,
  GitHubIssueSearchKind,
  PressureAction,
  RepoStatusKind,
  RepoVisibilityType,
  WorkflowRun,
  WorkflowRunConclusion,
  WorkflowRunStatus,
  WorkflowStep,
} from '../src/index'
import { classifyRunConclusion, fetchWorkflowRuns, searchGitHubIssues } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _classified = classifyRunConclusion('success')
type _ClassifiedExact = Expect<Equal<typeof _classified, ClassifiedRunConclusion>>
type _ClassifiedSubset = Expect<ClassifiedRunConclusion extends RepoStatusKind ? true : false>

const _runOpts: FetchRunsOptions = { limit: 10, branch: 'main', event: 'push' }
const _runs = () => fetchWorkflowRuns('stacksjs', 'stacks', _runOpts)
type _RunsReturn = Expect<Equal<Awaited<ReturnType<typeof _runs>>, WorkflowRun[]>>

const _kind: GitHubIssueSearchKind = 'issue'
const _issues = () => searchGitHubIssues('is:open', _kind)
const _status: WorkflowRunStatus = 'completed'
const _conclusion: WorkflowRunConclusion = 'timed_out'
const _step: WorkflowStep = { name: 'Build', status: _status, conclusion: _conclusion, number: 1 }
const _vis: RepoVisibilityType = 'public'

declare const _pressure: PressureAction
type _PressureKind = Expect<Equal<typeof _pressure.action, 'fire' | 'clear'>>

export function checkGitHubRejections(): void {
  // @ts-expect-error classifyRunConclusion never returns pending or no_runs
  const _badClassified: ClassifiedRunConclusion = 'pending'
  // @ts-expect-error invalid WorkflowRunConclusion literal
  const _badConclusion: WorkflowRunConclusion = 'passed'
  // @ts-expect-error invalid GitHubIssueSearchKind literal
  const _badKind: GitHubIssueSearchKind = 'discussion'
  // @ts-expect-error invalid RepoVisibilityType literal
  const _badVis: RepoVisibilityType = 'internal'
  void [_badClassified, _badConclusion, _badKind, _badVis]
}

void [_issues, _step, _vis]

type _Checks = [
  _ClassifiedExact,
  _ClassifiedSubset,
  _RunsReturn,
  _PressureKind,
]

export type { _Checks }
