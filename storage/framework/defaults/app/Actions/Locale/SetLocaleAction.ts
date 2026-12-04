import { existsSync } from 'node:fs'
import { Action } from '@stacksjs/actions/runtime'
import { createLocaleSwitchResponse } from '@stacksjs/i18n'
import { siteConfigPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'

async function loadSiteI18n(): Promise<{ locales: string[], defaultLocale: string } | null> {
  const sitePath = siteConfigPath()
  if (!existsSync(sitePath))
    return null

  try {
    const mod = await import(sitePath)
    const site = mod.default ?? mod.config
    const i18n = site?.i18n
    if (!i18n?.locales?.length)
      return null

    return {
      locales: i18n.locales,
      defaultLocale: i18n.defaultLocale ?? i18n.locales[0],
    }
  }
  catch {
    return null
  }
}

export default new Action({
  name: 'SetLocaleAction',
  description: 'Switch locale via cookie and STX-style path redirect',
  method: 'GET',

  async handle(request: RequestInstance) {
    const fromSite = await loadSiteI18n()
    if (fromSite) {
      return createLocaleSwitchResponse(request as unknown as Request, String(request.param('locale') ?? ''), fromSite)
    }

    const { getAvailableLocales } = await import('@stacksjs/i18n')
    const { config } = await import('@stacksjs/config')
    const app = (config as { app?: { locale?: string } }).app
    const locales = getAvailableLocales()
    if (!locales.length) {
      return response.redirect('/')
    }

    return createLocaleSwitchResponse(request as unknown as Request, String(request.param('locale') ?? ''), {
      locales,
      // `locales[0]` is `string | undefined` under noUncheckedIndexedAccess,
      // and this list is never empty by construction - but say so.
      defaultLocale: app?.locale ?? locales[0] ?? 'en',
    })
  },
})
