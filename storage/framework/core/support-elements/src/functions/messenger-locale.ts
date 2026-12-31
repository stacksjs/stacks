import { createI18n, formatDateTime, isRTL } from '@stacksjs/i18n/client'
import ar from '../locales/ar.yml'
import de from '../locales/de.yml'
import en from '../locales/en.yml'

interface MessengerMessages {
  [key: string]: string | MessengerMessages
}

export type MessengerLocale = 'en' | 'de' | 'ar'
const messages: Record<MessengerLocale, MessengerMessages> = {
  en: en.messenger as MessengerMessages,
  de: de.messenger as MessengerMessages,
  ar: ar.messenger as MessengerMessages,
}
const translations = new Map<MessengerLocale, ReturnType<typeof createI18n>>()

export function messengerLocale(locale?: string): MessengerLocale {
  if (!locale) return 'en'
  if (Object.hasOwn(messages, locale)) return locale as MessengerLocale

  throw new Error('This messenger supports English (en), German (de), and Arabic (ar).')
}

export function messengerText(locale: MessengerLocale, key: string, values?: Record<string, string | number>): string {
  let translation = translations.get(locale)

  if (!translation) {
    translation = createI18n({ locale, fallbackLocale: 'en', messages })
    translations.set(locale, translation)
  }

  return translation.t(key, values)
}

export function messengerDirection(locale: MessengerLocale): 'rtl' | 'ltr' {
  return isRTL(locale) ? 'rtl' : 'ltr'
}

export function messengerDate(locale: MessengerLocale, timestamp: string): string {
  if (!timestamp) return ''

  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''

  return formatDateTime(date, 'medium', 'short', locale)
}
