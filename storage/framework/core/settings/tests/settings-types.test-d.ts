import { Settings } from '../src'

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

export async function typedSettingsChecks(): Promise<void> {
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

  // Unregistered dynamic group names still work via fallback overloads
  const dynamicVal = await Settings.get<string>('dynamic_group', 'label')
  await Settings.set('dynamic_group', { label: 'ok' })

  void [from, port, allMail, updated, dynamicVal]
}
