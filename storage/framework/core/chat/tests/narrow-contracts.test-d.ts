import type { TeamsCardAction } from '../src/drivers/teams'
import type { DiscordGateway, DiscordGatewayReady, GatewayOptions } from '../src/inbox/discord-gateway'
import type {
  ChatInteractionReply,
  ChatTransportError,
  ChatTransportFailureOutcome,
  MetaApiVersion,
  MetaMessagingConfig,
  MetaMessagingProvider,
  MetaSendResult,
} from '../src/index'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// TeamsCardAction.data is Record<string, unknown>, never any
export type _TeamsCardActionDataNotAny = AssertTrue<IsAny<NonNullable<TeamsCardAction['data']>[string]> extends false ? true : false>

// DiscordGateway ready / whenReady / onDispatch are narrowly typed (no any)
export type _DiscordGatewayReadyNotAny = AssertTrue<IsAny<DiscordGateway['ready']> extends false ? true : false>
export type _DiscordGatewayWhenReadyReturn = AssertTrue<Awaited<ReturnType<DiscordGateway['whenReady']>> extends DiscordGatewayReady ? true : false>
export type _DiscordGatewayDispatchDataNotAny = AssertTrue<IsAny<Parameters<GatewayOptions['onDispatch']>[1]> extends false ? true : false>

// Meta messaging & chat transport contracts
export type _MetaProvider = AssertTrue<Equal<MetaMessagingProvider, 'messenger' | 'instagram' | 'instagram-facebook'>>
export type _MetaApiVer = AssertTrue<Equal<MetaApiVersion, `v${number}.${number}`>>
export type _TransportOutcome = AssertTrue<Equal<ChatTransportError['outcome'], ChatTransportFailureOutcome>>

export function checkMetaAndReplyNarrowing(result: MetaSendResult): void {
  if (result.outcome === 'accepted') {
    type _MsgId = AssertTrue<Equal<typeof result.messageId, string>>
    type _Status = AssertTrue<Equal<typeof result.httpStatus, number>>
    const _ok: [_MsgId, _Status] = [true, true]
    void _ok
  }
  else {
    type _Err = AssertTrue<Equal<typeof result.error, string>>
    type _NoMsgId = AssertTrue<Equal<typeof result.messageId, undefined>>
    const _fail: [_Err, _NoMsgId] = [true, true]
    void _fail
  }

  const cfg: MetaMessagingConfig = {
    accessToken: 'tok',
    accountId: '12345',
    apiVersion: 'v27.0',
    provider: 'messenger',
  }
  const reply: ChatInteractionReply = {
    text: 'Done',
    blocks: [{ type: 'section' }] as const,
    embeds: [{ title: 'OK' }] as const,
    raw: { ok: true } as const,
  }
  void [cfg, reply]
}
