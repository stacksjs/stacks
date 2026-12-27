import type { TeamsCardAction } from '../src/drivers/teams'
import type { DiscordGateway, DiscordGatewayReady, GatewayOptions } from '../src/inbox/discord-gateway'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// TeamsCardAction.data is Record<string, unknown>, never any
export type _TeamsCardActionDataNotAny = AssertTrue<IsAny<NonNullable<TeamsCardAction['data']>[string]> extends false ? true : false>

// DiscordGateway ready / whenReady / onDispatch are narrowly typed (no any)
export type _DiscordGatewayReadyNotAny = AssertTrue<IsAny<DiscordGateway['ready']> extends false ? true : false>
export type _DiscordGatewayWhenReadyReturn = AssertTrue<Awaited<ReturnType<DiscordGateway['whenReady']>> extends DiscordGatewayReady ? true : false>
export type _DiscordGatewayDispatchDataNotAny = AssertTrue<IsAny<Parameters<GatewayOptions['onDispatch']>[1]> extends false ? true : false>
