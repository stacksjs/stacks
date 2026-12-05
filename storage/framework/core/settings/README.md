# @stacksjs/settings

Typed, schema-validated runtime settings for Stacks with transparent AES-GCM encryption at rest, cache-aside invalidation, optional tenant scoping, and redacted audit events.

## Quick Start

```ts
import { defineSettings, Settings } from '@stacksjs/settings'

export const SiteSettings = defineSettings('site', {
  schema: {
    name: { type: 'string', default: 'Stacks' },
    maintenanceMode: { type: 'boolean', default: false },
    webhookSecret: { type: 'string', default: '' },
  },
  encrypted: ['webhookSecret'],
  cacheTtl: 60_000,
})

await Settings.set(SiteSettings, { name: 'Acme', webhookSecret: 'whsec_123' })
const name = await Settings.get(SiteSettings, 'name') // 'Acme'
const all = await Settings.all(SiteSettings)
```
