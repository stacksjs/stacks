# React Integration

Stacks compiles `.stx` components into standard Web Components with a Custom Elements Manifest (`custom-elements.json`), and generates zero-config React 18 and React 19 wrapper packages with full TypeScript JSX types.

## Zero-Config Onboarding

Run one Buddy command to scaffold a ready-to-import React wrapper package (`package.json`, `tsconfig.json`, `README.md`, component wrappers, and `react-elements.d.ts`):

```bash
./buddy build:components
./buddy setup:react
```

Regenerate component wrappers whenever your `.stx` components change:

```bash
./buddy build:react
```

## Programmatic API

```ts
import { scaffoldReactIntegration } from '@stacksjs/ui'

await scaffoldReactIntegration({
  outDir: 'storage/framework/libs/components/react',
  manifestPath: 'storage/framework/libs/components/stx/dist/custom-elements.json',
  packageName: '@acme/ui-react',
})
```
