---
title: Library Development
description: "Stacks enables you to build and publish reusable component and function libraries with zero configuration. Create framework-agnostic packages that work acr..."
---
# Libraries

Stacks enables you to build and publish reusable component and function libraries with zero configuration. Create framework-agnostic packages that work across STX, React, and vanilla JavaScript.

## Overview

Stacks library features:

- **Auto-bundling** - Optimized builds for npm and CDN
- **Type generation** - Automatic TypeScript declarations
- **Framework agnostic** - Components work everywhere
- **Documentation** - Built-in documentation site
- **Versioning** - Semantic versioning and changelogs

## Quick Start

### Creating a Library

```bash
# Create a new library project
panx buddy new my-library
```

### Project Structure

```
my-library/
├── components/           # STX components
│   ├── Button.stx
│   └── Modal.stx
├── functions/            # TypeScript functions
│   ├── useCounter.ts
│   └── formatDate.ts
├── docs/                 # Documentation
├── dist/                 # Build output
│   ├── index.mjs         # ESM bundle
│   ├── index.cjs         # CommonJS bundle
│   ├── index.d.ts        # Type declarations
│   └── components/       # Individual components
└── package.json
```

## Component Libraries

### Creating Components

```html
<!-- resources/components/Button.stx -->
<script server>
export interface ButtonProps {
  variant?: 'primary' | 'secondary' | 'danger'
  loading?: boolean
  disabled?: boolean
}

const { variant = 'primary', loading = false, disabled = false } = defineProps<ButtonProps>()

const variantClasses: Record<string, string> = {
  primary: 'bg-blue-600 text-white hover:bg-blue-700',
  secondary: 'bg-neutral-600 text-white hover:bg-neutral-700',
  danger: 'bg-red-600 text-white hover:bg-red-700',
}
</script>

<template>
  <button
    type="button"
    class="px-4 py-2 rounded cursor-pointer {{ variantClasses[variant] }} {{ loading ? 'opacity-70 cursor-wait' : '' }}"
    disabled="{{ disabled || loading }}"
  >
    <slot />
  </button>
</template>
```

### Exporting Components

```typescript
// index.ts
export { default as Button } from './components/Button.stx'
export { default as Modal } from './components/Modal.stx'
export { default as Input } from './components/Input.stx'

// Export types
export type { ButtonProps } from './components/Button.stx'
export type { ModalProps } from './components/Modal.stx'
```

## Function Libraries

### Creating Functions

```typescript
// resources/functions/useCounter.ts
import { derived, state } from '@stacksjs/stx'

export function useCounter(initial = 0) {
  const count = state(initial)
  const double = derived(() => count() * 2)

  function increment() {
    count.update(value => value + 1)
  }

  function decrement() {
    count.update(value => value - 1)
  }

  function reset() {
    count.set(initial)
  }

  return {
    count,
    double,
    increment,
    decrement,
    reset,
  }
}
```

```typescript
// functions/formatDate.ts
export interface FormatDateOptions {
  locale?: string
  format?: 'short' | 'medium' | 'long' | 'full'
}

export function formatDate(
  date: Date | string | number,
  options: FormatDateOptions = {}
): string {
  const { locale = 'en-US', format = 'medium' } = options
  const d = new Date(date)

  const formats: Record<string, Intl.DateTimeFormatOptions> = {
    short: { month: 'numeric', day: 'numeric', year: '2-digit' },
    medium: { month: 'short', day: 'numeric', year: 'numeric' },
    long: { month: 'long', day: 'numeric', year: 'numeric' },
    full: { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' },
  }

  return new Intl.DateTimeFormat(locale, formats[format]).format(d)
}
```

### Exporting Functions

```typescript
// functions/index.ts
export { useCounter } from './useCounter'
export { formatDate } from './formatDate'
export type { FormatDateOptions } from './formatDate'
```

## Library Configuration

### Build Configuration

```typescript
// config/library.ts
import type { LibraryConfig } from '@stacksjs/types'

export default {
  name: 'my-library',
  owner: '@acme',
  repository: 'acme/my-library',
  license: 'MIT',
  author: 'Your Name',
  contributors: [],

  packages: [
    {
      name: '@acme/components',
      kind: 'components',
      include: ['components/**'],
    },
    {
      name: '@acme/functions',
      kind: 'functions',
      include: ['functions/**'],
    },
  ],
} satisfies LibraryConfig
```

### Package.json Setup

```json
{
  "name": "my-library",
  "version": "1.0.0",
  "type": "module",
  "main": "./dist/index.cjs",
  "module": "./dist/index.mjs",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "import": "./dist/index.mjs",
      "require": "./dist/index.cjs",
      "types": "./dist/index.d.ts"
    },
    "./components": {
      "import": "./dist/components/index.mjs",
      "require": "./dist/components/index.cjs",
      "types": "./dist/components/index.d.ts"
    },
    "./functions": {
      "import": "./dist/functions/index.mjs",
      "require": "./dist/functions/index.cjs",
      "types": "./dist/functions/index.d.ts"
    }
  },
  "files": ["dist"],
  "sideEffects": false
}
```

## Building Libraries

### Development Build

```bash
# Re-run the library builds as you develop (no --watch flag today)
buddy build:components
buddy build:functions

# Type checking
buddy test:types
```

### Production Build

```bash
# Full production build
buddy build:components
buddy build:functions
```

### Build Output

```
dist/
├── index.mjs           # ESM entry
├── index.cjs           # CommonJS entry
├── index.d.ts          # TypeScript declarations
├── index.iife.js       # Browser global
├── components/
│   ├── index.mjs
│   ├── index.cjs
│   ├── index.d.ts
│   ├── Button.stx.mjs
│   └── Button.stx.d.ts
└── functions/
    ├── index.mjs
    ├── index.cjs
    └── index.d.ts
```

## Documentation

### Auto-Generated Docs

```bash
# Generate documentation site
buddy build:docs

# Serve documentation locally
buddy dev:docs
```

### Component Documentation

```html
<!-- components/Button.stx -->
<docs>
# Button

A customizable button component.

## Usage

```html

<Button variant="primary" @click="handleClick">
  Click me
</Button>

```

## Props

| Prop | Type | Default | Description |
|------|------|---------|-------------|
| variant | string | 'primary' | Button style variant |
| loading | boolean | false | Show loading state |
| disabled | boolean | false | Disable the button |

</docs>

<template>
  <!-- component template -->
</template>
```

## Publishing

### Preparing for Publish

```bash
# Run checks before publishing
buddy prepublish

# This runs
# - Type checking
# - Linting
# - Tests
# - Build
```

### Publishing to npm

The packages are the ones declared in `config/library.ts`:

```bash
# See what each one resolves to
buddy libs

# Build them, and check what would be published
buddy build:libs
buddy libs:publish --dry-run

# Publish, optionally under another tag than latest
buddy libs:publish
buddy libs:publish --tag beta
```

`buddy publish` is something else: it copies a framework default into your app so you can change it.

### Automated Releases

```bash
buddy release --dry-run --bump patch
buddy release --bump patch
```

`buddy release` versions, commits, tags and pushes, and the release workflow publishes the packages your CI built and tested. [Publishing libraries](/guide/libraries/publish) covers the setup.

## Versioning

### Semantic Versioning

```bash
buddy release --bump patch    # 1.0.0 -> 1.0.1
buddy release --bump minor    # 1.0.0 -> 1.1.0
buddy release --bump major    # 1.0.0 -> 2.0.0
```

### Changelog Generation

```bash
# Generate changelog from commits
buddy changelog

# Changelog is generated from conventional commits
# feat: -> Features
# fix: -> Bug Fixes
# docs: -> Documentation
# perf: -> Performance
```

## Best Practices

1. **Keep components minimal** - Single responsibility principle
2. **Document props** - Clear prop documentation with types
3. **Provide defaults** - Sensible default prop values
4. **Export types** - Export TypeScript types for consumers
5. **Test thoroughly** - Unit tests for components and functions
6. **Version carefully** - Follow semantic versioning strictly

## Related

- [Components](/basics/components) - Component development guide
- [Functions](/basics/functions) - Function library guide
- [Publishing](/guide/libraries/publish) - Publishing workflow
- [Testing](/guide/testing) - Testing your library
