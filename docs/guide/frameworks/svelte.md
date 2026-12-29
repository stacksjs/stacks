# Svelte Integration

Stacks compiles `.stx` components into standard Web Components with a Custom Elements Manifest (`custom-elements.json`), and generates zero-config Svelte 5 wrapper packages with typed `svelteHTML.IntrinsicElements` declarations.

## Zero-Config Onboarding

Run one Buddy command to scaffold a ready-to-import Svelte 5 wrapper package (`package.json`, `tsconfig.json`, `README.md`, `.svelte` wrappers, and `svelte-elements.d.ts`):

```bash
./buddy build:components
./buddy setup:svelte
```

Regenerate component wrappers whenever your `.stx` components change:

```bash
./buddy build:svelte
```

## Programmatic API

```ts
import { scaffoldSvelteIntegration } from '@stacksjs/ui'

await scaffoldSvelteIntegration({
  outDir: 'storage/framework/libs/components/svelte',
  manifestPath: 'storage/framework/libs/components/stx/dist/custom-elements.json',
  packageName: '@acme/ui-svelte',
})
```
