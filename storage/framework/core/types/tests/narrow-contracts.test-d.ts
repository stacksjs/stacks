import type { ChatOptions, ChatResult } from '../src/chat'
import type { CloudOptions } from '../src/cloud'
import type { CommandOptionsMap } from '../src/commands'
import type { PushMessage, PushTicket } from '../src/push'
import type { QueueRateLimiter } from '../src/queue'
import type { RequestInstance } from '../src/request'
import type { Route } from '../src/router'
import type { StatEntry } from '../src/storage'
import type { UiFontsConfig, UiOptions } from '../src/ui'
import type { ActionValidationRuleObject, StacksValidator } from '../src/validators'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// Core config/payload bags are narrowed away from any
export type _PushDataNotAny = AssertTrue<IsAny<NonNullable<PushMessage['data']>[string]> extends false ? true : false>
export type _PushTicketDetailsNotAny = AssertTrue<IsAny<NonNullable<PushTicket['details']>[string]> extends false ? true : false>
export type _StatMetadataNotAny = AssertTrue<IsAny<NonNullable<StatEntry['metadata']>[string]> extends false ? true : false>
export type _ChatResultDataNotAny = AssertTrue<IsAny<NonNullable<ChatResult['data']>[string]> extends false ? true : false>
export type _ChatOptionsNotAny = AssertTrue<IsAny<ChatOptions[string]> extends false ? true : false>
export type _CloudCdnNotAny = AssertTrue<IsAny<CloudOptions['cdn']> extends false ? true : false>
export type _CloudApiNotAny = AssertTrue<IsAny<CloudOptions['api']> extends false ? true : false>
export type _CloudFirewallNotAny = AssertTrue<IsAny<CloudOptions['firewall']> extends false ? true : false>
export type _UiFontsIsTyped = AssertTrue<NonNullable<UiOptions['fonts']> extends UiFontsConfig ? true : false>
export type _RouteCallbackNotAny = AssertTrue<IsAny<Route['callback']> extends false ? true : false>
export type _RequestJsonBodyNotAny = AssertTrue<IsAny<RequestInstance['jsonBody']> extends false ? true : false>
export type _RequestFormBodyNotAny = AssertTrue<IsAny<RequestInstance['formBody']> extends false ? true : false>
export type _CommandOptionsNotAny = AssertTrue<IsAny<CommandOptionsMap[string]> extends false ? true : false>
export type _QueueKeyPrefixNotAny = AssertTrue<IsAny<NonNullable<QueueRateLimiter['keyPrefix']>> extends false ? true : false>
export type _ActionRuleNotAny = AssertTrue<IsAny<ActionValidationRuleObject['rule']> extends false ? true : false>
export type _StacksValidatorDefaultNotAny = AssertTrue<IsAny<StacksValidator['__valueType']> extends false ? true : false>
