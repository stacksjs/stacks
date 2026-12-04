---
title: Transition
description: Smoothly animate element state changes in STX templates with ts-css and reduced-motion support.
---

# Transition

Animate UI state changes in STX using CSS transitions via `ts-css` utility classes while respecting `prefers-reduced-motion`.

## Example

```html
<script client>
const open = state(false)
const reducedMotion = usePreferredReducedMotion()
</script>

<button type="button" @click="open.set(!open())">Toggle Details</button>

<div
  class="overflow-hidden transition-all duration-200 {{ open() ? 'max-h-96 opacity-100' : 'max-h-0 opacity-0' }}"
  aria-hidden="{{ !open() }}"
>
  <p class="pt-3 text-sm text-neutral-600">
    Additional configuration options appear smoothly when toggled.
  </p>
</div>
```

## Reduced Motion

Always respect users who prefer reduced motion with the built-in `usePreferredReducedMotion()` composable or the `motion-reduce:transition-none` utility class.
