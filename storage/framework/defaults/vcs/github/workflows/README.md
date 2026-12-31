# GitHub Actions

This folder contains the following GitHub Actions:

- [CI][CI] - all CI jobs for the project
  - lints the code
  - verifies a committed `pantry.lock` with `pantry install --frozen-lockfile --ignore-scripts` (skipped when the app has no `pantry.lock`)
  - `typecheck`s the code
  - runs the test suite
  - runs `buddy security:scan`, failing on high or critical findings
  - runs on `ubuntu-latest`
- [CodeQL][CodeQL] - static analysis of the TypeScript, reported to code scanning
- [Dependency Review][Dependency Review] - fails a pull request that adds a dependency with a high or critical vulnerability
- [Release][Release] - on a `v*` tag, publishes accepted library artifacts and creates a Pantry-powered GitHub release with automatic changelog section notes, SHA-256 checksums, and staged binary/installer/receipt attachments
- [Labeler][Labeler] - labels pull requests from `.github/labeler.yml`
- [Deploy][Deploy] - deploys each green push to `main` with `buddy deploy`
- [Preview][Preview] - deploys every pull request to `pr-<number>.<preview domain>` with `buddy deploy:preview`, comments the URL, and removes it when the pull request closes

[CI]: ./ci.yml
[CodeQL]: ./codeql.yml
[Dependency Review]: ./dependency-review.yml
[Release]: ./release.yml
[Labeler]: ./labeler.yml
[Deploy]: ./deploy.yml
[Preview]: ./preview.yml

CodeQL and Dependency Review are free on public repositories. A private repository needs GitHub Code Security; until the repository variable `STACKS_CODE_SECURITY` is `true`, both jobs are skipped instead of failing.
