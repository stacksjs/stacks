---
title: Composability
description: Design composable libraries that provide maximum flexibility and reusability.
---
# Composability

Design composable libraries that provide maximum flexibility and reusability.

## What is Composability

Composability is a design principle where small, focused pieces combine to create complex functionality. Instead of monolithic components, you build with primitives that users can compose.

## Composable Components

### The Compound Component Pattern

Break complex components into composable pieces:

```html
<!-- Instead of one monolithic component -->
<Modal
  title="Confirm"
  body="Are you sure?"
  cancelText="No"
  confirmText="Yes"
  @cancel="handleCancel"
  @confirm="handleConfirm"
/>

<!-- Use composable compound components -->
<Modal>
  <ModalHeader>
    <ModalTitle>Confirm</ModalTitle>
    <ModalClose />
  </ModalHeader>
  <ModalBody>
    Are you sure you want to proceed?
  </ModalBody>
  <ModalFooter>
    <Button variant="ghost" @click="handleCancel()">No</Button>
    <Button variant="primary" @click="handleConfirm()">Yes</Button>
  </ModalFooter>
</Modal>
```

### Implementation

```html
<!-- resources/components/Modal/Modal.stx -->
<script client>
const isOpen = state(false)

function close() {
  isOpen.set(false)
}

// Provide context to child components
provide('modal', {
  isOpen,
  close,
})
</script>

<template>
  <div @show="isOpen()" class="fixed inset-0 flex items-center justify-center bg-black/50" @click.self="close()">
    <div class="bg-white rounded-xl shadow-xl" role="dialog" aria-modal="true">
      <slot />
    </div>
  </div>
</template>
```

```html
<!-- resources/components/Modal/ModalHeader.stx -->
<template>
  <header class="flex items-center justify-between p-4 border-b border-neutral-200">
    <slot />
  </header>
</template>

<!-- resources/components/Modal/ModalTitle.stx -->
<template>
  <h2 class="font-semibold text-lg">
    <slot />
  </h2>
</template>

<!-- resources/components/Modal/ModalClose.stx -->
<script client>
const modal = useStore('modal')
</script>

<template>
  <button type="button" class="text-neutral-500 hover:text-neutral-800" aria-label="Close" @click="modal.close()">
    &times;
  </button>
</template>
```

## Composable Functions

### Small, Focused Functions

Write functions that do one thing well:

```typescript
// Bad: Monolithic function
function processUser(user: User, options: ProcessOptions) {
  // validate, transform, format, persist - all in one
}

// Good: Composable functions
function validateUser(user: User): ValidationResult { ... }
function transformUser(user: User): TransformedUser { ... }
function formatUserForDisplay(user: User): DisplayUser { ... }
function persistUser(user: User): Promise<User> { ... }

// Compose as needed
const result = pipe(
  validateUser,
  transformUser,
  formatUserForDisplay
)(user)
```

### Function Composition

Create utilities for composition:

```typescript
// functions/compose.ts

/**

 * Compose functions from right to left

 */
export function compose<T>(...fns: Array<(arg: T) => T>): (arg: T) => T {
  return (arg: T) => fns.reduceRight((acc, fn) => fn(acc), arg)
}

/**

 * Pipe functions from left to right

 */
export function pipe<T>(...fns: Array<(arg: T) => T>): (arg: T) => T {
  return (arg: T) => fns.reduce((acc, fn) => fn(acc), arg)
}

/**

 * Async pipe for promise-returning functions

 */
export function pipeAsync<T>(
  ...fns: Array<(arg: T) => T | Promise<T>>
): (arg: T) => Promise<T> {
  return async (arg: T) => {
    let result = arg
    for (const fn of fns) {
      result = await fn(result)
    }
    return result
  }
}
```

### Usage

```typescript
import { pipe, pipeAsync } from 'my-library'

// Sync composition
const processName = pipe(
  trim,
  lowercase,
  capitalize
)

processName('  JOHN DOE  ') // 'John doe'

// Async composition
const processUser = pipeAsync(
  validateUser,
  enrichUserData,
  saveUser
)

await processUser(userData)
```

## Composable Hooks

### Building Block Hooks

Create small hooks that combine:

```typescript
// Primitive composables using STX signals
import { derived, state, type Signal } from '@stacksjs/stx'

function useBoolean(initial = false) {
  const value = state(initial)
  const setTrue = () => value.set(true)
  const setFalse = () => value.set(false)
  const toggle = () => value.update(current => !current)
  return { value, setTrue, setFalse, toggle }
}

function useArray<T>(initial: T[] = []) {
  const array = state<T[]>(initial)
  const push = (item: T) => array.update(items => [...items, item])
  const remove = (index: number) => array.update(items => items.filter((_, i) => i !== index))
  const clear = () => array.set([])
  return { array, push, remove, clear }
}

function useMap<K, V>(initial?: Map<K, V>) {
  const map = state(new Map<K, V>(initial))
  const set = (key: K, value: V) => map.update((prev) => {
    const next = new Map(prev)
    next.set(key, value)
    return next
  })
  const remove = (key: K) => map.update((prev) => {
    const next = new Map(prev)
    next.delete(key)
    return next
  })
  return { map, set, remove }
}
```

### Composed Hooks

Build complex composables from primitives:

```typescript
// Composed from primitives
function useSelection<T>(items: Signal<T[]>) {
  const selectedIndex = state(-1)
  const { value: isOpen, setTrue: open, setFalse: close } = useBoolean()

  const selectedItem = derived(() =>
    selectedIndex() >= 0 ? items()[selectedIndex()] : null
  )

  function select(index: number) {
    selectedIndex.set(index)
    close()
  }

  function next() {
    selectedIndex.update(i => Math.min(i + 1, items().length - 1))
  }

  function previous() {
    selectedIndex.update(i => Math.max(i - 1, 0))
  }

  return {
    selectedIndex,
    selectedItem,
    isOpen,
    open,
    close,
    select,
    next,
    previous,
  }
}
```

## Reactive Composition

### Mouse Tracking with `useMouse`

Use STX's built-in reactive composables instead of wiring global listeners by hand:

```html
<!-- resources/components/CursorIndicator.stx -->
<script client>
const { x, y } = useMouse()
</script>

<template>
  <div class="fixed pointer-events-none text-xs font-mono">
    <span @text="`${x()}, ${y()}`">0, 0</span>
  </div>
</template>
```

### Data Loading with `useQuery`

```html
<!-- resources/components/UserProfile.stx -->
<script client>
const { data, loading, error, refetch } = useQuery('/api/me')
</script>

<template>
  <div>
    <p @show="loading()">Loading...</p>
    <p @show="error()" class="text-red-600" @text="error()?.message"></p>
    <div @show="data()">
      <h2 @text="data()?.name"></h2>
      <button type="button" @click="refetch()">Refresh</button>
    </div>
  </div>
</template>
```

## Configuration Objects

### Options Pattern

Allow flexible configuration:

```typescript
interface TableOptions<T> {
  columns: Column<T>[]
  data: T[]
  // Optional with defaults
  sortable?: boolean
  filterable?: boolean
  paginated?: boolean
  pageSize?: number
  // Render callbacks
  renderCell?: (value: unknown, row: T, column: Column<T>) => string
  renderHeader?: (column: Column<T>) => string
}

function useTable<T>(options: TableOptions<T>) {
  const {
    columns,
    data,
    sortable = true,
    filterable = false,
    paginated = false,
    pageSize = 10,
  } = options

  // Implementation
}
```

### Builder Pattern

For complex configurations:

```typescript
class QueryBuilder<T> {
  private query: QueryConfig = {}

  where(field: keyof T, op: Operator, value: any): this {
    this.query.where = [...(this.query.where || []), { field, op, value }]
    return this
  }

  orderBy(field: keyof T, direction: 'asc' | 'desc' = 'asc'): this {
    this.query.orderBy = { field, direction }
    return this
  }

  limit(count: number): this {
    this.query.limit = count
    return this
  }

  build(): Query<T> {
    return new Query(this.query)
  }
}

// Usage
const query = new QueryBuilder<User>()
  .where('age', '>', 18)
  .where('status', '=', 'active')
  .orderBy('name')
  .limit(10)
  .build()
```

## Best Practices

### 1. Single Responsibility

Each piece should do one thing:

```typescript
// Good: Single responsibility
function formatDate(date: Date): string { ... }
function parseDate(str: string): Date { ... }
function isValidDate(date: Date): boolean { ... }

// Bad: Mixed responsibilities
function handleDate(input: Date | string, format?: boolean): Date | string { ... }
```

### 2. Consistent Interfaces

Similar functions should have similar signatures:

```typescript
// Good: Consistent pattern
function useLocalStorage<T>(key: string, initial: T): Ref<T>
function useSessionStorage<T>(key: string, initial: T): Ref<T>
function useIndexedDB<T>(key: string, initial: T): Ref<T>

// All return { value, set, remove }
```

### 3. Sensible Defaults

Work out of the box:

```typescript
function useDebounce<T>(
  value: Ref<T>,
  delay = 300  // Sensible default
): Ref<T>
```

### 4. Type Safety

Full TypeScript support:

```typescript
function pick<T, K extends keyof T>(obj: T, keys: K[]): Pick<T, K> {
  const result = {} as Pick<T, K>
  keys.forEach(key => result[key] = obj[key])
  return result
}

// Type-safe usage
const user = { name: 'John', age: 30, email: 'john@example.com' }
const picked = pick(user, ['name', 'email'])
// Type: { name: string; email: string }
```

## Related

* [Components](/guide/libraries/components) - Component patterns
* [Functions](/guide/libraries/functions) - Function libraries
* [Composability Design](/guide/composability) - Design principles
