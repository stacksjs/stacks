import type { SettingsCustomSchema, SettingsRecord, SettingsStore, SettingsUpdateAction } from '../src'
import { defineSettings, Settings } from '../src'

declare module '../src/index' {
  interface SettingsRegistry {
    mail: {
      from: string
      port: number
      tls: boolean
    }
  }
}

type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export async function typedSettingsChecks(store: SettingsStore): Promise<void> {
  const from = await Settings.get('mail', 'from')
  const port = await Settings.get('mail', 'port')
  const allMail = await Settings.all('mail')
  const updated = await Settings.set('mail', { port: 587, tls: true })
  await Settings.forget('mail', 'tls')

  // eslint-disable-next-line pickier/no-unused-vars
  type FromIsString = Assert<Equal<typeof from, string>>
  // eslint-disable-next-line pickier/no-unused-vars
  type PortIsNumber = Assert<Equal<typeof port, number>>
  // eslint-disable-next-line pickier/no-unused-vars
  type AllMailShape = Assert<Equal<typeof allMail, { from: string, port: number, tls: boolean }>>
  // eslint-disable-next-line pickier/no-unused-vars
  type UpdatedShape = Assert<Equal<typeof updated, { from: string, port: number, tls: boolean }>>

  // @ts-expect-error `mail` group has no `typo` key
  await Settings.get('mail', 'typo')
  // @ts-expect-error `mail.port` is number, not string
  await Settings.set('mail', { port: '587' })
  // @ts-expect-error `mail` group has no `ghost` key
  await Settings.forget('mail', 'ghost')

  // Tenant-scoped definitions require `{ tenantId }` at compile time
  const tenantGroup = defineSettings('billing', {
    schema: {
      currency: { type: 'string', default: 'USD', enum: ['USD', 'EUR'] as const },
      seats: { type: 'number', default: 5 },
    },
    tenantScoped: true,
  })
  const currency = await Settings.get(tenantGroup, 'currency', { tenantId: 't-1' })
  const allTenant = await Settings.all(tenantGroup, { tenantId: 't-1' })
  await Settings.set(tenantGroup, { seats: 10 }, { tenantId: 't-1' })
  await Settings.forget(tenantGroup, 'seats', { tenantId: 't-1' })

  // eslint-disable-next-line pickier/no-unused-vars
  type CurrencyUnion = Assert<Equal<typeof currency, 'USD' | 'EUR'>>
  // eslint-disable-next-line pickier/no-unused-vars
  type TenantScopedLiteral = Assert<Equal<typeof tenantGroup.tenantScoped, true>>

  // @ts-expect-error tenantScoped: true requires { tenantId }
  await Settings.all(tenantGroup)
  // @ts-expect-error tenantScoped: true requires { tenantId }
  await Settings.get(tenantGroup, 'currency')
  // @ts-expect-error tenantScoped: true requires { tenantId }
  await Settings.set(tenantGroup, { seats: 2 })
  // @ts-expect-error tenantScoped: true requires { tenantId }
  await Settings.forget(tenantGroup, 'seats')

  // Non-tenant-scoped definitions keep options optional
  const globalGroup = defineSettings('site', {
    schema: { title: { type: 'string', default: 'Stacks' } },
  })
  const title = await Settings.get(globalGroup, 'title')
  await Settings.forget(globalGroup)

  // Readonly records accepted by store.setMany and discriminated custom validate
  const roRecords: readonly SettingsRecord[] = [] as const
  await store.setMany(roRecords)
  const customSchema: SettingsCustomSchema<{ ok: boolean }> = {
    defaults: { ok: true },
    validate: () => ({ valid: true, data: { ok: true } }),
  }
  const action: SettingsUpdateAction = 'set'

  // Unregistered dynamic group names still work via fallback overloads
  const dynamicVal = await Settings.get<string>('dynamic_group', 'label')
  await Settings.set('dynamic_group', { label: 'ok' })

  void [from, port, allMail, updated, dynamicVal, currency, allTenant, title, customSchema, action]
}
