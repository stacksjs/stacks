import type { AgentHandler, DesktopAgent, DesktopAgentOptions } from '../src/agent'
import type { WebviewAgentOptions, WebviewWebSocketHandler } from '../src/webview-agent'
import type { WebviewAgentModule } from '../src/webview-launcher'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// Desktop agent types default to unknown (never any) and preserve typed WebSocket payloads
export type _DesktopAgentServerNotAny = AssertTrue<IsAny<DesktopAgent['server']> extends false ? true : false>
export type _AgentHandlerNotAny = AssertTrue<IsAny<NonNullable<AgentHandler['websocket']>> extends false ? true : false>
export type _DesktopOptionsNotAny = AssertTrue<IsAny<NonNullable<DesktopAgentOptions['websocket']>> extends false ? true : false>

// Typed WebviewWebSocketHandler<MyData> is assignable to WebviewAgentOptions['websocket'] & WebviewAgentModule['websocket']
interface SessionData { userId: string }
declare const typedWs: WebviewWebSocketHandler<SessionData>
export const _wsInOptions: WebviewAgentOptions['websocket'] = typedWs
export const _wsInModule: WebviewAgentModule['websocket'] = typedWs
