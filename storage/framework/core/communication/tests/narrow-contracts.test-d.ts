import type { NotificationOptions, SmsSendOptions } from '../src/index'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// NotificationOptions.data and SmsSendOptions.templateData are Record<string, unknown>, never any
export type _NotificationDataNotAny = AssertTrue<IsAny<NonNullable<NotificationOptions['data']>[string]> extends false ? true : false>
export type _SmsTemplateDataNotAny = AssertTrue<IsAny<NonNullable<SmsSendOptions['templateData']>[string]> extends false ? true : false>
