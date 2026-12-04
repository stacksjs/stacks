---
title: Alert
description: Display contextual feedback messages and inline notices in STX templates.
---

# Alert

Display contextual status notices (`info`, `success`, `warning`, `error`) inside STX views or trigger interactive dialogs with `stxAlert`.

## Inline Alert Component

Place reusable alert markup in `resources/components/Alert.stx`:

```html
<script server>
const tone = props.tone ?? 'info'
const title = props.title ?? ''
const tones = {
  info: 'border-blue-200 bg-blue-50 text-blue-900',
  success: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  error: 'border-rose-200 bg-rose-50 text-rose-900',
}
</script>

<div role="alert" class="rounded-lg border p-4 {{ tones[tone] ?? tones.info }}">
  @if (title)
    <p class="font-semibold">{{ title }}</p>
  @endif
  <slot />
</div>
```

Use it directly in any view — components in `resources/components/` are auto-imported:

```html
<Alert tone="success" title="Saved">
  Your settings have been updated.
</Alert>
```

## Programmatic Alert Dialog

In client scripts, call the built-in `stxAlert` helper:

```html
<script client>
function notifyUser() {
  stxAlert('Your export is ready to download.')
}
</script>
```
