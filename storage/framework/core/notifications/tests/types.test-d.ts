import type { QueueConnectionName } from '@stacksjs/queue'
import type {
  ChatNotificationDriver,
  ChatTransport,
  DatabaseNotificationDriver,
  EmailNotificationDriver,
  EmailTransport,
  NotificationRecipient,
  QueuedNotificationDispatch,
  SmsNotificationDriver,
  SmsTransport,
} from '../src/index'
import {
  configuredChatDriver,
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

type _All = [
  _ChatDriver,
  _SmsDriver,
  _ConfiguredChat,
  _QueuedConn,
  _EmailRet,
  _ChatRet,
  _SmsRet,
  _DbRet,
]
export type { _All }
