---
title: Teleport
description: Render overlays, modals, drawers, and toasts in the top layer of your STX app.
---

# Teleport

Use the built-in STX overlay helpers (`modal`, `drawer`, `toast`, `stxConfirm`) or the native HTML `<dialog>` / Popover API to render overlays above stacking contexts without manual DOM teleportation.

## Built-In Overlay Helpers

All overlay helpers are auto-imported in STX client scripts:

```html
<script client>
function openHelp() {
  modal.open({
    title: 'Keyboard Shortcuts',
    content: 'Press ⌘K to open the command palette.',
  })
}

function showSaved() {
  toast.success('Changes saved')
}
</script>

<button type="button" @click="openHelp()">Shortcuts</button>
<button type="button" @click="showSaved()">Save</button>
```

## Native Top-Layer Popovers

Modern browsers render `popover` attributes in the top layer automatically — no JavaScript required:

```html
<button type="button" popovertarget="account-menu">Account</button>
<div id="account-menu" popover class="rounded-xl border p-4 shadow-lg">
  <a href="/settings">Settings</a>
</div>
```
