---
title: Components
description: "Stacks provides a powerful component system for building reusable UI elements. Components in Stacks use a STX-like syntax with TypeScript support, compiled..."
---
# Components

Stacks provides a powerful component system for building reusable UI elements. Components in Stacks use a STX-like syntax with TypeScript support, compiled through the Stacks templating engine.

## Overview

The component system helps you:

- **Build reusable UI** - Create modular, composable interfaces
- **Maintain consistency** - Shared components ensure UI uniformity
- **Type-safe props** - Full TypeScript support for component APIs
- **Scoped styles** - CSS isolated to components

## Quick Start

### Creating a Component

Components live in `resources/components/`:

```html
<!-- resources/components/Button.stx -->
<script>
interface Props {
  variant?: 'primary' | 'secondary' | 'danger'
  size?: 'sm' | 'md' | 'lg'
  disabled?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  variant: 'primary',
  size: 'md',
  disabled: false,
})

const emit = defineEmits<{
  click: [event: MouseEvent]
}>()
</script>

<template>
  <button
    class="rounded-md font-medium cursor-pointer transition-all duration-150 disabled:opacity-50 disabled:cursor-not-allowed"
    :class="[
      props.variant === 'secondary' ? 'bg-gray-500 text-white' : props.variant === 'danger' ? 'bg-red-500 text-white' : 'bg-blue-500 text-white',
      props.size === 'sm' ? 'px-2 py-1 text-sm' : props.size === 'lg' ? 'px-4 py-2 text-lg' : 'px-3 py-2 text-base',
    ]"
    :disabled="props.disabled"
    @click="emit('click', $event)"
  >
    <slot />
  </button>
</template>
```

### Using Components

```html
<!-- resources/views/pages/index.stx -->
<template>
  <div class="container">
    <Button variant="primary" @click="handleClick">
      Click Me
    </Button>

    <Button variant="secondary" size="sm">
      Small Button
    </Button>

    <Button variant="danger" :disabled="isLoading">
      Delete
    </Button>
  </div>
</template>

<script>
import { ref } from '@stacksjs/stx'

const isLoading = ref(false)

function handleClick(event: MouseEvent) {
  console.log('Button clicked!', event)
}
</script>
```

## Component Props

### Defining Props

```html
<script>
// Simple props
const props = defineProps<{
  title: string
  count: number
  active: boolean
}>()

// With defaults
interface Props {
  title: string
  count?: number
  active?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  count: 0,
  active: false,
})
</script>
```

### Complex Props

```html
<script>
interface User {
  id: number
  name: string
  email: string
  avatar?: string
}

interface Props {
  user: User
  permissions: string[]
  config: Record<string, unknown>
}

const props = defineProps<Props>()
</script>

<template>
  <div class="user-card">
    <img :src="props.user.avatar ?? '/default-avatar.png'" />
    <h3>{{ props.user.name }}</h3>
    <p>{{ props.user.email }}</p>
  </div>
</template>
```

### Prop Validation

```html
<script>
const props = defineProps({
  // Required string
  title: {
    type: String,
    required: true,
  },
  // Number with default
  count: {
    type: Number,
    default: 0,
  },
  // Enum-like validation
  status: {
    type: String,
    validator: (value: string) => {
      return ['pending', 'active', 'completed'].includes(value)
    },
  },
})
</script>
```

## Component Events

### Emitting Events

```html
<script>
// Define emitted events with types
const emit = defineEmits<{
  'update:modelValue': [value: string]
  'submit': [data: FormData]
  'cancel': []
}>()

function handleSubmit() {
  const formData = new FormData()
  emit('submit', formData)
}

function handleCancel() {
  emit('cancel')
}
</script>

<template>
  <form @submit.prevent="handleSubmit">
    <input
      :value="modelValue"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
    />
    <button type="submit">Submit</button>
    <button type="button" @click="handleCancel">Cancel</button>
  </form>
</template>
```

### v-model Support

```html
<!-- Input.stx -->
<script>
const props = defineProps<{
  modelValue: string
  placeholder?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()
</script>

<template>
  <input
    :value="props.modelValue"
    :placeholder="props.placeholder"
    @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
  />
</template>

<!-- Usage -->
<template>
  <Input :model="searchQuery" placeholder="Search..." />
</template>
```

## Slots

### Default Slot

```html
<!-- Card.stx -->
<template>
  <div class="card">
    <slot />
  </div>
</template>

<!-- Usage -->
<Card>
  <h2>Card Title</h2>
  <p>Card content goes here.</p>
</Card>
```

### Named Slots

```html
<!-- Modal.stx -->
<template>
  <div class="modal">
    <header class="modal-header">
      <slot name="header">
        Default Header
      </slot>
    </header>

    <main class="modal-body">
      <slot />
    </main>

    <footer class="modal-footer">
      <slot name="footer">
        <button @click="$emit('close')">Close</button>
      </slot>
    </footer>
  </div>
</template>

<!-- Usage -->
<Modal @close="handleClose">
  <template #header>
    <h2>Custom Header</h2>
  </template>

  <p>Modal content here.</p>

  <template #footer>
    <Button @click="save">Save</Button>
    <Button variant="secondary" @click="cancel">Cancel</Button>
  </template>
</Modal>
```

### Scoped Slots

```html
<!-- DataList.stx -->
<script>
interface Props {
  items: any[]
}

const props = defineProps<Props>()
</script>

<template>
  <ul class="data-list">
    @foreach(props.items as item, index)
      <li>
        <slot :item="item" :index="index">
          {{ item }}
        </slot>
      </li>
    @endforeach
  </ul>
</template>

<!-- Usage -->
<DataList :items="users">
  <template #default="{ item: user, index }">
    <span>{{ index + 1 }}. {{ user.name }} ({{ user.email }})</span>
  </template>
</DataList>
```

## Composition

### Using Composables

```html
<script>
import { useAuth } from '@/composables/useAuth'
import { useFetch } from '@/composables/useFetch'

const { user, isAuthenticated, logout } = useAuth()
const { data: posts, loading, error, refresh } = useFetch('/api/posts')
</script>

<template>
  @if(isAuthenticated)
    <div>
      <p>Welcome, {{ user.name }}</p>
      <button @click="logout">Logout</button>

      @if(loading)
        <div>Loading posts...</div>
      @elseif(error)
        <div>Error: {{ error.message }}</div>
      @else
        <ul>
          @foreach(posts as post)
            <li>{{ post.title }}</li>
          @endforeach
        </ul>
      @endif
    </div>
  @endif
</template>
```

### Creating Composables

```typescript
// composables/useCounter.ts
import { computed, ref } from '@stacksjs/stx'

export function useCounter(initial = 0) {
  const count = ref(initial)

  const doubled = computed(() => count.value * 2)

  function increment() {
    count.value++
  }

  function decrement() {
    count.value--
  }

  function reset() {
    count.value = initial
  }

  return {
    count,
    doubled,
    increment,
    decrement,
    reset,
  }
}
```

## Component Patterns

### Container/Presenter Pattern

```html
<!-- UserListContainer.stx (Smart Component) -->
<script>
import { onMounted, ref } from '@stacksjs/stx'
import UserList from './UserList.stx'

const users = ref([])
const loading = ref(true)

onMounted(async () => {
  users.value = await fetchUsers()
  loading.value = false
})
</script>

<template>
  <UserList :users="users" :loading="loading" />
</template>

<!-- UserList.stx (Presentational Component) -->
<script>
interface User {
  id: number
  name: string
}

defineProps<{
  users: User[]
  loading: boolean
}>()
</script>

<template>
  @if(loading)
    <div>Loading...</div>
  @else
    <ul>
      @foreach(users as user)
        <li>{{ user.name }}</li>
      @endforeach
    </ul>
  @endif
</template>
```

### Compound Components

```html
<!-- Tabs.stx -->
<script>
import { provide, ref } from '@stacksjs/stx'

const activeTab = ref(0)

provide('tabs', {
  activeTab,
  setActiveTab: (index: number) => {
    activeTab.value = index
  },
})
</script>

<template>
  <div class="tabs">
    <slot />
  </div>
</template>

<!-- TabList.stx -->
<template>
  <div class="tab-list" role="tablist">
    <slot />
  </div>
</template>

<!-- Tab.stx -->
<script>
import { inject } from '@stacksjs/stx'

const props = defineProps<{ index: number }>()
const { activeTab, setActiveTab } = inject('tabs')
</script>

<template>
  <button
    :class="['tab', { active: activeTab === props.index }]"
    @click="setActiveTab(props.index)"
  >
    <slot />
  </button>
</template>

<!-- TabPanels.stx -->
<script>
import { inject } from '@stacksjs/stx'
const { activeTab } = inject('tabs')
</script>

<template>
  <div class="tab-panels">
    <slot :activeTab="activeTab" />
  </div>
</template>

<!-- Usage -->
<Tabs>
  <TabList>
    <Tab :index="0">Profile</Tab>
    <Tab :index="1">Settings</Tab>
    <Tab :index="2">Notifications</Tab>
  </TabList>

  <TabPanels>
    <div :show="activeTab() === 0">Profile content</div>
    <div :show="activeTab() === 1">Settings content</div>
    <div :show="activeTab() === 2">Notifications content</div>
  </TabPanels>
</Tabs>
```

## Styling Components

### Utility Classes with ts-css

Stacks uses **ts-css** utility classes directly in templates instead of component-scoped `<style>` blocks:

```html
<template>
  <div class="p-4 rounded-lg shadow-sm bg-white">
    <h2 class="text-xl font-semibold mb-2">{{ title }}</h2>
  </div>
</template>
```

### Theme Tokens & CSS Variables

Define reusable design tokens in `config/css.ts` and reference them via utility classes or CSS variables:

```ts
// config/css.ts
export default {
  theme: {
    colors: {
      primary: '#3b82f6',
      secondary: '#6b7280',
    },
  },
}
```

### Dynamic Classes

```html
<template>
  <div
    :class="[
      'alert',
      `alert-${type}`,
      { 'alert-dismissible': dismissible }
    ]"
  >
    <slot />
  </div>
</template>
```

## Best Practices

### DO

- **Keep components focused** - One responsibility per component
- **Use TypeScript** - Type props and emits for safety
- **Document props** - Use JSDoc comments for complex props
- **Use slots wisely** - Provide flexibility without complexity
- **Scope styles** - Prevent CSS leaks

### DON'T

- **Don't mutate props** - Use events to communicate changes
- **Don't over-abstract** - Start simple, extract when needed
- **Don't deeply nest** - Flatten component hierarchies
- **Don't use `any`** - Proper types catch bugs early

## Related Documentation

- **[Views](/basics/views)** - Page templates
- **[Functions](/basics/functions)** - Shared logic and composables under `resources/functions`
- **[Styling](/basics/views#styling)** - CSS and styling guide
- **[State Management](/basics/views#events-and-state)** - Managing component state
