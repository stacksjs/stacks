# Releasing Libraries from `resources/` and Hosted Web Components

Deep reference for `stacks-build`. Load when configuring multi-package `config/library.ts` releases (`buddy build:libs`, `buddy libs:publish`) or `hosted` immutable web-component builds.

## Table of Contents

- [Multi-package `config/library.ts` releases](#multi-package-configlibraryts-releases)
- [Publishing with `buddy libs:publish`](#publishing-with-buddy-libspublish)
- [Assets, `prebuild`, and deliberate build failures](#assets-prebuild-and-deliberate-build-failures)
- [Hosted web-component output (`packages[].hosted`)](#hosted-web-component-output-packageshosted)

## Multi-package `config/library.ts` releases

`config/library.ts` `packages` lets one app publish multiple npm/Pantry packages from slices of `resources/functions` and `resources/components`:

```ts
packages: [
  { name: '@acme/fx', kind: 'functions', include: ['*.ts'], exclude: ['internal/**'] },
  { name: '@acme/fx-dates', kind: 'functions', include: ['dates/**'] },
  { name: '@acme/ui', kind: 'components', include: ['ui/**'], prefix: 'acme' },
  { name: '@acme/elements', kind: 'web-components', include: ['ui/**'], prefix: 'acme' },
]
```

| Kind | Built by | Published entry |
|---|---|---|
| `functions` | staged into `src/`, then `transpilePackage` | `dist/index.js` (1 module per source) |
| `components` | stx `buildComponentLibrary` | `dist/index.js` (tree-shakeable per-component) |
| `web-components` | stx `buildComponentLibrary` | `dist/bundle.js` (self-registering script) |

Packages build under `storage/framework/libs/packages/<dir>/` (gitignored).

## Publishing with `buddy libs:publish`

```bash
buddy libs [--json]                                      # inspect resolved packages
buddy build:libs                                         # build all configured packages
buddy libs:publish --dry-run                             # validate before publishing
buddy libs:publish --tag alpha --dry-run                 # explicit dist-tag
buddy libs:publish --publisher bun|npm|pantry --dry-run  # explicit publisher (no fallback)
buddy libs:publish
```

Default registry is Pantry (`pantry publish`); set `registry: 'npm'` on a package to publish to npm (`pantry publish --npm` or `bun publish`/`npm publish`). `buddy release` runs `generate/lib-entries` before tagging so broken library configs fail early.

## Assets, `prebuild`, and deliberate build failures

- Non-TS assets ship via `assets: { 'path/in/package': 'project/source' }` (copied into `dist/`; read via `new URL('./<path>/...', import.meta.url)`). Use `prebuild: '<cmd>'` to regenerate assets before compile.
- Build intentionally aborts on: unmatched globs, colliding `dir` names (give one an explicit `dir`), missing assets or failed `prebuild`, and STX ambient globals (`state`, `useDark`) inside a `functions` package (import explicitly or set `runtime: 'stx'`).

## Hosted web-component output (`packages[].hosted`)

```ts
{
  name: '@acme/elements', kind: 'web-components', include: ['widgets/**'],
  hosted: {
    outputDir: 'public/widgets', base: '/widgets', entry: 'public/elements.js',
    styles: ['resources/functions/widgets/layout.css'],
    loader: {
      source: 'resources/functions/widgets/loader.ts',
      exports: ['default', 'createWidget'],
      define: { ELEMENT_MODULE: JSON.stringify('./bundle.js') },
    },
  },
}
```

- `outputDir` and `entry` must live under `public/`; `base` is an absolute path or HTTPS URL.
- Outputs immutable `outputDir/<version>-<content-hash>/` plus stable ESM `entry` and `outputDir/manifest.json` (SHA-256, SHA-384 SRI, raw/gzip bytes, CSP style hashes).
- Browser AST validation rejects executable env reads, privileged server imports, hidden output segments, symlinks, and collisions. Tests: `actions/tests/library-hosted.test.ts`.
