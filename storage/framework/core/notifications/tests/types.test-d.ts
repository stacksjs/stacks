import type { QueueConnectionName } from '@stacksjs/queue'
import type {
  Alert,
  AlertDestinations,
  BroadcastNotificationResult,
  BuiltinNotificationLocale,
  ChatNotificationDriver,
  ChatTransport,
  DatabaseNotificationDriver,
  EmailNotificationDriver,
  EmailTransport,
  NotificationCategory,
  NotificationDeliveryStatus,
  NotificationLocale,
  NotificationRecipient,
  NotifyResult,
  ParsedUnsubscribeToken,
  QueuedNotificationDispatch,
  SmsNotificationDriver,
  SmsTransport,
  UserNotificationChannel,
  WebhookOwner,
  WebhookOwnerType,
} from '../src/index'
import {
  configuredChatDriver,
  filterChannelsByPreferences,
  Notification,
  notificationChannel,
  notify,
  notifyLater,
  notifyQueue,
  useChat,
  useEmail,
  useNotification,
  useSMS,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Named driver unions
type _ChatDriver = Expect<Equal<ChatNotificationDriver, 'slack' | 'discord' | 'teams'>>
type _SmsDriver = Expect<Equal<SmsNotificationDriver, 'twilio' | 'vonage'>>
type _ConfiguredChat = Expect<Equal<ReturnType<typeof configuredChatDriver>, ChatNotificationDriver | undefined>>
type _QueuedConn = Expect<Equal<QueuedNotificationDispatch['connection'], QueueConnectionName | undefined>>
type _DeliveryStatus = Expect<Equal<NotificationDeliveryStatus, 'sent' | 'failed'>>
type _UnsubCategory = Expect<Equal<ParsedUnsubscribeToken['category'], NotificationCategory>>
type _OwnerType = Expect<Equal<WebhookOwner['type'], WebhookOwnerType>>

// Discriminated BroadcastNotificationResult
declare const broadcastRes: BroadcastNotificationResult

if (broadcastRes.delivered) {
  const _noReason: undefined = broadcastRes.reason
  void _noReason
}
else {
  const _reason: string = broadcastRes.reason
  void _reason
}

// Template-literal user notification channel
const _userCh: UserNotificationChannel = notificationChannel(42)
const _alert: Alert = { title: 'Disk full', detail: ['99% used'] as const, fields: { host: 'web-1' } as const }
const _dest: AlertDestinations = { email: ['ops@example.com'] as const }
const _owner: WebhookOwner = { type: 'team', id: 7 }
void [_userCh, _alert, _dest, _owner]

const _emailDriver: EmailNotificationDriver = 'postmark'
const _customEmailDriver: EmailNotificationDriver = 'custom-smtp'
void _emailDriver
void _customEmailDriver

// useNotification overloads narrow the exact transport return type per channel
const _getEmail = () => useNotification('email', 'ses')
const _getChat = () => useNotification('chat', 'slack')
const _getSms = () => useNotification('sms', 'twilio')
const _getDb = () => useNotification('database')

type _EmailRet = Expect<Equal<ReturnType<typeof _getEmail>, EmailTransport>>
type _ChatRet = Expect<Equal<ReturnType<typeof _getChat>, ChatTransport>>
type _SmsRet = Expect<Equal<ReturnType<typeof _getSms>, SmsTransport>>
type _DbRet = Expect<Equal<ReturnType<typeof _getDb>, typeof DatabaseNotificationDriver>>

// Recipient accepts readonly chatRecipient and pushTokens
const _recipient: NotificationRecipient = {
  chatDriver: 'discord',
  chatRecipient: ['#ops', '#alerts'] as const,
  pushTokens: ['ExponentPushToken[abc]'] as const,
}
void _recipient

// Direct helpers stay narrowed
const _direct = () => [useChat('teams'), useEmail('resend'), useSMS('vonage')]
void _direct

// notify / notifyQueue / notifyLater preserve the passed channel literal union
const _defaultNotify = () => notify(_recipient, { body: 'hi', data: { id: 1 } as const, headers: { 'X-Test': '1' } as const })
const _multiNotify = () => notify(_recipient, { body: 'hi' }, ['email', 'sms'])
const _queuedNotify = () => notifyQueue(_recipient, { body: 'hi' }, ['push'])
const _laterNotify = () => notifyLater(60, _recipient, { body: 'hi' }, ['database', 'broadcast'])
const _facadeNotify = () => Notification.send(_recipient, { body: 'hi' }, ['chat'])
const _filteredChannels = () => filterChannelsByPreferences(1, ['email', 'sms'] as const, 'marketing')

type _DefaultNotifyRet = Expect<Equal<Awaited<ReturnType<typeof _defaultNotify>>, NotifyResult<'email'>[]>>
type _MultiNotifyRet = Expect<Equal<Awaited<ReturnType<typeof _multiNotify>>, NotifyResult<'email' | 'sms'>[]>>
type _QueuedNotifyRet = Expect<Equal<Awaited<ReturnType<typeof _queuedNotify>>, NotifyResult<'push'>[]>>
type _LaterNotifyRet = Expect<Equal<Awaited<ReturnType<typeof _laterNotify>>, NotifyResult<'database' | 'broadcast'>[]>>
type _FacadeNotifyRet = Expect<Equal<Awaited<ReturnType<typeof _facadeNotify>>, NotifyResult<'chat'>[]>>
type _FilteredRet = Expect<Equal<Awaited<ReturnType<typeof _filteredChannels>>, Array<'email' | 'sms'>>>

// Locale and category unions preserve known literals while accepting custom strings
type _BuiltinLocale = Expect<Equal<BuiltinNotificationLocale, 'en' | 'de'>>
const _loc: NotificationLocale = 'de'
const _customLoc: NotificationLocale = 'fr-CA'
const _cat: NotificationCategory = 'marketing'
const _customCat: NotificationCategory = 'product-updates'
void _loc
void _customLoc
void _cat
void _customCat

type _All = [
  _ChatDriver,
  _SmsDriver,
  _ConfiguredChat,
  _QueuedConn,
  _DeliveryStatus,
  _UnsubCategory,
  _OwnerType,
  _EmailRet,
  _ChatRet,
  _SmsRet,
  _DbRet,
  _DefaultNotifyRet,
  _MultiNotifyRet,
  _QueuedNotifyRet,
  _LaterNotifyRet,
  _FacadeNotifyRet,
  _FilteredRet,
  _BuiltinLocale,
]
export type { _All }
