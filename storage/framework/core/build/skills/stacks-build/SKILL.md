---
name: stacks-build
description: Use for building component libs, CLI binaries, Docker images, docs, core packages. Covers @stacksjs/build.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Build System

`@stacksjs/build` provides `transpilePackage`, `frameworkExternal`, `intro`/`outro`, declaration/export validators, and the `buddy build:*` pipelines.

## Disclosed References

Load only when your task touches that area:

- [Releasing Libraries and Hosted Web Components](references/library-releases.md) - multi-package `config/library.ts` (`functions`, `components`, `web-components`), `buddy libs:publish`, `assets`/`prebuild`, and `packages[].hosted` immutable builds.

## Key Paths

- Core package: `storage/framework/core/build/src/index.ts` (`transpilePackage`, `frameworkExternal`, `validateDeclarations`, `validateRuntimeExports`)
- Build actions & CLI: `storage/framework/core/actions/src/build/`, `storage/framework/core/buddy/src/commands/build.ts`
- Server build & Dockerfile: `storage/framework/server/{build.ts,Dockerfile}`

## CLI Commands

```bash
buddy build                    # interactive build (-c, -w, -f, -l, -d, -b, -s, --server)
buddy build:components         # component libraries (via stx)
buddy build:web-components     # self-registering web components
buddy build:functions          # functions library packages
buddy build:libs               # every package in config/library.ts
buddy build:views              # frontend views
buddy build:docs               # BunPress docs site
buddy build:cli                # Buddy CLI binary
buddy build:core               # all framework core packages (sequential)
buddy build:stacks             # CLI + core (full framework)
buddy build:server             # Docker server image (requires cloud config)
buddy build:desktop            # desktop app
```

## Standard Core Package Build Pattern

For workspace dependency ordering and umbrella builds, read [the build package's workspace contract](../../README.md#workspace-builds).

Use `transpilePackage` for library barrels and packages with public subpaths (avoid identifier-minifying `Bun.build` on multi-entrypoint libraries, which duplicates shared state and can mangle re-exports):

```typescript
import { rm } from 'node:fs/promises'
import { frameworkExternal, intro, outro, transpilePackage } from '../build/src'

const { startTime } = await intro({ dir: import.meta.dir })
await rm('./dist', { recursive: true, force: true })
await transpilePackage({ dir: import.meta.dir, external: frameworkExternal() })
await outro({ dir: import.meta.dir, startTime, result: { errors: [], warnings: [] } })
```

- `transpilePackage` emits Node-compatible ESM (retaining literal `require('pkg')` inside lazy functions so `bun build --compile` can embed them) plus `.d.ts` declarations.
- Run `validateDeclarations(dir)` and `validateRuntimeExports(dir)` to ensure every `.d.ts` subpath has a matching runtime `.js` file.

## Gotchas

- **Dual module graph on subpaths in workspaces:** `@stacksjs/<pkg>` resolves to `src/index.ts` while `@stacksjs/<pkg>/<sub>` can resolve to `dist/<sub>.js` - creating TWO copies of module-level state (for example capture drivers or caches). Reach shared singletons through the package barrel, never a subpath.
- **Directory modules have no subpath:** `src/upsells/index.ts` does NOT resolve as `@stacksjs/commerce/upsells` (which maps to `src/upsells.ts` -> TS2307). Export directory modules from the package root barrel instead.
- **`transpilePackage` emits `.ts` only:** any `.stx`, `.html`, `.svg`, or `.json` under `src/` is silently omitted from `dist/` unless explicitly copied via `assets` or a build step.
- **No top-level `await` in published library entries** and **do not set `"sideEffects": false`** on `@stacksjs/*` packages (recent Bun drops required runtime side effects / breaks dists).
- **Relative `.ts` specifiers in generated barrels are intentional:** `transpilePackage` rewrites `.ts` -> `.js` into `dist/`; extensionless relative specifiers fail in Node/Vite consumers.
- **Typecheck showing stale `dist/` types:** if `bun run typecheck` reports a missing symbol that exists in `src/`, fix the `@stacksjs/<pkg>/*` path map in `tsconfig.framework.json` / `tsconfig.defaults.json` (remember child `paths` replace parent `paths`), never mask it by rebuilding `dist/`.
- **Single `Bun.build` entrypoints vs `dtsx`:** `dtsx` emits `.d.ts` for every source file, while `Bun.build` only emits `.js` for declared `entrypoints`; use `transpilePackage` for subpath packages.
- **`dtsx` bitshift trap:** avoid `1 << 0` constants in exported declarations where `dtsx` may truncate declarations after the bitshift; verify emitted `.d.ts` output.
- **Server build cleans aggressively:** `storage/framework/server/build.ts` deletes `app/`, `config/`, `dist/`, `docs/`, `storage/` inside `storage/framework/server/` before rebuilding.
