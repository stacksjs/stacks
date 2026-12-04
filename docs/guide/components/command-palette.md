---
title: Command Palette
description: Keyboard-first command palette built with STX signals and keyboard shortcuts.
---

# Command Palette

Build a `⌘K` / `Ctrl+K` command palette in STX using reactive `state`, `derived`, and `useEventListener` — all auto-imported in client scripts.

## Example

```html
<script client>
const open = state(false)
const query = state('')

const actions = [
  { label: 'Go to Dashboard', href: '/dashboard' },
  { label: 'View Documentation', href: '/docs' },
  { label: 'Create New Post', href: '/posts/new' },
]

const filtered = derived(() => {
  const q = query().trim().toLowerCase()
  return q ? actions.filter(a => a.label.toLowerCase().includes(q)) : actions
})

useEventListener('keydown', (event: KeyboardEvent) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    open.set(!open())
  }
  else if (event.key === 'Escape' && open()) {
    open.set(false)
  }
})
</script>

@if (open())
  <div role="dialog" aria-modal="true" class="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-6">
    <div class="w-full max-w-lg rounded-xl bg-white p-4 shadow-xl dark:bg-neutral-900">
      <input
        type="search"
        placeholder="Type a command..."
        class="w-full rounded-lg border px-3 py-2 text-sm"
        @input="(e) => query.set(e.target.value)"
      >
      <ul class="mt-3 divide-y">
        @foreach (filtered() as action)
          <li>
            <a href="{{ action.href }}" class="block px-3 py-2 text-sm hover:bg-neutral-100">
              {{ action.label }}
            </a>
          </li>
        @endforeach
      </ul>
    </div>
  </div>
@endif
```
