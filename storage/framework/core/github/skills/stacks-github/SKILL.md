---
name: stacks-github
description: GitHub REST API client (`@stacksjs/github`) for org CI dashboards, workflow runs, runner pressure alerts, repo search, and programmatic multi-file pull requests.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, Stacks framework (`@stacksjs/github`)
allowed-tools: Read, Glob, Grep, Edit, Write, Bash
---

# Stacks GitHub

`@stacksjs/github` is Stacks' thin GitHub REST API client used for CI status dashboards, workflow failure and runner pressure alerting, repository search, and creating pull requests directly via the Git Data API (no local git checkout required).

Use `stacks-git` for local git workflows, commits, branches, and PR conventions.

## Key Exports

| Area | Exports |
|---|---|
| HTTP primitives | `ghFetch`, `githubRequest`, `githubJson`, `ghHeaders`, `githubHeaders`, `mapWithConcurrency`, `GITHUB_API`, `GITHUB_API_VERSION`, `DEFAULT_TIMEOUT_MS` |
| CI dashboard | `getDashboardData`, `clearDashboardCache`, `fetchAllRepos`, `fetchRepoStatus`, `fetchFailedJobs`, `classifyRunConclusion`, `fetchBotPRCounts`, `fetchPullRequestCounts`, `fetchRepoActiveRuns` |
| Run history & alerts | `fetchWorkflowRuns`, `fetchRunJobs`, `detectNewlyFailedRuns`, `detectRunnerPressure` |
| Search & viewer | `searchGitHubRepositories`, `searchGitHubIssues`, `fetchGitHubNotifications`, `fetchGitHubViewer` |
| Programmatic PRs | `fetchRepositoryTree`, `fetchRepositoryFile`, `createPullRequestWithFiles` |

## Common Patterns

### Aggregated Org CI Snapshot

```ts
import { clearDashboardCache, getDashboardData } from '@stacksjs/github'

const snapshot = await getDashboardData({
  orgs: ['stacksjs'],
  token: process.env.GITHUB_TOKEN,
  ignoreRepos: ['.github'],
  repoType: 'all',
})

// In tests or after forced refreshes:
await clearDashboardCache()
```

### Detecting Newly Failed Workflow Runs and Runner Pressure

```ts
import { detectNewlyFailedRuns, detectRunnerPressure } from '@stacksjs/github'

const failures = detectNewlyFailedRuns(previousState, snapshot.repos)
const pressure = detectRunnerPressure(previousAlertState, {
  org: 'stacksjs',
  activeRuns: 18,
  queuedRuns: 6,
  runnerCap: 20,
})
```

### Creating a Multi-File Pull Request Over the API

```ts
import { createPullRequestWithFiles } from '@stacksjs/github'

const pr = await createPullRequestWithFiles({
  owner: 'stacksjs',
  repo: 'stacks',
  branch: 'chore/update-manifest',
  base: 'main',
  title: 'chore: refresh generated manifest',
  body: 'Automated update.',
  commitMessage: 'chore: refresh generated manifest',
  token: process.env.GITHUB_TOKEN,
  files: [
    { path: 'config/manifest.json', content: JSON.stringify({ ok: true }, null, 2) },
  ],
})
```

## Gotchas

- **Strict PR payload validation:** `createPullRequestWithFiles()` rejects empty file lists, more than 100 files, combined content over 5 MiB, duplicate paths, unsafe paths (leading/trailing `/`, `\\`, `..`, NUL bytes), and invalid git branch names.
- **Dashboard caching is dual-layered:** `getDashboardData()` caches both in memory and on disk (`.cache/dashboard.json`, keyed per `(cachePath, orgs, ignoreRepos, repoType)`). Call `clearDashboardCache()` in tests or when invalidating stale snapshots.
- **Rate limits and concurrency:** Use `mapWithConcurrency()` when fanning out `fetchRepoStatus` or `fetchWorkflowRuns` across many repositories so requests stay bounded and respect GitHub secondary rate limits.
- **Related skills:** `stacks-git`, `stacks-pr`, `stacks-cloud`.
