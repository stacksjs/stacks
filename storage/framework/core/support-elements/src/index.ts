export { createSupport, default, support, supportLayoutCss } from './functions/loader'
export type { SupportBootOptions, SupportControllerOptions, SupportUpdateOptions } from './functions/loader'
export { messengerDirection, messengerLocale, messengerText, messengerDate } from './functions/messenger-locale'
export type { MessengerLocale } from './functions/messenger-locale'

export const supportElementTags = [
  'hq-support-help-search',
  'hq-support-launcher',
  'hq-support-messenger',
  'hq-support-ticket-form',
  'hq-support-ticket-status',
] as const
