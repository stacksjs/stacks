---
name: stacks-git
description: Use for git conventions, hooks, changelogs, commit types, GitHub API, conflicts. Covers config/git.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Git

## Key Paths
- Core package: `storage/framework/core/git/`
- Git config: `config/git.ts`
- Commit config: `config/commit.ts`
- Git hooks config: `storage/framework/core/git-hooks.config.ts`
- Git utilities: `storage/framework/core/utils/src/git.ts`
- Commit action: `storage/framework/core/actions/src/commit.ts`
- Buddy commands: `storage/framework/core/buddy/src/commands/commit.ts`, `changelog.ts`
- GitHub API types: `storage/framework/types/git.ts`
- Core types: `storage/framework/core/types/src/git.ts`

## Git Configuration (config/git.ts)

```typescript
interface GitOptions {
  hooks: GitHooks
  scopes: string[]
  types: { value: string, name: string, emoji: string }[]
  messages: {
    type: string, scope: string, customScope: string, subject: string
    body: string, breaking: string, footer: string, confirmCommit: string
  }
}
```

### Commit types and scopes

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`,
`chore`, `revert`. Scopes are listed in `config/git.ts`; a scope is optional and
a custom one is allowed. `config/commit.ts` (cz-git) feeds the interactive
`buddy commit` prompt.

## What the hooks reject

`pre-commit` lints staged files. `commit-msg` runs gitlint and refuses a message
whose **header is over 72 characters**, whose **body has a line over 100**, or
that has trailing whitespace. (`maxHeaderLength: Infinity` in `config/commit.ts`
only governs the prompt.) A refused commit leaves everything staged: fix the
message and commit again, never `--no-verify`.

Write the message to a file so wrapping survives the shell:

```bash
git commit -F message.txt -- path/one path/two   # commits only these paths
```

Name the paths when another agent or a person may be working in the same
checkout. `git add -A` sweeps their edits into your commit. For anything longer
than one edit, take a worktree: `git worktree add ../app-fix -b fix/x origin/main`,
then `bun install --frozen-lockfile` in it. Until then imports fail with `Cannot
find package` or `preload not found`, which says nothing about your change.

A push refused as non-fast-forward means main moved: `git fetch origin && git
rebase origin/main`, rerun the checks your change touches, push again. Never
force-push.

## Watching GitHub Actions without hitting the rate limit

The API allows 5,000 requests an hour for the whole account, shared by every
agent on it. A tight `gh run view` loop spends that quickly, and then every `gh`
call fails for the rest of the hour.

```bash
gh run list --commit "$(git rev-parse HEAD)" --json databaseId,name,status,conclusion
gh run watch <id> --exit-status --interval 60    # one blocking call, not a loop
gh run view <id> --log-failed | tail -80         # only once it has failed
gh api rate_limit --jq .resources.core           # free, and says when it resets
```

## Git Utilities

`gitCredentialEnvironment({ url, username, password })` from `@stacksjs/git`
returns environment variables for a child Git process. Pass the caller's base
environment as its second argument, then merge the result after that base.
Existing runtime Git configuration is preserved. The HTTP(S) URL must identify one repository without
userinfo, query or fragment. The helper supplies credentials only for that
protocol, host and repository path, refuses redirects for that URL, disables
interactive prompts, and writes no credential or Git config file. Never log
the returned environment. Use a credential scoped to the repository and the
operation; this helper does not grant server permissions.

```typescript
import { gitCredentialEnvironment } from '@stacksjs/git'

const child = Bun.spawn(['git', 'ls-remote', 'origin'], {
  cwd: workspace,
  env: { ...process.env, ...gitCredentialEnvironment({ url: repositoryUrl, username: 'x-access-token', password: jobToken }, process.env) },
})
```

The child and its descendants receive the credential. Use this for trusted
job steps, never to transfer a host credential into an isolated guest.

`buddy release` atomically pushes its commit and version tag to the branch's
configured upstream remote and branch. A worktree on `codex/example` tracking
`origin/main` releases to `origin/main`; it does not create a remote feature
branch. Without an upstream it uses `origin` and the current branch. Detached
HEAD, incomplete upstreams, local-only remotes and non-branch or ambiguous
upstreams are rejected before the version bump.

```typescript
import { isGitClean } from '@stacksjs/utils'

function isGitClean(): boolean
// Uses: git diff-index --quiet HEAD --
// Returns true if clean, false if dirty
```

## CLI Commands

```bash
buddy commit                    # Interactive conventional commit
buddy commit --verbose
buddy commit -p [project]       # Target specific project

buddy changelog                 # Generate changelog
buddy changelog --quiet
buddy changelog --dry-run       # Preview without writing
buddy changelog -p [project]
```

`config/changelog.ts` links authors to their GitHub profile: `authors: [{ name:
'Jane Doe', github: 'janedoe', aliases: ['jane'] }]` prints one linked name for
several, and `github: { resolveAuthors: true }` looks up everyone else.

## GitHub API types

`GitHubCommit` and `WorkflowRun` (REST field names) are declared in
`storage/framework/types/git.ts`.

## Resolving a merge or rebase conflict

Resolve by **intent**, traced back to each side's primary source, never by
picking lines that look plausible.

1. **See the current state.** `git status`, `git log --oneline --graph -20`, and
   the conflicting files. Know which operation you are in the middle of, a merge
   or a rebase, before touching anything.
2. **Find the primary source for each side.** Read the commit messages, the PR,
   the issue. Understand deeply why each change was made and what it was for. A
   conflict is two intents colliding, and you cannot resolve it while you only
   know one.
3. **Resolve each hunk.** Preserve both intents where possible. Where they are
   genuinely incompatible, pick the one matching the merge's stated goal and note
   the trade-off. Do not invent new behaviour to bridge them. Always resolve,
   never `--abort`.
4. **Run the checks.** `./buddy lint`, `./buddy typecheck`, `./buddy test`. In
   this framework two conflict classes survive a clean textual merge and only
   show up here: a model changed on both sides, where the generated migrations
   diverged and one has to be regenerated, and a registry file
   (`app/Routes.ts`, `app/Events.ts`, `app/Middleware.ts`) where a dropped entry
   fails silently rather than failing to compile.
5. **Finish the operation.** Stage everything and commit, or continue the rebase
   until every commit is replayed.

Credit: adapted from Matt Pocock's `resolving-merge-conflicts` skill (MIT),
<https://github.com/mattpocock/skills>.

## Gotchas

### Setting up pre-commit checks

The retired Matt Pocock `setup-pre-commit` workflow maps to Stacks' existing
hooks, rather than adding Husky, lint-staged, or Prettier. Inspect `package.json`,
the installed `better-dx` tooling, `config/git.ts`, and CI. Keep staged formatting
on pickier and run the repository's actual typecheck and test commands at the
appropriate gate. Preserve existing hook actions. Prove a deliberate temporary
violation fails, restore it, and prove the valid state passes. Do not create a
commit merely to exercise a hook. See [NOTICE.md](NOTICE.md) and
the Stacks adaptation rules in `stacks-flow` (`ENGINEERING.md`).
- **`@stacksjs/git` is mostly re-exports** - actual functionality in `@stacksjs/gitlint`, `@stacksjs/gitit`, `bun-git-hooks`
- **Pre-commit runs lint-staged** - the only default hook
- **Emoji disabled by default** - `useEmoji: false` but emoji mappings exist for each type
- **`buddy commit` runs `npm run commit`** - delegates to commitizen/cz-git flow
- **Scopes dynamically extended** - component and function names merged into scopes at runtime
- **Breaking changes only for feat/fix** - `allowBreakingChanges: ['feat', 'fix']`
- **No max header length in cz-git, but gitlint enforces <= 72 chars on commit headers** - keep conventional commit titles concise (`type(scope): summary`, single scope without commas).
- **Never run bare `git stash` / `git stash pop` in a shared checkout** - popping when nothing was stashed applies another session's old stash onto your tree. Use `git pull --rebase --autostash` or an isolated git worktree (`git worktree add`).
- **Never squash with `git reset --soft origin/main`** unless `HEAD`'s parent is `origin/main` (otherwise it silently reverts commits already on `main`).
- **Stage explicit paths in shared checkouts** - inspect `git diff` per file before staging so another live session's in-flight edits are never swept into your commit.
- **Git hooks config re-exports** - `git-hooks.config.ts` just re-exports from `config/git.ts`
- **GitHub REST API client** - use `stacks-github` (`@stacksjs/github`) for org CI dashboards, workflow failure alerts, runner pressure detection, and programmatic multi-file PRs
