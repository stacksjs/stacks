# Contributing to Stacks

Thank you for taking the time to contribute to the Stacks ecosystem.

Stacks is a full-stack TypeScript framework built on [Bun][bun], [Pantry][pantry], [stx][stx], [ts-css][ts-css], and [Craft][craft].

## Prerequisites

- **TypeScript** — Stacks is TypeScript throughout (Bun >= 1.3.0, SQLite >= 3.47.2).
- **Pantry** — Provisions the pinned Bun runtime and toolchain (`curl -fsSL https://pantry.dev | bash && pantry bootstrap`).
- **macOS, Linux, or WSL** — A POSIX shell is expected for local development.

Browse the source and read the [documentation](https://stacksjs.com/docs/guide/intro) (and `AGENTS.md` in the repository root) for an architectural map of the framework. If you have questions, reach out on [Discord](https://discord.gg/stacksjs) or [GitHub Discussions](https://github.com/stacksjs/stacks/discussions).

## Local Setup

Fork the [repository][stacks] on GitHub, then clone your fork and create a branch:

```bash
git clone https://github.com/{github-username}/stacks --depth=1
cd stacks

# Track upstream main
git remote add upstream https://github.com/stacksjs/stacks.git
git fetch upstream

# Create a feature or fix branch
git checkout -b fix/your-change
```

Install dependencies and set up the workspace:

```bash
bun install
./buddy setup
```

## Day-to-Day Buddy Commands

Stacks ships with `./buddy` for development, linting, testing, migrations, and builds. Run `./buddy list` to inspect every registered command, or `./buddy <command> --help` for flags.

```bash
# Development
./buddy dev                 # start the full dev stack (views, API, dashboard, ...)
./buddy dev:desktop         # launch the Craft desktop window
./buddy dev:docs            # start the docs dev server
./buddy dev:ios             # run the iOS simulator dev target
./buddy dev:android         # run the Android emulator dev target

# Code quality & checks
./buddy lint                # run pickier + stx conformance checks
./buddy lint:fix            # auto-fix lint issues with pickier
./buddy test                # run the Bun test suite
./buddy test:unit           # run unit tests
./buddy test:feature        # run feature tests
./buddy test:types          # run TypeScript type checks

# Scaffolding & database
./buddy make:model Post     # scaffold a model
./buddy make:action Post    # scaffold an action
./buddy make:view home      # scaffold an stx view
./buddy make:component Card # scaffold an stx component
./buddy migrate             # run pending database migrations

# Builds
./buddy build               # build the project
./buddy build:desktop       # build the macOS desktop app
./buddy build:docs          # build the documentation site
```

## Conventions

- **Linting**: Use **pickier** (`./buddy lint` / `./buddy lint:fix`), never ESLint directly.
- **Frontend**: Use **stx** templates and **ts-css** utility classes — avoid vanilla DOM mutations (`document.*`, `window.*`) inside `.stx` templates.
- **Dependencies**: Do not use Bun's `catalog:` protocol; declare explicit version ranges in each `package.json`.

## Testing

Framework package tests live under `storage/framework/core/*/tests/`, and application tests live under `tests/`. Please add or update tests covering your changes and verify before opening a pull request:

```bash
./buddy lint
./buddy test:types
./buddy test
```

## Commits & Pull Requests

Stacks uses [Conventional Commits][conventional-commits] (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`) so releases and changelogs stay automated.

```bash
git add .
git commit -m "fix(scope): concise summary of the change"
git push -u origin fix/your-change
```

Open a pull request against `stacksjs/stacks` (`main`) with a clear description of the problem, the fix, and how you verified it.

[bun]: https://bun.sh/
[pantry]: https://pantry.dev/
[stx]: https://github.com/stacksjs/stx
[ts-css]: https://github.com/stacksjs/ts-css
[craft]: https://github.com/stacksjs/craft
[stacks]: https://github.com/stacksjs/stacks
[conventional-commits]: https://www.conventionalcommits.org/
