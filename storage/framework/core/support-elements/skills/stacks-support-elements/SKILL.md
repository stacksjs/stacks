---
name: stacks-support-elements
description: Framework-independent HQ.support web components (`@stacksjs/support-elements`) compiled from stx with hosted Shadow DOM controller, locale/RTL helpers, and custom element tags.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, Stacks framework (`@stacksjs/support-elements`)
allowed-tools: Read, Glob, Grep, Edit, Write, Bash
---

# Stacks Support Elements

`@stacksjs/support-elements` ships the embeddable browser custom elements and hosted ESM controller for HQ.support (`stacks-support`), compiled from stx templates so any web page or framework can mount support widgets without pulling in Stacks server packages.

Use `stacks-support` for backend ticket workflows, SLA rules, webhooks, and `config/support.ts`.

## Exports

```ts
import {
  createSupport,
  messengerDate,
  messengerDirection,
  messengerLocale,
  messengerText,
  support,
  supportElementTags,
  supportLayoutCss,
} from '@stacksjs/support-elements'
```

### Custom Element Tags (`supportElementTags`)

- `hq-support-help-search`
- `hq-support-launcher`
- `hq-support-messenger`
- `hq-support-ticket-form`
- `hq-support-ticket-status`

## Mounting the Hosted Messenger Controller

```ts
import { createSupport } from '@stacksjs/support-elements'

const widget = createSupport({ container: document.body })

const unsubscribe = widget.on('unread', (event) => {
  console.log('Unread count:', (event as CustomEvent).detail?.count)
})

await widget.boot({
  endpoint: 'https://support.example.com',
  project: 'proj_public_123',
  sessionToken: signedCustomerToken,
  locale: 'en',
  nonce: cspNonce,
  resumeAnonymousSession: true,
})

widget.open()
await widget.track('checkout_failed', { plan: 'pro' })
await widget.update({ locale: 'de' })

// Clean up DOM, Shadow DOM host, and event listeners on unmount
unsubscribe()
widget.shutdown()
```

## Locale & RTL Helpers

```ts
import { messengerDate, messengerDirection, messengerLocale, messengerText } from '@stacksjs/support-elements'

const locale = messengerLocale('ar') // 'en' | 'de' | 'ar'
const dir = messengerDirection(locale) // 'rtl' for 'ar', 'ltr' otherwise
const label = messengerText(locale, 'launcher.label')
const formatted = messengerDate(locale, '2026-04-01T12:00:00Z')
```

## Gotchas

- **Supported locales only:** `messengerLocale()` accepts `'en'`, `'de'`, or `'ar'` (defaulting undefined to `'en'`) and throws on unsupported codes. Arabic (`'ar'`) automatically sets `dir="rtl"` on the host element.
- **Tokens never touch HTML attributes:** Customer `sessionToken` values are passed directly into `instance.boot()` / `instance.update()` and are never serialized into markup or DOM attributes.
- **Boot before calling methods:** Calling `open()`, `close()`, `update()`, or `track()` before `boot()` resolves throws `'Boot support before using this method.'`.
- **CSP nonce support:** Pass `nonce` in `SupportBootOptions` so the injected Shadow DOM `<style>` tag complies with strict Content Security Policies.
- **Always call `shutdown()` on unmount:** Each `createSupport()` controller owns its Shadow DOM container, focus-restoration state, Escape-key handler, and event listeners.
- **Related skills:** `stacks-support`, `stacks-i18n`, `stacks-stx`.
