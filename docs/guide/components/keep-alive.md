---
title: Keep Alive
description: Preserve client UI state across tab switches and visits with STX keptState.
---

# Keep Alive

In STX, preserve interactive state across view switches and page reloads with `keptState` and `cachedQuery` instead of keeping hidden DOM trees mounted in memory.

## Preserving Component State

`keptState` persists reactive signal values in `localStorage` scoped to the signed-in account:

```html
<script client>
const activeTab = keptState('dashboard:tab', 'overview')
const filter = keptState('dashboard:filter', '')
</script>

<div class="flex gap-2">
  <button type="button" @click="activeTab.set('overview')">Overview</button>
  <button type="button" @click="activeTab.set('activity')">Activity</button>
</div>
```

## Clearing Kept State on Sign-Out

Scope state to the active user and clear it when signing out:

```ts
setKeptScope(`user:${user.id}`)

// On sign-out:
flushKeptState()
forgetKeptState(`user:${user.id}`)
```

See [STX Package](/packages/stx) for the full signal and persistence API.
