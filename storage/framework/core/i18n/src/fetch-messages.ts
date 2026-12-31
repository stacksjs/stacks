import type { LocaleCode, MessageLoader, TranslationMessages } from './types'

/**
 * A `loadMessages` loader for catalogs served as JSON, such as the ones
 * `buddy lang:publish` writes. `{locale}` in the URL is replaced by the locale
 * being loaded. A 404 means the app does not have that language.
 */
export function fetchMessages(url: string, init?: RequestInit): MessageLoader {
  return async (locale: LocaleCode): Promise<TranslationMessages | undefined> => {
    const target = url.replaceAll('{locale}', encodeURIComponent(locale))
    const response = await fetch(target, init)
    if (response.status === 404) return undefined
    if (!response.ok) throw new Error(`${target} answered ${response.status}`)

    const messages: unknown = await response.json()
    if (!messages || typeof messages !== 'object' || Array.isArray(messages))
      throw new Error(`${target} is not a translation catalog`)

    return messages as TranslationMessages
  }
}
