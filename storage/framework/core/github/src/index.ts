/**
 * @stacksjs/github — thin GitHub API client used by Stacks framework
 * features (dashboard CI surface, future runner alerts, kanban→PR links).
 *
 * Top-level entry: {@link getDashboardData} returns the aggregated snapshot
 * the dashboard renders. Lower-level helpers (`fetchAllRepos`,
 * `fetchRepoStatus`, …) are also exported so other surfaces can pull a
 * single dimension without pulling the whole snapshot through.
 */

export { fetchBotPRCounts, fetchPullRequestCounts } from './bots'
export { DEFAULT_TIMEOUT_MS, ghFetch, ghHeaders, githubHeaders, githubJson, githubRequest, GITHUB_API, GITHUB_API_VERSION, mapWithConcurrency } from './client'
export type { GitHubClientOptions } from './client'
export { searchGitHubRepositories, searchGitHubIssues, fetchGitHubNotifications, fetchGitHubViewer } from './search'
export type { GitHubIssueResult, GitHubIssueSearchKind, GitHubNotification, GitHubRepositoryResult, GitHubSearchPage, GitHubViewer } from './search'
export { clearDashboardCache, getDashboardData } from './dashboard'
export { detectNewlyFailedRuns } from './failure-detector'
export type { DetectOptions, FailedTransition, PreviousRunState } from './failure-detector'
export { fetchAllRepos } from './repos'
export type { FetchAllReposOptions } from './repos'
export { fetchRepoActiveRuns } from './runners'
export { fetchRunJobs, fetchWorkflowRuns } from './run-history'
export type { FetchRunsOptions, WorkflowJob, WorkflowRun, WorkflowRunConclusion, WorkflowRunStatus, WorkflowStep } from './run-history'
export { detectRunnerPressure } from './runner-pressure-detector'
export type {
  DetectOptions as PressureDetectOptions,
  PressureAction,
  RunnerAlertState,
  RunnerSample,
} from './runner-pressure-detector'
export { classifyRunConclusion, fetchFailedJobs, fetchRepoStatus } from './runs'
export type { ClassifiedRunConclusion } from './runs'
export { createPullRequestWithFiles, fetchRepositoryFile, fetchRepositoryTree } from './pull-requests'
export type {
  CreatedPullRequest,
  CreatePullRequestWithFilesOptions,
  RepositoryFileChange,
  RepositoryTree,
  RepositoryTreeEntry,
} from './pull-requests'
export type {
  DashboardData,
  DashboardOptions,
  FailedJob,
  OrgRunnerUsage,
  Repo,
  RepoStatus,
  RepoStatusKind,
  RepoVisibilityType,
} from './types'
