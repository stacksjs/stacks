---
title: Secure Development
description: The CI checks a new Stacks app ships with, and the GitHub settings that, together with them, cover what SOC 2 auditors and Secureframe check about your development process.
---
# Secure Development

Auditors, and compliance platforms such as Secureframe that test your GitHub organization for them, look at the development process as well as the app:

- changes reach the default branch through reviewed pull requests;
- named CI checks pass before a merge;
- the code is scanned for vulnerabilities in CI (SAST);
- vulnerable dependencies raise alerts;
- developers sign in with two-factor authentication.

A new app's CI covers the first four, once you turn on the GitHub settings below. Two-factor sign-in is an organization setting.

## The checks a new app runs

`buddy new` installs these workflows as `.github/workflows/`:

| Check name | Workflow | What it does |
| --- | --- | --- |
| `Lint` | `ci.yml` | `buddy lint` |
| `Typecheck` | `ci.yml` | `buddy test:types` |
| `Test` | `ci.yml` | migrates a fresh database and runs the test suite |
| `Security scan` | `ci.yml` | `buddy security:scan --fail-on high` |
| `Analyze (javascript-typescript)` | `codeql.yml` | CodeQL static analysis, reported to code scanning |
| `Dependency review` | `dependency-review.yml` | fails a pull request that adds a dependency with a high or critical vulnerability |

`Security scan` runs every check in `buddy security:scan` (see the [command reference](/guide/buddy/commands)): leaked credentials, vulnerable dependencies (`bun audit` against `bun.lock`), dangerous calls such as `eval`, unsafe workflow steps, and committed `.env` files or key material. A high or critical finding fails the job.

When a finding has been reviewed and accepted, record it in `.security-ignore.json` instead of lowering the threshold. Every entry needs a reason, and an `expires` date makes it come back for review:

```json
{
  "ignore": [
    { "rule": "code/eval", "path": "app/Formulas/evaluate.ts", "reason": "Formulas are written by administrators and sandboxed", "expires": "2027-06-30" }
  ]
}
```

### Private repositories

CodeQL and dependency review are free on public repositories. On a private repository they need [GitHub Code Security](https://docs.github.com/en/get-started/learning-about-github/about-github-advanced-security), part of GitHub Advanced Security, on GitHub Team or Enterprise Cloud. Without it, GitHub rejects their results.

So both jobs are skipped on a private repository until you opt in. A skipped job still counts as passing a required check. Once the repository has Code Security, set a repository variable:

```bash
gh variable set STACKS_CODE_SECURITY --body true
```

`Security scan` runs on every repository either way, and covers static analysis of your code and dependency vulnerabilities without a license.

The framework's own CI runs the same `buddy security:scan --fail-on high` step, and every deploy waits for it.

## GitHub settings

These live in GitHub rather than in the repository, so CI cannot set them. Turn them on once per repository, or per organization where noted.

### Protect the default branch

In **Settings > Rules > Rulesets**, add a branch ruleset that targets the default branch, with:

- **Require a pull request before merging**, with at least one approval. Turn on dismissing stale approvals when new commits are pushed.
- **Require status checks to pass**: `Lint`, `Typecheck`, `Test` and `Security scan`, plus `Analyze (javascript-typescript)` and `Dependency review` when Code Security is on. Turn on requiring branches to be up to date.
- **Block force pushes** and **Restrict deletions**.

Leave the bypass list empty. An administrator who can merge without review is the first thing an auditor asks about.

The classic branch protection API sets the same rules from the command line. Replace `OWNER/REPO`:

```bash
gh api -X PUT repos/OWNER/REPO/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "contexts": ["Lint", "Typecheck", "Test", "Security scan"] },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 1, "dismiss_stale_reviews": true },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
```

### Turn on Dependabot alerts

Dependabot alerts are free on every repository. Turn them on in **Settings > Code security**, or:

```bash
gh api -X PUT repos/OWNER/REPO/vulnerability-alerts
```

Leave Dependabot version updates off. [buddy-bot](https://github.com/stacksjs/buddy-bot) opens the dependency update pull requests in a Stacks app, and two bots proposing the same bump doubles the CI runs.

### Require two-factor authentication

In the organization's **Settings > Authentication security**, turn on **Require two-factor authentication for everyone**. Find the members who have not set it up yet on the organization's **People** page first, and give them notice: the requirement applies to everyone at once.
