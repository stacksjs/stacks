import type { ndjson, sseJson } from '../src/utils/stream'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _SseDefault = Expect<Equal<ReturnType<typeof sseJson>, AsyncGenerator<Record<string, unknown>>>>
type _SseTyped = Expect<Equal<ReturnType<typeof sseJson<{ delta: string }>>, AsyncGenerator<{ delta: string }>>>
type _NdjsonDefault = Expect<Equal<ReturnType<typeof ndjson>, AsyncGenerator<Record<string, unknown>>>>
type _NdjsonTyped = Expect<Equal<ReturnType<typeof ndjson<{ done: boolean }>>, AsyncGenerator<{ done: boolean }>>>

type _All = [_SseDefault, _SseTyped, _NdjsonDefault, _NdjsonTyped]
export type { _All }
