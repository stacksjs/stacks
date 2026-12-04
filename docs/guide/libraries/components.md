---
title: Component Libraries
description: Build reusable STX component libraries that work across projects with Stacks.
---
# Component Libraries

Build reusable STX component libraries that work across projects with Stacks.

## Hosted web components

A `web-components` package can publish browser assets as part of
`buddy build:web-components` or `buddy build:libs`:

```ts
// config/library.ts, inside packages[]
{
  name: '@acme/elements',
  kind: 'web-components',
  include: ['widgets/**'],
  hosted: {
    outputDir: 'public/widgets',
    base: '/widgets',
    entry: 'public/elements.js',
  },
}
```

The stable `/elements.js` entry re-exports a content-addressed revision under
`/widgets/`. Its bundle is identical to the package's `dist/bundle.js`. Both
an immutable manifest in the revision directory and `/widgets/manifest.json`
record public file URLs, SHA-256, SHA-384 integrity, byte/gzip sizes and exact
compiler style hashes for CSP. Existing revision files are never overwritten.

An optional `hosted.loader` supplies an authored browser module with `source`,
`exports` and `define`. For example, define a loader's module
constant as `JSON.stringify('./bundle.js')` to import its sibling bundle.
`hosted.styles` names project-relative literal `.css` text files for extra CSP
hashes; the loader can import the same text with `with { type: 'text' }`. Keep
application behavior in this loader; Stacks owns compilation, output identity,
manifest generation and stable aliases. The
[build skill](/skills/toolchain/build) documents the full contract and retained
consumer/browser verification.

## Keep pinned URLs across deployments

Set `retainRevisions: true` under the package's `hosted` configuration when
serving the site with `buddy serve`. Include `'storage/hosted-libraries'` in
the web site's `sharedPaths` in `config/cloud.ts`. Keep a separate shared
directory per deployment environment. Deploy the verified hosted artifact in
`public/` as usual.

Each web process validates and copies its complete immutable revision before
it opens the listener. Pinned URLs stay available across deploys and rollbacks
between releases that enable retention. The stable entry and stable manifest
continue to follow the active release. The shared directory survives pruning
of application releases and should be backed up with the site.

To carry over a pinned URL from before retention was enabled, an operator can
run `retainHostedLibraryRevision(releaseRoot, sharedDirectory, { name, hosted }, revision)`
from `@stacksjs/actions/library/hosted-retention` for an exact reviewed revision
of the previous release. The immutable manifest and its declared files must
still exist on the source release and match their recorded sizes and hashes.
The function preserves the original URL and manifest bytes.

## Component Architecture

### File Structure

Organize components by feature or complexity:

```
components/
├── Button/
│   ├── Button.stx           # Main component
│   ├── Button.test.ts       # Tests
│   └── index.ts             # Export
├── Modal/
│   ├── Modal.stx
│   ├── ModalHeader.stx
│   ├── ModalBody.stx
│   ├── ModalFooter.stx
│   └── index.ts
├── Form/
│   ├── Input.stx
│   ├── Select.stx
│   ├── Checkbox.stx
│   └── index.ts
└── index.ts                  # Main export
```

### Single File Components

Use STX SFCs with TypeScript:

```html
<!-- resources/components/Card/Card.stx -->
<script server>
export interface CardProps {
  title?: string
  variant?: 'default' | 'outlined' | 'elevated'
  padding?: 'none' | 'sm' | 'md' | 'lg'
}

const { title = '', variant = 'default', padding = 'md' } = defineProps<CardProps>()

const variantClass: Record<string, string> = {
  default: 'border border-neutral-200',
  outlined: 'border-2 border-blue-500',
  elevated: 'shadow-md',
}

const paddingClass: Record<string, string> = {
  none: 'p-0',
  sm: 'p-2',
  md: 'p-4',
  lg: 'p-6',
}
</script>

<template>
  <div class="bg-white rounded-lg {{ variantClass[variant] }}">
    @if(title)
      <header class="p-4 border-b border-neutral-200">
        <slot name="header">
          <h3 class="m-0 font-semibold text-lg">{{ title }}</h3>
        </slot>
      </header>
    @endif

    <div class="{{ paddingClass[padding] }}">
      <slot />
    </div>

    <footer class="p-4 border-t border-neutral-200">
      <slot name="footer" />
    </footer>
  </div>
</template>
```

## Props Design

### Type-Safe Props

Always define prop types:

```typescript
// Types can be exported for consumers
export interface ButtonProps {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost'
  size?: 'sm' | 'md' | 'lg'
  disabled?: boolean
  loading?: boolean
  fullWidth?: boolean
}

const {
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  fullWidth = false,
} = defineProps<ButtonProps>()
```

### Prop Validation

Add runtime validation for complex props:

```html
<script server>
export interface InputProps {
  type?: 'text' | 'email' | 'password' | 'number' | 'tel'
  value?: string | number
  min?: number
  max?: number
}

const { type = 'text', min, max } = defineProps<InputProps>()

if (type === 'number' && min !== undefined && max !== undefined && min > max) {
  console.warn('Input: min cannot be greater than max')
}
</script>
```

## Events

### Client Signals & Two-Way Binding

Use `<script client>` signals and `@model` / `@input` directives for interactive inputs:

```html
<!-- resources/components/Input.stx -->
<script server>
export interface InputProps {
  name: string
  type?: string
  placeholder?: string
  initialValue?: string
}

const { name, type = 'text', placeholder = '', initialValue = '' } = defineProps<InputProps>()
</script>

<script client>
const value = state('')
</script>

<template>
  <input
    name="{{ name }}"
    type="{{ type }}"
    placeholder="{{ placeholder }}"
    value="{{ initialValue }}"
    class="px-3 py-2 border border-neutral-300 rounded-md"
    @model="value"
  />
</template>
```

## Slots

### Named Slots

Provide flexibility with slots and client `@show`:

```html
<!-- resources/components/Modal.stx -->
<script server>
export interface ModalProps {
  title?: string
  size?: 'sm' | 'md' | 'lg' | 'full'
  closable?: boolean
}

const { title = '', size = 'md', closable = true } = defineProps<ModalProps>()
const sizeClasses: Record<string, string> = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  full: 'max-w-full',
}
</script>

<script client>
const open = state(false)

function close() {
  open.set(false)
}
</script>

<template>
  <div @show="open()" class="fixed inset-0 flex items-center justify-center bg-black/50" @click.self="close()">
    <div class="w-full bg-white rounded-xl shadow-xl {{ sizeClasses[size] }}" role="dialog" aria-modal="true">
      <header class="flex items-center justify-between p-4 border-b border-neutral-200">
        <slot name="header">
          <h2 class="font-semibold text-lg">{{ title }}</h2>
        </slot>
        @if(closable)
          <button type="button" class="text-neutral-500 hover:text-neutral-800" aria-label="Close" @click="close()">
            &times;
          </button>
        @endif
      </header>

      <div class="p-4">
        <slot />
      </div>

      <footer class="p-4 border-t border-neutral-200">
        <slot name="footer" />
      </footer>
    </div>
  </div>
</template>
```

### Data Table with Blade-Style Loops

```html
<!-- resources/components/DataTable.stx -->
<script server>
export interface Column {
  key: string
  label: string
}

export interface DataTableProps<T extends Record<string, unknown>> {
  columns: Column[]
  data: T[]
}

const { columns, data } = defineProps<DataTableProps<Record<string, unknown>>>()
</script>

<template>
  <table class="w-full border-collapse">
    <thead>
      <tr class="border-b border-neutral-200 text-left">
        @foreach(columns as column)
          <th class="px-4 py-2 font-medium text-neutral-600">{{ column.label }}</th>
        @endforeach
      </tr>
    </thead>
    <tbody>
      @foreach(data as row)
        <tr class="border-b border-neutral-100">
          @foreach(columns as column)
            <td class="px-4 py-2">{{ row[column.key] }}</td>
          @endforeach
        </tr>
      @endforeach
    </tbody>
  </table>
</template>
```

## Composables

### Using Built-in STX Composables

STX ships composables such as `useClickOutside`, `useEventListener`, `useToggle`, and `useDebounce` as browser auto-imports in `<script client>` blocks:

```html
<!-- resources/components/Dropdown.stx -->
<script client>
const dropdownEl = useRef<HTMLElement | null>(null)
const isOpen = state(false)

function toggle() {
  isOpen.update(value => !value)
}

function close() {
  isOpen.set(false)
}

useClickOutside(dropdownEl, close)
</script>

<template>
  <div class="relative inline-block">
    <button type="button" class="px-3 py-2 border border-neutral-300 rounded-md" @click="toggle()">
      <slot name="trigger">Toggle</slot>
    </button>

    <div @show="isOpen()" class="absolute mt-2 p-2 bg-white border border-neutral-200 rounded-md shadow-lg">
      <slot />
    </div>
  </div>
</template>
```

## Styling

### CSS Variables

Use CSS custom properties for theming:

```html
<style>
.button {
  --button-bg: var(--color-primary, #3b82f6);
  --button-color: var(--color-primary-contrast, white);
  --button-radius: var(--radius-md, 0.375rem);
  --button-padding-x: var(--spacing-4, 1rem);
  --button-padding-y: var(--spacing-2, 0.5rem);

  background-color: var(--button-bg);
  color: var(--button-color);
  border-radius: var(--button-radius);
  padding: var(--button-padding-y) var(--button-padding-x);
}
</style>
```

### ts-css Utility Support

Compose variants directly with ts-css utility classes:

```html
<script server>
const { variant = 'primary', size = 'md' } = defineProps<{
  variant?: 'primary' | 'secondary' | 'outline'
  size?: 'sm' | 'md' | 'lg'
}>()

const variantClasses = {
  primary: 'bg-blue-500 text-white hover:bg-blue-600',
  secondary: 'bg-gray-500 text-white hover:bg-gray-600',
  outline: 'border-2 border-blue-500 text-blue-500 hover:bg-blue-50',
}[variant]

const sizeClasses = {
  sm: 'px-3 py-1.5 text-sm',
  md: 'px-4 py-2 text-base',
  lg: 'px-6 py-3 text-lg',
}[size]
</script>

<template>
  <button
    type="button"
    class="inline-flex items-center justify-center rounded-md font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 {{ variantClasses }} {{ sizeClasses }}"
  >
    <slot />
  </button>
</template>
```

## Accessibility

### ARIA Attributes

Include proper accessibility:

```html
<!-- resources/components/Alert.stx -->
<script server>
const { variant = 'info', icon = '', dismissible = false } = defineProps<{
  variant?: 'info' | 'warning' | 'error'
  icon?: string
  dismissible?: boolean
}>()
</script>

<script client>
const visible = state(true)
</script>

<template>
  <div
    @show="visible()"
    class="flex gap-3 items-center p-4 rounded-lg"
    role="alert"
    aria-live="{{ variant === 'error' ? 'assertive' : 'polite' }}"
  >
    <span aria-hidden="true">
      <slot name="icon">{{ icon }}</slot>
    </span>
    <div class="flex-1">
      <slot />
    </div>
    @if(dismissible)
      <button
        type="button"
        class="text-current opacity-70 hover:opacity-100"
        aria-label="Dismiss alert"
        @click="visible.set(false)"
      >
        &times;
      </button>
    @endif
  </div>
</template>
```

### Keyboard Navigation

Support keyboard users:

```html
<script>
function handleKeydown(event: KeyboardEvent) {
  switch (event.key) {
    case 'Enter':
    case ' ':
      event.preventDefault()
      toggle()
      break
    case 'Escape':
      close()
      break
    case 'ArrowDown':
      event.preventDefault()
      focusNext()
      break
    case 'ArrowUp':
      event.preventDefault()
      focusPrevious()
      break
  }
}
</script>
```

## Testing Components

### Unit Tests

```typescript
// components/Button/Button.test.ts
import { describe, it, expect } from 'bun:test'
import { mount } from '@stacksjs/stx/testing'
import Button from './Button.stx'

describe('Button', () => {
  it('renders slot content', () => {
    const wrapper = mount(Button, {
      slots: { default: 'Click me' },
    })
    expect(wrapper.text()).toBe('Click me')
  })

  it('applies variant class', () => {
    const wrapper = mount(Button, {
      props: { variant: 'danger' },
    })
    expect(wrapper.classes()).toContain('button--danger')
  })

  it('is disabled when prop is set', () => {
    const wrapper = mount(Button, {
      props: { disabled: true },
    })
    expect(wrapper.attributes('disabled')).toBeDefined()
  })

  it('shows loading spinner', () => {
    const wrapper = mount(Button, {
      props: { loading: true },
    })
    expect(wrapper.find('.spinner').exists()).toBe(true)
  })
})
```

## Best Practices

1. **Single responsibility** - Each component does one thing
2. **Consistent API** - Similar components have similar props
3. **Sensible defaults** - Work out of the box
4. **Type everything** - Full TypeScript coverage
5. **Document inline** - Use `<docs>` blocks
6. **Test thoroughly** - Unit tests for all features

## Related

- [Getting Started](/guide/libraries/get-started) - Library setup
- [Functions](/guide/libraries/functions) - Function libraries
- [Publishing](/guide/libraries/publish) - Publishing workflow
