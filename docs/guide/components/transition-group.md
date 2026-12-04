---
title: Transition Group
description: Animate lists and dynamically updated collections in STX templates.
---

# Transition Group

Combine STX reactive signals with CSS keyframe animations and `ts-css` utilities to animate items entering or leaving a list.

## Example

```html
<script client>
const items = state([
  { id: 1, text: 'Run ./buddy migrate' },
  { id: 2, text: 'Start ./buddy dev' },
])

function addItem() {
  const nextId = Date.now()
  items.set([...items(), { id: nextId, text: `Task #${items().length + 1}` }])
}

function removeItem(id: number) {
  items.set(items().filter(item => item.id !== id))
}
</script>

<button type="button" class="rounded-lg border px-3 py-1.5 text-sm" @click="addItem()">
  Add item
</button>

<ul class="mt-4 space-y-2">
  @foreach (items() as item)
    <li class="flex items-center justify-between rounded-lg border px-3 py-2 transition duration-200 motion-reduce:transition-none">
      <span>{{ item.text }}</span>
      <button type="button" class="text-xs text-rose-600" @click="removeItem({{ item.id }})">Remove</button>
    </li>
  @endforeach
</ul>
```
